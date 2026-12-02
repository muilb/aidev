import { describe, expect, it } from 'vitest';
import { KeyedSemaphores, Semaphore } from '../src/index.js';

describe('Semaphore (B-026)', () => {
  it('FIFO waiters, abortable wait, raising the limit grants waiters, release is idempotent', async () => {
    const s = new Semaphore(1);
    const r1 = await s.acquire();
    const order: string[] = [];
    const ctl = new AbortController();
    const w2 = s.acquire(ctl.signal).then((r) => (order.push('2'), r));
    const w3 = s.acquire().then((r) => (order.push('3'), r));
    expect(s.waiting).toBe(2);
    ctl.abort(new Error('stop'));
    await expect(w2).rejects.toThrow('stop');
    expect(s.waiting).toBe(1);
    r1();
    r1();
    const r3 = await w3;
    expect(order).toEqual(['3']);
    expect(s.running).toBe(1);
    const w4 = s.acquire();
    const w5 = s.acquire();
    s.setLimit(3);
    await Promise.all([w4, w5]);
    expect(s.running).toBe(3);
    r3();
    expect(s.running).toBe(2);
    await expect(s.acquire(AbortSignal.abort(new Error('early')))).rejects.toThrow('early');
  });

  it('KeyedSemaphores: a key without a limit never waits; setLimits applies to existing keys', async () => {
    const k = new KeyedSemaphores({ claude: 1 });
    await k.acquire('codex');
    await k.acquire('codex');
    const r = await k.acquire('claude');
    let got = false;
    const w = k.acquire('claude').then(() => (got = true));
    await new Promise((res) => setTimeout(res, 5));
    expect(got).toBe(false);
    k.setLimits({ claude: 2 });
    await w;
    expect(got).toBe(true);
    r();
  });
});
