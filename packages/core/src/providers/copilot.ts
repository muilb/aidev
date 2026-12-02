/**
 * CopilotProvider — GitHub Copilot CLI as a **read-only** agent (B-069): reviewer / read-only roles only.
 *
 * Every flag below was checked against `copilot --help` / `copilot help permissions` of
 * @github/copilot 1.0.118 (Q19, SPEC §2); nothing is written from memory.
 *
 *  - Non-interactive prompt mode: the prompt goes on **stdin** ("-p/--prompt or piped stdin"), so a large
 *    review prompt never hits argv size limits. `--output-format=json` = JSONL session events + a final
 *    `{"type":"result","sessionId","exitCode",…}` line.
 *  - Read-only, three layers: `--available-tools` (the model only sees view/glob/grep/rg), `--deny-tool`
 *    for shell, write, url and memory ("Deny rules win over every allow, even --allow-all"), and in
 *    -p mode any request that would prompt is denied. Built-in MCP servers (GitHub API) are disabled.
 *    Last line of defence (the CLI is a black box): a worktree snapshot before/after the turn; any
 *    change is restored from a git tree captured before the turn and the turn fails (like G_PLAN, D-89).
 *  - The implement phase is refused before anything is spawned (Q15: only Claude writes).
 *  - Env: other vendors' keys are dropped (D-65); the GitHub token variables stay (they are Copilot's
 *    own login), and variables that would widen permissions or load repository hooks are dropped.
 *  - `sessionId` = Copilot session id (`--resume=<id>`).
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { diffSnapshots, isEmptyDiff, snapshotWorktree, type Snapshot } from '../gates/snapshot.js';
import { scrubEnv } from './claude.js';
import { OutputTail, errorText, formatAgentError, type AgentErrorKind } from './errors.js';
import { parsePhaseMarker } from './phase.js';
import type { AgentEvent, AgentProvider, AgentRunInput } from './types.js';

/** `--reasoning-effort` values of the installed CLI (`copilot --help`). */
export const COPILOT_EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Built-in read tools (names from the CLI's tool table: view = read, glob, grep/rg = search). */
export const COPILOT_READ_TOOLS: readonly string[] = ['view', 'glob', 'grep', 'rg'];

/** Permission kinds denied outright (`copilot help permissions`). */
export const COPILOT_DENY_RULES: readonly string[] = ['shell', 'write', 'url', 'memory'];

/**
 * Never passed to the Copilot CLI: other vendors' keys (D-65), and switches that would auto-approve
 * tools or load repository hooks (`COPILOT_ALLOW_ALL`, `COPILOT_ASSISTED_APPROVAL`,
 * `GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS`). COPILOT_GITHUB_TOKEN / GH_TOKEN / GITHUB_TOKEN are kept: they are its login.
 */
export const COPILOT_ENV_DROP: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'TYPESAFE_API_KEY',
  'TYPESAFE_API_URL',
  'COPILOT_ALLOW_ALL',
  'COPILOT_ASSISTED_APPROVAL',
  'GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS',
];

const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const KILL_GRACE_MS = 5_000;

export interface CopilotProviderOptions {
  /** Executable; default `AIDEV_COPILOT_BIN` or `copilot` on PATH. A `gh` executable runs `gh copilot -- …`. */
  bin?: string;
  /** Arguments before the Copilot flags (e.g. a script path when `bin` is node). Derived from `bin` when omitted. */
  binArgs?: string[];
  model?: string;
  effort?: string;
  /** Base environment (scrubbed). Default process.env. */
  env?: NodeJS.ProcessEnv;
  /** Turn timeout; default 30 min. */
  timeoutMs?: number;
  /** Grace period between SIGTERM and SIGKILL. */
  killGraceMs?: number;
}

function isCopilotEffort(v: string | undefined): v is (typeof COPILOT_EFFORT_LEVELS)[number] {
  return v !== undefined && (COPILOT_EFFORT_LEVELS as readonly string[]).includes(v);
}

