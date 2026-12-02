/**
 * In-process gate locks (B-027, H6): a keyed mutex with a fair (FIFO) queue per key.
 *
 * B-027 used one key per project around the `g2` stage. B-044: every gate may name a lock
 * (`lock: <name>`, `full` gates default to `project`), keyed per project via {@link gateLockKey}.
 * A stage takes each of its lock names once ({@link acquireGateLocks}), in sorted order, so gates of
 * one stage sharing a lock never wait for each other and two stages never deadlock.
 */

/** Releases a held lock. Idempotent: calling it again is a no-op. */
export type LockRelease = () => void;

/** Thrown by {@link KeyedMutex.acquire} when the signal aborts while waiting. Never thrown once the lock is held. */
export class LockAbortedError extends Error {
  constructor(readonly key: string) {
    super(`aborted while waiting for lock ${key}`);
    this.name = 'LockAbortedError';
  }
}

interface Waiter {
  grant: () => void;
}

interface KeyState {
  held: boolean;
  queue: Waiter[];
}

/** Mutex per string key. Waiters are served strictly in the order they called `acquire`. */
export class KeyedMutex {
  private readonly keys = new Map<string, KeyState>();

  /**
   * Wait for `key` and return its release function. Rejects with {@link LockAbortedError} when
   * `signal` is (or becomes) aborted before the lock is granted; the waiter then leaves the queue
   * without ever holding the lock.
   */
  acquire(key: string, signal?: AbortSignal): Promise<LockRelease> {
    if (signal?.aborted) return Promise.reject(new LockAbortedError(key));
    const state = this.keys.get(key) ?? { held: false, queue: [] };
    this.keys.set(key, state);
    if (!state.held) {
      state.held = true;
      return Promise.resolve(this.releaser(key, state));
    }
    return new Promise<LockRelease>((resolve, reject) => {
      const onAbort = () => {
        const i = state.queue.indexOf(waiter);
        if (i >= 0) state.queue.splice(i, 1);
        reject(new LockAbortedError(key));
      };
      const waiter: Waiter = {
        grant: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve(this.releaser(key, state));
        },
      };
      state.queue.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** True while someone holds `key`. */
  isHeld(key: string): boolean {
    return this.keys.get(key)?.held ?? false;
  }

  /** Number of callers waiting for `key` (not counting the holder). */
  waiting(key: string): number {
    return this.keys.get(key)?.queue.length ?? 0;
  }

  /** B-061: every key currently held or waited for (a key with no holder and no waiter is not kept). */
  snapshot(): { key: string; held: boolean; waiting: number }[] {
    return [...this.keys].map(([key, s]) => ({ key, held: s.held, waiting: s.queue.length }));
  }

  private releaser(key: string, state: KeyState): LockRelease {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = state.queue.shift();
      if (next) {
        next.grant(); // hand over directly: `held` stays true, nobody can jump the queue
      } else {
        state.held = false;
        this.keys.delete(key);
      }
    };
  }
}

/** Result of {@link withLock}: the callback's value and how long the caller queued (0 = got the lock at once). */
export interface LockedResult<T> {
  value: T;
  /** Milliseconds spent waiting; 0 when the lock was free. */
  waitedMs: number;
  /** True when the caller had to queue behind another holder. */
  queued: boolean;
}

/**
 * Run `fn` while holding `key`. The lock is always released (also when `fn` throws).
 * Rejects with {@link LockAbortedError} when aborted while waiting (then `fn` never runs).
 */
export async function withLock<T>(mutex: KeyedMutex, key: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<LockedResult<T>> {
  const queued = mutex.isHeld(key);
  const started = Date.now();
  const release = await mutex.acquire(key, signal);
  const waitedMs = queued ? Date.now() - started : 0;
  try {
    return { value: await fn(), waitedMs, queued };
  } finally {
    release();
  }
}

/** Default lock name of the `full` gates (B-027; B-044: `lock: project`). */
export const PROJECT_LOCK = 'project';

/** Key of lock `name` within a project. Distinct projects never share a key. */
export function gateLockKey(projectId: string, name: string = PROJECT_LOCK): string {
  return `${projectId}\0${name}`;
}

/** Inverse of {@link gateLockKey}. */
export function parseGateLockKey(key: string): { projectId: string; name: string } {
  const i = key.indexOf('\0');
  return i < 0 ? { projectId: '', name: key } : { projectId: key.slice(0, i), name: key.slice(i + 1) };
}

/** Process-wide gate locks, shared by every ScriptGateRunner unless one is injected. */
export const gateLocks = new KeyedMutex();

/** One lock held by a stage run. */
export interface HeldGateLock {
  release: LockRelease;
  /** Set only when the stage had to queue for this lock. */
  waitedMs?: number;
}

/**
 * Acquire the named locks of one stage run (deduplicated, in sorted order: two stages that need
 * overlapping sets can never deadlock). On abort, the locks already held are released and
 * {@link LockAbortedError} is rethrown.
 */
export async function acquireGateLocks(mutex: KeyedMutex, projectId: string, names: Iterable<string>, signal?: AbortSignal): Promise<Map<string, HeldGateLock>> {
  const held = new Map<string, HeldGateLock>();
  try {
    for (const name of [...new Set(names)].sort()) {
      const key = gateLockKey(projectId, name);
      const queued = mutex.isHeld(key);
      const started = Date.now();
      const release = await mutex.acquire(key, signal);
      held.set(name, queued ? { release, waitedMs: Date.now() - started } : { release });
    }
  } catch (e) {
    for (const h of held.values()) h.release();
    throw e;
  }
  return held;
}
