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
 *  - Plan phase (D-26 marker): write tools are disallowed.
 *  - Auth: whatever Claude Code itself uses — the existing login, or `ANTHROPIC_API_KEY` from the
 *    environment. The app never reads, stores or forwards tokens.
 */
import { isAbsolute, relative } from 'node:path';
import { query, type Options, type PermissionMode, type Query, type SDKMessage, type SettingSource } from '@anthropic-ai/claude-agent-sdk';
import { errorText, formatAgentError, OutputTail, type AgentErrorKind } from './errors.js';
import { blockedToolCallEvent, createG0Guard, fileWriteToolPath, g0HookMatchers, type G0Options } from './g0.js';
import { parsePhaseMarker } from './phase.js';
import type { AgentEvent, AgentProvider, AgentRunInput } from './types.js';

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
  /** Default: the SDK default (user + project + local settings, like the CLI). */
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

function blocksOf(content: unknown): ContentBlockLike[] {
  return Array.isArray(content) ? (content.filter((b) => typeof b === 'object' && b !== null) as ContentBlockLike[]) : [];
}

function toRelative(cwd: string, p: string): string {
  if (!isAbsolute(p)) return p.replace(/\\/g, '/');
  const r = relative(cwd, p);
  return (r && !r.startsWith('..') && !isAbsolute(r) ? r : p).replace(/\\/g, '/');
}

export class ClaudeProvider implements AgentProvider {
  readonly id = 'claude' as const;

  constructor(private readonly options: ClaudeProviderOptions = {}) {}

  /** The SDK options for one run (exposed for tests and diagnostics). */
  buildOptions(input: AgentRunInput, ctl: { abortController: AbortController; onEvent: (e: AgentEvent) => void; stderr: (s: string) => void }): Options {
    const o = this.options;
    const tools = [...(o.tools ?? CLAUDE_DEFAULT_TOOLS)];
    const phase = parsePhaseMarker(input.prompt)?.phase;
    const guard = createG0Guard({ ...o.g0, worktree: input.cwd });
    return {
      ...o.extraOptions,
      cwd: input.cwd,
      abortController: ctl.abortController,
      permissionMode: o.permissionMode ?? 'dontAsk',
      permissionPrompts: 'none',
      tools,
      allowedTools: tools,
      ...(phase === 'plan' ? { disallowedTools: [...CLAUDE_WRITE_TOOLS] } : {}),
      hooks: {
        ...o.extraOptions?.hooks,
        PreToolUse: [...g0HookMatchers(guard, (b) => ctl.onEvent(blockedToolCallEvent(b))), ...(o.extraOptions?.hooks?.PreToolUse ?? [])],
      },
      stderr: ctl.stderr,
      env: { ...process.env, ...o.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'aidev' },
      ...(input.sessionId ? { resume: input.sessionId } : {}),
      ...(o.model ? { model: o.model } : {}),
      ...(o.maxTurns ? { maxTurns: o.maxTurns } : {}),
      ...(o.settingSources ? { settingSources: o.settingSources } : {}),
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
    const options = this.buildOptions(input, { abortController, onEvent: (e) => pending.push(e), stderr: (s) => stderr.push(s) });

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
    const writes = new Map<string, string>(); // tool_use_id → path, for file_change on success
    let hint: AgentErrorKind | undefined;
    let terminal: AgentEvent | undefined;
    let failure: string | undefined;

    try {
      q = query({ prompt: input.prompt, options });
      for await (const msg of q) {
        if (signal.aborted) break;
        const out = this.mapMessage(msg as SDKMessage, input.cwd, writes, (h) => (hint = h));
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
      yield { type: 'error', message: formatAgentError(failure, hint) };
      return;
    }
    if (!terminal) {
      yield { type: 'error', message: formatAgentError(withStderr('claude: session ended without a result'), hint) };
      return;
    }
    if (terminal.type === 'error') {
      yield { type: 'error', message: formatAgentError(terminal.message, hint) };
      return;
    }
    yield terminal;
  }

  private mapMessage(msg: SDKMessage, cwd: string, writes: Map<string, string>, setHint: (h: AgentErrorKind) => void): AgentEvent[] {
    const out: AgentEvent[] = [];
    switch (msg.type) {
      case 'assistant': {
        if (msg.error && ASSISTANT_ERROR_HINT[msg.error]) setHint(ASSISTANT_ERROR_HINT[msg.error]!);
        for (const b of blocksOf(msg.message?.content)) {
          if (b.type === 'text' && b.text?.trim()) out.push({ type: 'message', text: b.text });
          else if (b.type === 'tool_use' && b.name) {
            out.push({ type: 'tool_call', name: b.name, input: b.input ?? {} });
            const p = fileWriteToolPath(b.name, b.input);
            if (p && b.id) writes.set(b.id, p);
          }
        }
        break;
      }
      case 'user': {
        for (const b of blocksOf(msg.message?.content)) {
          if (b.type !== 'tool_result' || !b.tool_use_id) continue;
          const p = writes.get(b.tool_use_id);
          if (p === undefined) continue;
          writes.delete(b.tool_use_id);
          if (!b.is_error) out.push({ type: 'file_change', path: toRelative(cwd, p) });
        }
        break;
      }
      case 'rate_limit_event':
        if (msg.rate_limit_info?.status === 'rejected') setHint('quota');
        break;
      case 'auth_status':
        if (msg.error) setHint('auth');
        break;
      case 'result': {
        out.push({ type: 'usage', ...resultUsage(msg) });
        if (msg.subtype === 'success' && !msg.is_error) {
          out.push({ type: 'done', sessionId: msg.session_id, finalText: msg.result ?? '' });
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

/** Tokens of the whole query (modelUsage covers subagents and compaction too); cache tokens count as input. */
function resultUsage(msg: Extract<SDKMessage, { type: 'result' }>): { inputTokens: number; outputTokens: number } {
  const models = Object.values(msg.modelUsage ?? {});
  if (models.length > 0) {
    let inputTokens = 0;
    let outputTokens = 0;
    for (const m of models) {
      inputTokens += (m.inputTokens ?? 0) + (m.cacheReadInputTokens ?? 0) + (m.cacheCreationInputTokens ?? 0);
      outputTokens += m.outputTokens ?? 0;
    }
    return { inputTokens, outputTokens };
  }
  const u = msg.usage as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } | undefined;
  return {
    inputTokens: (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0),
    outputTokens: u?.output_tokens ?? 0,
  };
}