/** The command that runs the CLI: `AIDEV_COPILOT_BIN` (or `copilot`); `gh` → `gh copilot --`. */
export function copilotCommand(env: NodeJS.ProcessEnv = process.env, bin?: string, binArgs?: string[]): { command: string; args: string[] } {
  const command = bin ?? (env.AIDEV_COPILOT_BIN?.trim() || 'copilot');
  if (binArgs) return { command, args: [...binArgs] };
  return /^gh(?:\.exe)?$/i.test(basename(command)) ? { command, args: ['copilot', '--'] } : { command, args: [] };
}

/** Copilot CLI flags for one read-only turn (exposed for tests and diagnostics). */
export function copilotArgs(o: { model?: string; effort?: string; sessionId?: string } = {}): string[] {
  return [
    '--output-format=json',
    '--no-ask-user',
    '--no-auto-update',
    '--no-color',
    '--disable-builtin-mcps',
    '--disallow-temp-dir',
    ...COPILOT_READ_TOOLS.map((t) => `--available-tools=${t}`),
    ...COPILOT_DENY_RULES.map((r) => `--deny-tool=${r}`),
    ...(o.model ? [`--model=${o.model}`] : []),
    ...(o.effort ? [`--reasoning-effort=${o.effort}`] : []),
    ...(o.sessionId ? [`--resume=${o.sessionId}`] : []),
  ];
}

/** Environment of the CLI process (exposed for tests). */
export function copilotEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return { ...scrubEnv(env, COPILOT_ENV_DROP), COPILOT_AUTO_UPDATE: 'false', NO_COLOR: '1' };
}

// Texts the CLI prints on stderr when it has no usable login (1.0.118).
const AUTH_STDERR_RE = /No authentication information found|Authentication token found but could not be validated|Classic PAT/i;

function errorHint(data: Record<string, unknown>): AgentErrorKind | undefined {
  const type = typeof data.errorType === 'string' ? data.errorType : '';
  if (/^(?:authentication|authorization)$/.test(type) || data.statusCode === 401) return 'auth';
  if (/^(?:quota|rate_limit)$/.test(type) || data.statusCode === 429) return 'quota';
  return undefined;
}

/** Parse state of one turn's JSONL stream. */
export interface CopilotStreamState {
  sessionId?: string;
  finalText: string;
  /** exitCode of the `result` line, when one arrived. */
  resultExitCode?: number;
  lastError?: string;
  hint?: AgentErrorKind;
}

/** One JSONL line → AgentEvents (exposed for tests). Unknown event types are ignored. */
export function mapCopilotLine(line: string, state: CopilotStreamState): AgentEvent[] {
  let ev: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return [];
    ev = parsed as Record<string, unknown>;
  } catch {
    return line.trim() ? [{ type: 'message', text: `[copilot] ${line.trim()}` }] : [];
  }
  const data = (typeof ev.data === 'object' && ev.data !== null ? ev.data : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  switch (ev.type) {
    case 'assistant.message': {
      const text = str(data.content) ?? '';
      if (!text.trim()) return [];
      // Sub-agent messages carry `agentId`; only the main agent's last message is the answer.
      if (ev.agentId === undefined) state.finalText = text;
      return [{ type: 'message', text }];
    }
    case 'tool.execution_start': {
      const tool = str(data.toolName) ?? 'unknown';
      const server = str(data.mcpServerName);
      return [{ type: 'tool_call', name: server ? `mcp:${server}/${str(data.mcpToolName) ?? tool}` : tool, input: data.arguments ?? {} }];
    }
    case 'session.error': {
      state.lastError = str(data.message) ?? 'session error';
      state.hint = errorHint(data) ?? state.hint;
      return [{ type: 'message', text: `[copilot error] ${state.lastError}` }];
    }
    case 'session.warning':
      return str(data.message) ? [{ type: 'message', text: `[copilot warning] ${str(data.message)}` }] : [];
    case 'result':
      if (str(ev.sessionId)) state.sessionId = str(ev.sessionId);
      if (typeof ev.exitCode === 'number') state.resultExitCode = ev.exitCode;
      return [];
    default:
      return [];
  }
}

function execGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, env, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout) => resolve(err ? undefined : stdout));
  });
}

/** Content of the worktree (tracked + untracked, not ignored) as a git tree, via a throwaway index. */
interface TreeCapture {
  tree: string;
  dir: string;
  env: NodeJS.ProcessEnv;
}

async function captureTree(cwd: string): Promise<TreeCapture | undefined> {
  const dir = await mkdtemp(join(tmpdir(), 'aidev-copilot-'));
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') };
  const added = await execGit(cwd, ['add', '-A', '--', '.'], env);
  const tree = added === undefined ? undefined : (await execGit(cwd, ['write-tree'], env))?.trim();
  if (!tree) {
    await rm(dir, { recursive: true, force: true });
    return undefined;
  }
  return { tree, dir, env };
}

/** Put changed / removed files back from the captured tree and delete added ones. Returns an error text or undefined. */
async function restoreTree(cwd: string, cap: TreeCapture | undefined, d: { added: string[]; removed: string[]; modified: string[] }): Promise<string | undefined> {
  if (!cap) return 'not restored: the worktree is not a git checkout';
  const back = [...d.modified, ...d.removed];
  for (let i = 0; i < back.length; i += 100) {
    const ok = await execGit(cwd, ['--literal-pathspecs', 'checkout', cap.tree, '--', ...back.slice(i, i + 100)], cap.env);
    if (ok === undefined) return 'restore failed (git checkout)';
  }
  for (const p of d.added) {
    try {
      await unlink(join(cwd, p));
    } catch (e) {
      return `restore failed: ${errorText(e)}`;
    }
  }
  return undefined;
}

export class CopilotProvider implements AgentProvider {
  readonly id = 'copilot' as const;

  constructor(private readonly options: CopilotProviderOptions = {}) {}

  /** Command + argv of one turn (exposed for tests and diagnostics). */
  command(override: { model?: string; effort?: string; sessionId?: string } = {}): { command: string; args: string[] } {
    const env = this.options.env ?? process.env;
    const base = copilotCommand(env, this.options.bin, this.options.binArgs);
    const effort = isCopilotEffort(override.effort) ? override.effort : isCopilotEffort(this.options.effort) ? this.options.effort : undefined;
    const model = override.model ?? this.options.model;
    return { command: base.command, args: [...base.args, ...copilotArgs({ ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(override.sessionId ? { sessionId: override.sessionId } : {}) })] };
  }

  async *run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    const { signal } = input;
    if (signal.aborted) {
      yield { type: 'error', message: 'aborted' };
      return;
    }
    if (parsePhaseMarker(input.prompt)?.phase === 'implement') {
      yield { type: 'error', message: 'copilot is read-only: it cannot run the implement phase (only claude can write, Q15/B-069)' };
      return;
    }

    let before: Snapshot;
    let cap: TreeCapture | undefined;
    try {
      before = await snapshotWorktree(input.cwd);
      cap = await captureTree(input.cwd);
    } catch (e) {
      if (cap) await rm(cap.dir, { recursive: true, force: true });
      yield { type: 'error', message: `copilot: cannot snapshot the worktree before the turn: ${errorText(e)}` };
      return;
    }

    const state: CopilotStreamState = { finalText: '' };
    const queue: AgentEvent[] = [];
    let wake: (() => void) | undefined;
    let closed = false;
    let exitCode: number | null = null;
    let spawnError: NodeJS.ErrnoException | undefined;
    let timedOut = false;
    const stderr = new OutputTail();
    const push = (e: AgentEvent) => {
      queue.push(e);
      wake?.();
    };

