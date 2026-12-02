/** Counting semaphore with FIFO waiters, a changeable limit and abortable waits (B-026). */
export class Semaphore {
  private active = 0;
  private readonly waiters: { grant: () => void; cancel: (reason: unknown) => void }[] = [];

  /** `limit` = Infinity: never waits (but still counts). */
  constructor(private limit: number) {}

  get running(): number {
    return this.active;
  }

  get waiting(): number {
    return this.waiters.length;
  }

  /** A lower limit does not take permits back: holders finish, new acquirers wait until under it. */
  setLimit(limit: number): void {
    this.limit = limit;
    this.drain();
  }

  /**
   * Resolves with a release function once a permit is free. Rejects with `signal.reason` if the signal
   * aborts first (the waiter is removed; no permit is taken). Calling release more than once is a no-op.
   */
  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.active < this.limit && this.waiters.length === 0) return Promise.resolve(this.take());
    return new Promise((resolve, reject) => {
      const onAbort = () => entry.cancel(signal!.reason);
      const entry = {
        grant: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve(this.take());
        },
        cancel: (reason: unknown) => {
          const i = this.waiters.indexOf(entry);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(reason);
        },
      };
      this.waiters.push(entry);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private take(): () => void {
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.drain();
    };
  }

  private drain(): void {
    while (this.active < this.limit && this.waiters.length > 0) this.waiters.shift()!.grant();
  }
}

/** One Semaphore per key (e.g. provider id), limit from a map; a key without a limit is unlimited. */
export class KeyedSemaphores {
  private readonly byKey = new Map<string, Semaphore>();

  constructor(private limits: Readonly<Record<string, number>> = {}) {}

  setLimits(limits: Readonly<Record<string, number>>): void {
    this.limits = limits;
    for (const [k, s] of this.byKey) s.setLimit(this.limitOf(k));
  }

  acquire(key: string, signal?: AbortSignal): Promise<() => void> {
    let s = this.byKey.get(key);
    if (!s) this.byKey.set(key, (s = new Semaphore(this.limitOf(key))));
    return s.acquire(signal);
  }

  private limitOf(key: string): number {
    const n = this.limits[key];
    return typeof n === 'number' && n >= 1 ? n : Infinity;
  }
}
