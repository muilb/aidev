/**
 * ClaudeProvider — the implementer (SPEC §3), on top of the Claude Agent SDK's `query()`.
 *
 * Unattended run inside the worktree (D-57):
 *  - `cwd` = worktree, `resume` = sessionId when given.
 *  - `permissionMode: 'dontAsk'` + `allowedTools`/`tools` = a fixed set of file/shell tools and
 *    `permissionPrompts: 'none'`: nothing ever waits for an approval; anything not pre-approved is
 *    denied. `bypassPermissions` is not used (it also disables Claude Code's own checks and is
 *    refused when running as root).
 *  - G0 is a `PreToolUse` hook (fail closed: `onFailure: 'block'`).
 *  - Plan, review and coordinate (B-064) phases (D-26 marker): read-only tools only (no writes, no shell), D-89/D-95.
 *    Review prompts also ask for structured output with the SPEC §4 schema (`outputFormat`).
 *  - Skill/flow scope (B-035): `input.writeScopes` goes to G0 (`write_scope`); `input.bash === false` removes the
 *    shell tools (as in the plan phase) and G0 denies them too. Both together with an empty scope (`[[]]`, an `access: read`
 *    agent, B-066) give the plan phase's read-only tool set.
 *  - Fast feedback (B-048): with `input.onEdit`, a `PostToolUse` hook on Write/Edit/MultiEdit/NotebookEdit runs it
 *    for the written file and returns a short, redacted summary of the failing gates as
 *    `hookSpecificOutput.additionalContext` (sdk.d.ts `PostToolUseHookSpecificOutput`). It never blocks the tool;
 *    any error in it is swallowed (`onFailure: 'continue'`).
 *  - MCP: `strictMcpConfig: true` with no servers, and G0 denies `mcp__*` tools.
 *  - Settings: user + project (not `local`). They cannot widen the run: `tools` caps the
 *    available tools, MCP config is ignored, G0 still runs (D-64).
 *  - Auth: whatever Claude Code itself uses — the existing login, or `ANTHROPIC_API_KEY` from the
 *    environment. The app never reads, stores or forwards tokens. Other vendors' secrets and
 *    GitHub tokens are removed from the subprocess environment (D-65).
 */
import { isAbsolute, relative } from 'node:path';
import {
  query,
  type HookCallbackMatcher,
  type HookJSONOutput,
  type Options,
  type PermissionMode,
  type PostToolUseHookInput,
  type Query,
  type SDKMessage,
  type SettingSource,
} from '@anthropic-ai/claude-agent-sdk';
import { errorText, formatAgentError, OutputTail, redactSecrets, type AgentErrorKind } from './errors.js';
import { blockedToolCallEvent, createG0Guard, fileWriteToolPath, g0HookMatchers, type G0BlockedCall, type G0Options } from './g0.js';
import { parsePhaseMarker } from './phase.js';
import { REVIEW_OUTPUT_SCHEMA } from './reviewSchema.js';
import type { AgentEvent, AgentProvider, AgentRunInput, EditFeedback } from './types.js';

/** Built-in tools the implementer may use without asking. */
export const CLAUDE_DEFAULT_TOOLS: readonly string[] = [
  'Read',
  'Glob',
  'Grep',
  'Write',
  'Edit',
  'NotebookEdit',
  'Bash',
  'TodoWrite',
  ...(process.platform === 'win32' ? ['PowerShell'] : []),
];

/** Tools removed in the plan phase (D-01: the plan must not change files). */
export const CLAUDE_WRITE_TOOLS: readonly string[] = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];

/** The only tools available in the plan phase: read-only, no shell (D-89). */
export const CLAUDE_PLAN_TOOLS: readonly string[] = ['Read', 'Glob', 'Grep', 'TodoWrite'];

/** Shell tools; also disallowed in the plan phase so stray build artifacts cannot fail G_PLAN (D-89). */
export const CLAUDE_SHELL_TOOLS: readonly string[] = ['Bash', 'PowerShell', 'Monitor'];

/** Values of the SDK's `EffortLevel` (sdk.d.ts). Anything else is ignored, not forwarded. */
export const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

