/**
 * Cross-platform command execution for script gates: `shell: true`, timeout and abort with
 * best-effort process-tree kill, bounded output capture.
 */
import { spawn, type ChildProcess } from 'node:child_process';

export interface RunCommandInput {
  command: string;
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  /** Aborting kills the process tree; the result has `aborted: true`. */
  signal?: AbortSignal;
  /** Max characters kept (the tail) for stdout and for the combined output. Default 10 MB. */
  maxOutputChars?: number;
  /**
   * After the main process exits, how long to wait for background descendants that keep the
   * output pipes open before killing them. Default 1500 ms.
   */
  exitGraceMs?: number;
}

export interface RunCommandResult {
  /** null when killed (timeout, abort, signal) or failed to spawn. */
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  /** Set when the process could not be spawned. */
  spawnError?: string;
  stdout: string;
  /** stdout + stderr in arrival order. */
  output: string;
  durationMs: number;
}

const DEFAULT_MAX_OUTPUT = 10 * 1024 * 1024;
const DEFAULT_EXIT_GRACE_MS = 1500;
/** After killing, wait at most this long for the streams to close before giving up on them. */
const KILL_GRACE_MS = 3000;

/** Keeps the last `max` characters of a stream without quadratic string concatenation. */
export class TailBuffer {
  private chunks: string[] = [];
  private length = 0;

  constructor(private readonly max: number) {}

  push(chunk: string): void {
    if (!chunk) return;
    this.chunks.push(chunk);
    this.length += chunk.length;
    while (this.chunks.length > 1 && this.length - this.chunks[0]!.length >= this.max) {
      this.length -= this.chunks.shift()!.length;
    }
  }

  toString(): string {
    const s = this.chunks.join('');
    return s.length > this.max ? s.slice(s.length - this.max) : s;
  }
}

/**
 * Kill a process and its descendants, as well as we can portably:
 *  - POSIX: the child is spawned detached (own process group), so we signal the whole group.
 *    This also works after the group leader has exited, as long as any member is alive.
 *  - Windows: `taskkill /T /F` (the only reliable tree kill there), falling back to child.kill().
 */
export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => child.kill());
    } catch {
      child.kill();
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

export function runCommand(input: RunCommandInput): Promise<RunCommandResult> {
  const max = input.maxOutputChars ?? DEFAULT_MAX_OUTPUT;
  const started = Date.now();
  const stdout = new TailBuffer(max);
  const output = new TailBuffer(max);
  const base = { stdout: '', output: '', timedOut: false, aborted: false };

  if (input.signal?.aborted) {
    return Promise.resolve({ ...base, exitCode: null, signal: null, aborted: true, durationMs: 0 });
  }

  return new Promise((resolve) => {
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    const timers: NodeJS.Timeout[] = [];
    let child: ChildProcess;

    const finish = (r: { exitCode: number | null; signal: NodeJS.Signals | null; spawnError?: string }) => {
      if (settled) return;
      if (process.env.DBGP) console.log('FINISH', new Error().stack?.split('\n').slice(1,4).join('|'), JSON.stringify(r));
      settled = true;
      timers.forEach(clearTimeout);
      input.signal?.removeEventListener('abort', onAbort);
      // Do not leave background descendants running after the gate (POSIX: the process group).
      if (process.platform !== 'win32' && child?.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* group already empty */
        }
      }
      const killed = timedOut || aborted;
      resolve({
        exitCode: killed ? null : r.exitCode,
        signal: r.signal,
        timedOut,
        aborted,
        ...(r.spawnError !== undefined ? { spawnError: r.spawnError } : {}),
        stdout: stdout.toString(),
        output: output.toString(),
        durationMs: Date.now() - started,
      });
    };

    /** Kill the tree; if the pipes still do not close, stop waiting for them. */
    const killAndFinishSoon = (fallback: { exitCode: number | null; signal: NodeJS.Signals | null }) => {
      killProcessTree(child);
      timers.push(
        setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(fallback);
        }, KILL_GRACE_MS),
      );
    };

    const onAbort = () => {
      if (settled || aborted || timedOut) return;
      aborted = true;
      killAndFinishSoon({ exitCode: null, signal: 'SIGKILL' });
    };

    try {
      child = spawn(input.command, {
        cwd: input.cwd,
        env: input.env ?? process.env,
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // Own process group on POSIX so the whole tree can be killed.
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      resolve({ ...base, exitCode: null, signal: null, spawnError: e instanceof Error ? e.message : String(e), durationMs: Date.now() - started });
      return;
    }

    input.signal?.addEventListener('abort', onAbort, { once: true });
    timers.push(
      setTimeout(() => {
        if (settled || aborted) return;
        timedOut = true;
        killAndFinishSoon({ exitCode: null, signal: 'SIGKILL' });
      }, input.timeoutMs),
    );

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout.push(chunk);
      output.push(chunk);
    });
    child.stderr?.on('data', (chunk: string) => output.push(chunk));
    child.on('error', (e) => finish({ exitCode: null, signal: null, spawnError: e.message }));
    child.on('exit', (code, signal) => {
      exitInfo = { code, signal };
      if (timedOut || aborted) return;
      // Background descendants may hold the pipes open: after a grace period kill them and
      // finish with the main process's real exit code.
      timers.push(
        setTimeout(() => {
          killProcessTree(child);
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish({ exitCode: code, signal });
        }, input.exitGraceMs ?? DEFAULT_EXIT_GRACE_MS),
      );
    });
    child.on('close', (code, signal) => {
      finish({ exitCode: exitInfo?.code ?? code, signal: exitInfo?.signal ?? signal });
    });
  });
}
