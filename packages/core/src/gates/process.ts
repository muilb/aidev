/**
 * Cross-platform command execution for script gates: `shell: true`, timeout and abort with
 * best-effort process-tree kill, bounded output capture.
 *
 * stdout / stderr go to temp files, not pipes. Node's stdio pipes are sockets written
 * asynchronously, so a Node gate script that prints and then calls `process.exit()` (the
 * usual way to report the contract's exit code) loses queued output under load. Writes to
 * files are synchronous in Node, so everything written before exit is kept. Files also mean
 * we never wait for EOF on a pipe that a background descendant keeps open.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, fstatSync, mkdtempSync, openSync, readSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface RunCommandInput {
  /** Shell command line, or (when `args` is given) the program to execute directly. */
  command: string;
  /** When set, `command` is spawned with this argv and NO shell (`shell: false`). */
  args?: string[];
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  /** Aborting kills the process tree; the result has `aborted: true`. */
  signal?: AbortSignal;
  /** Max bytes kept (the tail) of stdout and of stderr. Default 10 MB each. */
  maxOutputBytes?: number;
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
  stderr: string;
  /** stdout followed by stderr (errors usually matter most, so they come last in the tail). */
  output: string;
  durationMs: number;
}

const DEFAULT_MAX_OUTPUT = 10 * 1024 * 1024;
/** After killing, wait at most this long for the `exit` event. */
const KILL_GRACE_MS = 3000;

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

/** Last `max` bytes of an open file, decoded as UTF-8. */
function readTail(fd: number, max: number): string {
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, max);
    const buf = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buf, read, length - read, size - length + read);
      if (n <= 0) break;
      read += n;
    }
    return buf.subarray(0, read).toString('utf8');
  } catch {
    return '';
  }
}

function joinOutput(stdout: string, stderr: string): string {
  if (!stderr) return stdout;
  if (!stdout) return stderr;
  return stdout.endsWith('\n') ? stdout + stderr : `${stdout}\n${stderr}`;
}

export function runCommand(input: RunCommandInput): Promise<RunCommandResult> {
  const max = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
  const started = Date.now();
  const empty = { stdout: '', stderr: '', output: '', timedOut: false, aborted: false };

  if (input.signal?.aborted) {
    return Promise.resolve({ ...empty, exitCode: null, signal: null, aborted: true, durationMs: 0 });
  }

  const dir = mkdtempSync(join(tmpdir(), 'aidev-gate-'));
  const outFd = openSync(join(dir, 'stdout'), 'w+');
  const errFd = openSync(join(dir, 'stderr'), 'w+');
  const cleanup = () => {
    for (const fd of [outFd, errFd]) {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* Windows: a surviving descendant may still hold the file; leave it in tmp */
    }
  };

  return new Promise((resolve) => {
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];
    let child: ChildProcess | undefined;

    const finish = (r: { exitCode: number | null; signal: NodeJS.Signals | null; spawnError?: string }) => {
      if (settled) return;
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
      const stdout = readTail(outFd, max);
      const stderr = readTail(errFd, max);
      cleanup();
      const killed = timedOut || aborted;
      resolve({
        exitCode: killed ? null : r.exitCode,
        signal: r.signal,
        timedOut,
        aborted,
        ...(r.spawnError !== undefined ? { spawnError: r.spawnError } : {}),
        stdout,
        stderr,
        output: joinOutput(stdout, stderr),
        durationMs: Date.now() - started,
      });
    };

    const kill = () => {
      if (child) killProcessTree(child);
      timers.push(setTimeout(() => finish({ exitCode: null, signal: 'SIGKILL' }), KILL_GRACE_MS));
    };
    const onAbort = () => {
      if (settled || aborted || timedOut) return;
      aborted = true;
      kill();
    };

    try {
      const options = {
        cwd: input.cwd,
        env: input.env ?? process.env,
        stdio: ['ignore', outFd, errFd] as ['ignore', number, number],
        windowsHide: true,
        // Own process group on POSIX so the whole tree can be killed.
        detached: process.platform !== 'win32',
      };
      child = input.args !== undefined
        ? spawn(input.command, input.args, { ...options, shell: false })
        : spawn(input.command, { ...options, shell: true });
    } catch (e) {
      cleanup();
      resolve({ ...empty, exitCode: null, signal: null, spawnError: e instanceof Error ? e.message : String(e), durationMs: Date.now() - started });
      return;
    }

    input.signal?.addEventListener('abort', onAbort, { once: true });
    timers.push(
      setTimeout(() => {
        if (settled || aborted) return;
        timedOut = true;
        kill();
      }, input.timeoutMs),
    );
    child.on('error', (e) => finish({ exitCode: null, signal: null, spawnError: e.message }));
    // With files instead of pipes, everything the process wrote is on disk once it has exited.
    child.on('exit', (code, signal) => finish({ exitCode: code, signal }));
  });
}