function isClaudeEffort(v: string | undefined): v is (typeof CLAUDE_EFFORT_LEVELS)[number] {
  return v !== undefined && (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(v);
}

export interface ClaudeProviderOptions {
  model?: string;
  /** Default 'dontAsk' (see file header). */
  permissionMode?: PermissionMode;
  /** Default CLAUDE_DEFAULT_TOOLS. Used both as `tools` and `allowedTools`. */
  tools?: readonly string[];
  maxTurns?: number;
  /** G0 configuration (denylist, protected paths…). G0 is always on. */
  g0?: Omit<G0Options, 'worktree'>;
  /** Extra environment variables for the Claude Code process (merged over process.env). */
  env?: Record<string, string | undefined>;
  /** Review-phase prompts request structured output with the SPEC §4 schema. Default true (D-95). */
  useOutputSchema?: boolean;
  /** Default ['user', 'project'] (D-64). */
  settingSources?: SettingSource[];
  pathToClaudeCodeExecutable?: string;
  /** Escape hatch, applied last (cannot override cwd/resume/abortController/hooks). */
  extraOptions?: Partial<Options>;
}

const ASSISTANT_ERROR_HINT: Record<string, AgentErrorKind> = {
  rate_limit: 'quota',
  billing_error: 'quota',
  authentication_failed: 'auth',
  oauth_org_not_allowed: 'auth',
  cloud_credential_error: 'auth',
};

interface ContentBlockLike {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
}

/** Never passed to the Claude Code process (other vendors' keys; the app, not the agent, creates PRs). */
export const CLAUDE_ENV_DROP: readonly string[] = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'TYPESAFE_API_KEY', 'TYPESAFE_API_URL', 'GH_TOKEN', 'GITHUB_TOKEN'];

export function scrubEnv(env: NodeJS.ProcessEnv | Record<string, string | undefined>, drop: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const deny = new Set(drop.map((k) => k.toUpperCase()));
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !deny.has(k.toUpperCase())) out[k] = v;
  return out;
}

interface RunState {
  cwd: string;
  /** tool_use_id → path of a Write/Edit-type call. */
  writes: Map<string, string>;
  /** tool_use_ids denied by G0 (never produce file_change). */
  blocked: Set<string>;
  /** Assistant message ids whose usage has been reported (streamed messages repeat the id). */
  usage: Set<string>;
  /** What the usage events of this run add up to so far (B-109), to settle against the result's totals. */
  reported: CallUsage;
  hint?: AgentErrorKind;
}

function blocksOf(content: unknown): ContentBlockLike[] {
  return Array.isArray(content) ? (content.filter((b) => typeof b === 'object' && b !== null) as ContentBlockLike[]) : [];
}

function toRelative(cwd: string, p: string): string {
  if (!isAbsolute(p)) return p.replace(/\\/g, '/');
  const r = relative(cwd, p);
  return (r && !r.startsWith('..') && !isAbsolute(r) ? r : p).replace(/\\/g, '/');
}

/** Max length of the fast-feedback text given to the model (B-048). */
export const EDIT_FEEDBACK_MAX_CHARS = 2000;
/** Findings listed per gate in the fast-feedback text; the rest are counted. */
const EDIT_FEEDBACK_FINDINGS_PER_GATE = 5;

/**
 * The fast-feedback text for the model (B-048): only failing / errored gates, a few findings each, redacted and
 * capped at EDIT_FEEDBACK_MAX_CHARS. undefined when there is nothing to report (all pass or skipped).
 */
export function formatEditFeedback(file: string, results: readonly EditFeedback[]): string | undefined {
  const bad = results.filter((r) => r.status === 'fail' || r.status === 'env_error');
  if (bad.length === 0) return undefined;
  const oneLine = (t: string, max: number) => {
    const s = t.replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  };
  const lines = [`aidev fast feedback after editing ${file} (informational, not blocking; the G1/G2 gates still decide):`];
  for (const r of bad) {
    const n = r.findings.length;
    lines.push(`- gate ${r.gate}: ${r.status}${n ? ` (${n} finding${n === 1 ? '' : 's'})` : ''}${r.summary ? ` — ${oneLine(r.summary, 200)}` : ''}`);
    for (const f of r.findings.slice(0, EDIT_FEEDBACK_FINDINGS_PER_GATE)) {
      lines.push(`  - ${f.file}${f.line ? `:${f.line}` : ''} [${f.severity}] ${oneLine(f.message, 300)}`);
    }
    if (n > EDIT_FEEDBACK_FINDINGS_PER_GATE) lines.push(`  - … ${n - EDIT_FEEDBACK_FINDINGS_PER_GATE} more`);
  }
  const text = redactSecrets(lines.join('\n'));
  return text.length > EDIT_FEEDBACK_MAX_CHARS ? `${text.slice(0, EDIT_FEEDBACK_MAX_CHARS - 1)}…` : text;
}