    const { command, args } = this.command(input);
    let child: ChildProcess | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const kill = () => {
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      killTimer ??= setTimeout(() => child?.kill('SIGKILL'), this.options.killGraceMs ?? KILL_GRACE_MS);
    };
    const onAbort = () => kill();
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    try {
      child = spawn(command, args, { cwd: input.cwd, env: copilotEnv(this.options.env ?? process.env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false });
      signal.addEventListener('abort', onAbort, { once: true });
      child.stderr!.on('data', (d: Buffer) => stderr.push(d.toString('utf8')));
      const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
      lines.on('line', (line) => {
        for (const e of mapCopilotLine(line, state)) push(e);
      });
      const stdoutDone = new Promise<void>((r) => lines.once('close', () => r()));
      child.stdin!.on('error', () => undefined); // EPIPE when the CLI exits early
      child.stdin!.end(input.prompt);
      child.once('error', (e) => {
        spawnError = e as NodeJS.ErrnoException;
        closed = true;
        wake?.();
      });
      child.once('close', (code) => {
        exitCode = code;
        void stdoutDone.then(() => {
          closed = true;
          wake?.();
        });
      });
      for (;;) {
        while (queue.length) yield queue.shift()!;
        if (closed) break;
        await new Promise<void>((r) => {
          wake = r;
          if (queue.length || closed) r();
        });
        wake = undefined;
      }
    } catch (e) {
      spawnError ??= e as NodeJS.ErrnoException;
    } finally {
      clearTimeout(timer);
      if (!closed) {
        // The consumer stopped iterating early: do not leave the CLI running.
        kill();
        child?.kill('SIGKILL');
      }
      if (killTimer) clearTimeout(killTimer);
      signal.removeEventListener('abort', onAbort);
    }

    // Read-only check (always, even after abort or failure): any change is restored and fails the turn.
    let changed: string | undefined;
    try {
      const after = await snapshotWorktree(input.cwd);
      const d = diffSnapshots(before, after);
      if (!isEmptyDiff(d)) {
        const restoreErr = await restoreTree(input.cwd, cap, d);
        const files = [...d.added, ...d.modified, ...d.removed].sort();
        changed = `copilot: read-only turn changed files in the worktree: ${files.slice(0, 20).join(', ')}${files.length > 20 ? ` (+${files.length - 20} more)` : ''}; ${restoreErr ?? 'restored to the state before the turn'}`;
      }
    } catch (e) {
      changed = `copilot: cannot verify the worktree after the turn: ${errorText(e)}`;
    } finally {
      if (cap) await rm(cap.dir, { recursive: true, force: true });
    }

    if (signal.aborted) {
      yield { type: 'error', message: 'aborted' };
      return;
    }
    if (changed) {
      yield { type: 'error', message: changed };
      return;
    }
    const err = spawnError as NodeJS.ErrnoException | undefined;
    if (err) {
      const msg = err.code === 'ENOENT' ? `copilot: CLI not found ("${command}"); install @github/copilot or set AIDEV_COPILOT_BIN` : `copilot: ${errorText(err)}`;
      yield { type: 'error', message: formatAgentError(msg) };
      return;
    }
    if (timedOut) {
      yield { type: 'error', message: `copilot: turn timed out after ${this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms` };
      return;
    }
    const resultCode = state.resultExitCode;
    if (exitCode !== 0 || (resultCode !== undefined && resultCode !== 0)) {
      const tail = stderr.value;
      const hint = state.hint ?? (AUTH_STDERR_RE.test(tail) ? 'auth' : undefined);
      const detail = state.lastError ?? (tail || `exited with code ${exitCode ?? resultCode}`);
      yield { type: 'error', message: formatAgentError(`copilot: ${detail}`, hint) };
      return;
    }
    yield { type: 'done', sessionId: state.sessionId ?? input.sessionId ?? '', finalText: state.finalText };
  }
}
