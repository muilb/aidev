/**
 * Cross-platform command execution for script gates: `shell: true`, timeout with
 * best-effort process-tree kill, bounded output capture.
 */
import { spawn, type ChildProcess } from 'node:child_process';

export interface RunCommandInput {
  command: string;
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  /** Max characters kept for stdout and for the combined output. Default 10 MB. */
  maxOutputChars?: number;
}

export interface RunCommandResult {
  /** null when killed by a signal, timed out or failed to spawn. */
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  /** Set when the process could not be spawned. */
  spawnError?: string;
  stdout: string;
  /** stdout + stderr in arrival order. */
  output: string;
  durationMs: number;
}

const DEFAULT_MAX_OUTPUT = 10 * 1024 * 1024;
/** After killing, wait at most this long for the streams to close before giving up on them. */
const CLOSE_GRACE_MS = 3000;

function appendBounded(current: string, chunk: string, max: number): string {
  const next = current + chunk;
  return next.length > max ? next.slice(next.length - max) : next;
}

/**
 * Kill a process and its descendants, as well as we can portably:
 *  - POSIX: the child is spawned detached (own process group), so we signal the whole group.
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
  return new Promise((resolve) => {
    let stdout = '';
    let output = '';
    let timedOut = false;
    let settled = false;
    let child: ChildProcess;

    const finish = (r: Omit<RunCommandResult, 'stdout' | 'output' | 'durationMs' | 'timedOut'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      resolve({ ...r, timedOut, stdout, output, durationMs: Date.now() - started });
    };

    let graceTimer: NodeJS.Timeout | undefined;
    try {
      child = spawn(input.command, {
        cwd: input.cwd,
        env: input.env ?? process.env,
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // Own process group on POSIX so the whole tree can be killed on timeout.
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      resolve({
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError: e instanceof Error ? e.message : String(e),
        stdout: '',
        output: '',
        durationMs: Date.now() - started,
      });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      // A grandchild that escaped the group may keep the pipes open; do not wait forever.
      graceTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish({ exitCode: null, signal: 'SIGKILL' });
      }, CLOSE_GRACE_MS);
    }, input.timeoutMs);

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout = appendBounded(stdout, chunk, max);
      output = appendBounded(output, chunk, max);
    });
    child.stderr?.on('data', (chunk: string) => {
      output = appendBounded(output, chunk, max);
    });
    child.on('error', (e) => finish({ exitCode: null, signal: null, spawnError: e.message }));
    child.on('close', (code, signal) => finish({ exitCode: timedOut ? null : code, signal }));
  });
}