/** Seconds the SDK waits for the fast-feedback hook (the gates themselves stop after 5 s). */
const EDIT_HOOK_TIMEOUT_SEC = 15;

/**
 * `options.hooks.PostToolUse` entry for fast feedback (B-048). The hook never throws and never blocks:
 * a failing callback or a write outside the worktree gives `{}`.
 */
export function editFeedbackHookMatchers(cwd: string, onEdit: NonNullable<AgentRunInput['onEdit']>, runSignal: AbortSignal): HookCallbackMatcher[] {
  const hook = async (input: unknown, _toolUseID: string | undefined, options: { signal: AbortSignal }): Promise<HookJSONOutput> => {
    try {
      const post = input as PostToolUseHookInput;
      if (post.hook_event_name !== 'PostToolUse' || !CLAUDE_WRITE_TOOLS.includes(post.tool_name)) return {};
      const p = fileWriteToolPath(post.tool_name, post.tool_input);
      if (!p) return {};
      const file = toRelative(cwd, p.trim());
      if (isAbsolute(file) || file.startsWith('../')) return {};
      const signal = AbortSignal.any([runSignal, ...(options?.signal ? [options.signal] : [])]);
      const text = formatEditFeedback(file, await onEdit(file, signal));
      if (!text || signal.aborted) return {};
      return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } };
    } catch {
      return {};
    }
  };
  return [{ matcher: CLAUDE_WRITE_TOOLS.join('|'), hooks: [hook], timeout: EDIT_HOOK_TIMEOUT_SEC, onFailure: 'continue' }];
}

export class ClaudeProvider implements AgentProvider {
  readonly id = 'claude' as const;

  constructor(private readonly options: ClaudeProviderOptions = {}) {}

