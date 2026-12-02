import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { AuditLog, GENESIS_HASH, computeEventHash, openDatabase, type Db } from '../src/index.js';
import { tempDir } from './helpers.js';

let db: Db;
let dir: string;

function setup() {
  dir = tempDir();
  db = openDatabase({ path: join(dir, 'aidev.db') });
  let n = 0;
  const clock = { now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, n++)) };
  return new AuditLog(db, clock);
}

afterEach(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('AuditLog', () => {
  it('appends events forming a hash chain', () => {
    const log = setup();
    const a = log.append({ taskId: 't1', actor: 'system', type: 'x', payload: { b: 2, a: 1 } });
    const b = log.append({ taskId: 't2', actor: 'user', type: 'y', payload: [1, 2] });
    const c = log.append({ actor: 'gate', type: 'z' });
    expect(a.hashPrev).toBe(GENESIS_HASH);
    expect(b.hashPrev).toBe(a.hash);
    expect(c.hashPrev).toBe(b.hash);
    expect(c.taskId).toBeNull();
    expect(log.verify()).toEqual({ ok: true, count: 3 });
  });

  it('stores canonical JSON payloads and filters by task / time', () => {
    const log = setup();
    log.append({ taskId: 't1', actor: 'system', type: 'x', payload: { b: 2, a: 1 } });
    log.append({ taskId: 't2', actor: 'user', type: 'y' });
    log.append({ taskId: 't1', actor: 'claude', type: 'z' });
    const raw = db.prepare('SELECT payload FROM audit_events WHERE id = 1').get() as { payload: string };
    expect(raw.payload).toBe('{"a":1,"b":2}');
    expect(log.list({ taskId: 't1' }).map((e) => e.type)).toEqual(['x', 'z']);
    expect(log.list({ from: '2026-01-01T00:00:01.000Z' }).map((e) => e.id)).toEqual([2, 3]);
    expect(log.list({ to: '2026-01-01T00:00:00.000Z' }).map((e) => e.id)).toEqual([1]);
    const lines = log.exportJsonl({ taskId: 't1' }).split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).payload).toEqual({ a: 1, b: 2 });
  });

  it('hash distinguishes a null task_id from an empty one', () => {
    const base = { id: 1, ts: 't', actor: 'system', type: 'x', payload: 'null', hashPrev: GENESIS_HASH };
    expect(computeEventHash({ ...base, taskId: null })).not.toBe(computeEventHash({ ...base, taskId: '' }));
  });

  it('is append-only at the database level', () => {
    const log = setup();
    log.append({ actor: 'system', type: 'x' });
    expect(() => db.prepare("UPDATE audit_events SET type = 'hacked'").run()).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM audit_events').run()).toThrow(/append-only/);
  });

  it('verify() detects an edited payload', () => {
    const log = setup();
    for (let i = 0; i < 4; i++) log.append({ taskId: 't', actor: 'system', type: 'e', payload: { i } });
    db.exec('DROP TRIGGER audit_events_no_update');
    db.prepare(`UPDATE audit_events SET payload = '{"i":99}' WHERE id = 3`).run();
    expect(log.verify()).toEqual({ ok: false, count: 2, brokenAtId: 3, reason: 'hash_mismatch' });
  });

  it('verify() detects a deleted row', () => {
    const log = setup();
    for (let i = 0; i < 4; i++) log.append({ actor: 'system', type: 'e', payload: { i } });
    db.exec('DROP TRIGGER audit_events_no_delete');
    db.prepare('DELETE FROM audit_events WHERE id = 2').run();
    expect(log.verify()).toMatchObject({ ok: false, brokenAtId: 3, reason: 'chain_broken' });
  });

  it('verify() detects a recomputed-hash forgery that does not fix the chain', () => {
    const log = setup();
    for (let i = 0; i < 3; i++) log.append({ actor: 'system', type: 'e', payload: { i } });
    db.exec('DROP TRIGGER audit_events_no_update');
    // Attacker edits row 2 and updates its own hash, but row 3 still points at the old hash.
    db.prepare(`UPDATE audit_events SET hash = 'f' || substr(hash, 2) WHERE id = 2`).run();
    const r = log.verify();
    expect(r.ok).toBe(false);
  });

  it('interleaved appends from several concurrent runners keep seq/hash linear and verify ok (B-028)', async () => {
    const log = setup();
    const runners = ['t1', 't2', 't3', 't4'];
    const per = 25;
    // Each "runner" yields to the event loop between appends, as parallel TaskRunners do.
    await Promise.all(
      runners.map(async (taskId, r) => {
        for (let i = 0; i < per; i++) {
          log.append({ taskId, actor: 'system', type: 'step', payload: { r, i } });
          await new Promise((res) => setImmediate(res));
        }
      }),
    );
    const all = log.list({});
    expect(all).toHaveLength(runners.length * per);
    expect(all.map((e) => e.id)).toEqual(all.map((_, i) => i + 1));
    expect(all[0]!.hashPrev).toBe(GENESIS_HASH);
    all.forEach((e, i) => {
      if (i > 0) expect(e.hashPrev).toBe(all[i - 1]!.hash);
    });
    // Actually interleaved, and each runner's own events stay in order.
    expect(all.filter((e, i) => i > 0 && e.taskId !== all[i - 1]!.taskId).length).toBeGreaterThan(per);
    for (const taskId of runners) {
      expect(log.list({ taskId }).map((e) => (e.payload as { i: number }).i)).toEqual(Array.from({ length: per }, (_, i) => i));
    }
    expect(log.verify()).toEqual({ ok: true, count: runners.length * per });
  });
});