  /** The SDK options for one run (exposed for tests and diagnostics). */
  buildOptions(input: AgentRunInput, ctl: { abortController: AbortController; onBlocked: (b: G0BlockedCall) => void; stderr: (s: string) => void }): Options {
    const o = this.options;
    const phase = parsePhaseMarker(input.prompt)?.phase;
    const configured = [...(o.tools ?? CLAUDE_DEFAULT_TOOLS)];
    const noShell = input.bash === false;
    // B-066: nothing writable (`writeScopes` with an empty list) and no shell = a read-only agent: the plan-phase tool set.
    const readOnly = phase === 'plan' || phase === 'review' || phase === 'coordinate' || phase === 'ask' || (noShell && (input.writeScopes ?? []).some((l) => l.length === 0));
    const tools = readOnly ? configured.filter((t) => CLAUDE_PLAN_TOOLS.includes(t)) : noShell ? configured.filter((t) => !CLAUDE_SHELL_TOOLS.includes(t)) : configured;
    const disallowed = readOnly ? [...CLAUDE_WRITE_TOOLS, ...CLAUDE_SHELL_TOOLS] : noShell ? [...CLAUDE_SHELL_TOOLS] : undefined;
    const guard = createG0Guard({
      ...o.g0,
      worktree: input.cwd,
      ...(input.writeScopes ? { writeScopes: input.writeScopes } : {}),
      ...(noShell ? { bash: false } : {}),
    });
    return {
      ...o.extraOptions,
      cwd: input.cwd,
      abortController: ctl.abortController,
      permissionMode: o.permissionMode ?? 'dontAsk',
      permissionPrompts: 'none',
      tools,
      allowedTools: tools,
      ...(disallowed ? { disallowedTools: disallowed } : {}),
      ...(phase === 'review' && o.useOutputSchema !== false ? { outputFormat: { type: 'json_schema' as const, schema: REVIEW_OUTPUT_SCHEMA } } : {}),
      mcpServers: {},
      strictMcpConfig: true,
      settingSources: o.settingSources ?? ['user', 'project'],
      hooks: {
        ...o.extraOptions?.hooks,
        PreToolUse: [...g0HookMatchers(guard, ctl.onBlocked), ...(o.extraOptions?.hooks?.PreToolUse ?? [])],
        ...(input.onEdit && !readOnly
          ? { PostToolUse: [...editFeedbackHookMatchers(input.cwd, input.onEdit, ctl.abortController.signal), ...(o.extraOptions?.hooks?.PostToolUse ?? [])] }
          : {}),
      },
      stderr: ctl.stderr,
      env: { ...scrubEnv({ ...process.env, ...o.env }, CLAUDE_ENV_DROP), CLAUDE_AGENT_SDK_CLIENT_APP: 'aidev' },
      ...(input.sessionId ? { resume: input.sessionId } : {}),
      ...((input.model ?? o.model) ? { model: input.model ?? o.model } : {}),
      ...(isClaudeEffort(input.effort) ? { effort: input.effort } : {}),
      ...(o.maxTurns ? { maxTurns: o.maxTurns } : {}),
      ...(o.pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable: o.pathToClaudeCodeExecutable } : {}),
    };
  }

  async *run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    const { signal } = input;
    if (signal.aborted) {
      yield { type: 'error', message: 'aborted' };
      return;
    }
    const pending: AgentEvent[] = [];
    const stderr = new OutputTail();
    const abortController = new AbortController();
    const st: RunState = { cwd: input.cwd, writes: new Map(), blocked: new Set(), usage: new Set(), reported: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } };
    const onBlocked = (b: G0BlockedCall) => {
      if (b.toolUseId) st.blocked.add(b.toolUseId);
      pending.push(blockedToolCallEvent(b));
    };

    let q: Query | undefined;
    const onAbort = () => {
      abortController.abort(signal.reason);
      try {
        q?.close();
      } catch {
        // already closed
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const withStderr = (msg: string) => (stderr.value ? `${msg}\n${stderr.value}` : msg);
    let terminal: AgentEvent | undefined;
    let failure: string | undefined;

    try {
      const options = this.buildOptions(input, { abortController, onBlocked, stderr: (s) => stderr.push(s) });
      q = query({ prompt: input.prompt, options });
      for await (const msg of q) {
        if (signal.aborted) break;
        const out = this.mapMessage(msg as SDKMessage, st);
        while (pending.length) yield pending.shift()!;
        for (const e of out) {
          if (e.type === 'done' || e.type === 'error') terminal = e;
          else yield e;
        }
        if (terminal) break;
      }
    } catch (e) {
      if (!signal.aborted) failure = withStderr(`claude: ${errorText(e)}`);
    } finally {
      signal.removeEventListener('abort', onAbort);
      try {
        q?.close();
      } catch {
        // already closed
      }
    }

    while (pending.length) yield pending.shift()!;
    if (signal.aborted) {
      yield { type: 'error', message: 'aborted' };
      return;
    }
    if (failure !== undefined) {
      yield { type: 'error', message: formatAgentError(failure, st.hint) };
      return;
    }
    if (!terminal) {
      yield { type: 'error', message: formatAgentError(withStderr('claude: session ended without a result'), st.hint) };
      return;
    }
    if (terminal.type === 'error') {
      yield { type: 'error', message: formatAgentError(terminal.message, st.hint) };
      return;
    }
    yield terminal;
  }

  private mapMessage(msg: SDKMessage, st: RunState): AgentEvent[] {
    const out: AgentEvent[] = [];
    switch (msg.type) {
      case 'assistant': {
        if (msg.error && ASSISTANT_ERROR_HINT[msg.error]) st.hint = ASSISTANT_ERROR_HINT[msg.error];
        const m = msg.message as unknown as { id?: string; usage?: Record<string, unknown> } | undefined;
        for (const b of blocksOf(msg.message?.content)) {
          if (b.type === 'text' && b.text?.trim()) out.push({ type: 'message', text: b.text });
          else if (b.type === 'tool_use' && b.name) {
            out.push({ type: 'tool_call', name: b.name, input: b.input ?? {} });
            const p = fileWriteToolPath(b.name, b.input);
            if (p && b.id) st.writes.set(b.id, p);
          }
        }
        // B-109: one usage event per model call, at the first message of the call (streamed messages repeat the id,
        // D-66). The input counts are final by then; `output_tokens` is only what had streamed when the message began
        // (a few tokens), so the result settles the output at the end of the turn (`settleUsage`). A turn that is
        // stopped or times out never gets there: it keeps the input of its calls and undercounts their output.
        const id = m?.id ?? msg.uuid;
        if (m?.usage && !st.usage.has(id)) {
          st.usage.add(id);
          const u = callUsage(m.usage);
          addUsage(st.reported, u);
          // After the message's own events, so the timeline reads: what the agent did, then what it cost.
          if (u.input > 0 || u.output > 0) out.push(usageEvent(u, true));
        }
        break;
      }
      case 'user': {
        for (const b of blocksOf(msg.message?.content)) {
          if (b.type !== 'tool_result' || !b.tool_use_id) continue;
          const p = st.writes.get(b.tool_use_id);
          if (p === undefined) continue;
          st.writes.delete(b.tool_use_id);
          if (!b.is_error && !st.blocked.has(b.tool_use_id)) out.push({ type: 'file_change', path: toRelative(st.cwd, p.trim()) });
        }
        break;
      }
      case 'rate_limit_event':
        if (msg.rate_limit_info?.status === 'rejected') st.hint = 'quota';
        else if (st.hint === 'quota') st.hint = undefined;
        break;
      case 'auth_status':
        if (msg.error) st.hint = 'auth';
        break;
      case 'result': {
        const rest = settleUsage(msg, st);
        if (rest) out.push(rest);
        if (msg.subtype === 'success' && !msg.is_error) {
          // With `outputFormat`, the validated JSON arrives in `structured_output` (D-95).
          const finalText = msg.structured_output !== undefined ? JSON.stringify(msg.structured_output) : (msg.result ?? '');
          out.push({ type: 'done', sessionId: msg.session_id, finalText });
        } else {
          const detail = msg.subtype === 'success' ? msg.result : [msg.subtype, ...(msg.errors ?? [])].join(': ');
          out.push({ type: 'error', message: `claude: ${detail || msg.subtype}` });
        }
        break;
      }
      default:
        break;
    }
    return out;
  }
}

/** Token counts of one model call or a sum of them; `input` is all input, the two cache parts included. */
interface CallUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

function callUsage(usage: Record<string, unknown> | undefined): CallUsage {
  const n = (k: string) => (typeof usage?.[k] === 'number' && (usage[k] as number) > 0 ? (usage[k] as number) : 0);
  const cacheRead = n('cache_read_input_tokens');
  const cacheWrite = n('cache_creation_input_tokens');
  return { input: n('input_tokens') + cacheRead + cacheWrite, cacheRead, cacheWrite, output: n('output_tokens') };
}

function addUsage(into: CallUsage, u: CallUsage): void {
  into.input += u.input;
  into.cacheRead += u.cacheRead;
  into.cacheWrite += u.cacheWrite;
  into.output += u.output;
}

/** `call`: the usage of one model call, whose input is the size of the conversation at that point (B-107). */
function usageEvent(u: CallUsage, call: boolean): Extract<AgentEvent, { type: 'usage' }> {
  return {
    type: 'usage',
    inputTokens: u.input,
    outputTokens: u.output,
    ...(u.cacheRead > 0 ? { cacheReadTokens: u.cacheRead } : {}),
    ...(u.cacheWrite > 0 ? { cacheWriteTokens: u.cacheWrite } : {}),
    ...(call && u.input > 0 ? { contextTokens: u.input } : {}),
  };
}

/**
 * B-109: what the result's `usage` has beyond the usage events already sent for this run, as one more usage event (or
 * none). `usage` is the main loop of this `query()` call only, not cumulative over a resumed session (`modelUsage` and
 * `total_cost_usd` are, D-66), and it is the only place with the real output tokens: the per-message `output_tokens`
 * are a snapshot taken when each message began. So the output is settled against it, never downwards (messages of
 * subagents are not in `usage`). The input of the messages is already final; the result's input is used only when no
 * message carried any usage.
 */
function settleUsage(msg: Extract<SDKMessage, { type: 'result' }>, st: RunState): Extract<AgentEvent, { type: 'usage' }> | undefined {
  const total = callUsage(msg.usage as unknown as Record<string, unknown> | undefined);
  const r = st.reported;
  const rest: CallUsage = r.input > 0 ? { input: 0, cacheRead: 0, cacheWrite: 0, output: Math.max(0, total.output - r.output) } : { ...total, output: Math.max(0, total.output - r.output) };
  addUsage(r, rest);
  return rest.input > 0 || rest.output > 0 ? usageEvent(rest, false) : undefined;
}
