import { createHash } from 'node:crypto';
import type { Db } from '../db/database.js';
import type { Actor, Clock } from '../types.js';
import { systemClock } from '../types.js';

/** hash_prev of the first event in the chain. */
export const GENESIS_HASH = '0'.repeat(64);

export interface AuditEvent {
  id: number;
  taskId: string | null;
  ts: string;
  actor: Actor;
  type: string;
  payload: unknown;
  hashPrev: string;
  hash: string;
}

export interface AuditQuery {
  taskId?: string;
  /** Inclusive ISO timestamps. */
  from?: string;
  to?: string;
  afterId?: number;
  /** Only these event types (D-163: bounded reads of one kind of event). */
  types?: readonly string[];
  limit?: number;
}

export type VerifyResult =
  | { ok: true; count: number }
  | { ok: false; count: number; brokenAtId: number; reason: 'hash_mismatch' | 'chain_broken' };

interface AuditRow {
  id: number;
  task_id: string | null;
  ts: string;
  actor: string;
  type: string;
  payload: string;
  hash_prev: string;
  hash: string;
}

/** Stable JSON: object keys sorted recursively, so the stored text (and hash) is deterministic. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value === undefined ? null : value, (_key, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return v;
  });
}

/** sha256 over JSON.stringify of [hash_prev, id, task_id, ts, actor, type, payload]; null task_id ≠ ''. */
export function computeEventHash(e: {
  id: number;
  taskId: string | null;
  ts: string;
  actor: string;
  type: string;
  payload: string;
  hashPrev: string;
}): string {
  return createHash('sha256')
    .update(JSON.stringify([e.hashPrev, e.id, e.taskId, e.ts, e.actor, e.type, e.payload]))
    .digest('hex');
}

function toEvent(r: AuditRow): AuditEvent {
  return {
    id: r.id,
    taskId: r.task_id,
    ts: r.ts,
    actor: r.actor as Actor,
    type: r.type,
    payload: JSON.parse(r.payload) as unknown,
    hashPrev: r.hash_prev,
    hash: r.hash,
  };
}

/**
 * Append-only audit log with a global sha256 hash chain (SPEC §9, D-17).
 * UPDATE/DELETE are blocked by triggers; `verify()` detects edits made around them.
 */
export class AuditLog {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock = systemClock,
  ) {}

  append(input: { taskId?: string | null; actor: Actor; type: string; payload?: unknown }): AuditEvent {
    const tx = this.db.transaction((): AuditEvent => {
      const last = this.db.prepare('SELECT id, hash FROM audit_events ORDER BY id DESC LIMIT 1').get() as
        | { id: number; hash: string }
        | undefined;
      const row = {
        id: (last?.id ?? 0) + 1,
        taskId: input.taskId ?? null,
        ts: this.clock.now().toISOString(),
        actor: input.actor,
        type: input.type,
        payload: canonicalJson(input.payload ?? null),
        hashPrev: last?.hash ?? GENESIS_HASH,
      };
      const hash = computeEventHash(row);
      this.db
        .prepare(
          'INSERT INTO audit_events (id, task_id, ts, actor, type, payload, hash_prev, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(row.id, row.taskId, row.ts, row.actor, row.type, row.payload, row.hashPrev, hash);
      return { ...row, payload: JSON.parse(row.payload) as unknown, hash };
    });
    return tx.immediate();
  }

  list(query: AuditQuery = {}): AuditEvent[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (query.taskId !== undefined) {
      where.push('task_id = ?');
      params.push(query.taskId);
    }
    if (query.from) {
      where.push('ts >= ?');
      params.push(query.from);
    }
    if (query.to) {
      where.push('ts <= ?');
      params.push(query.to);
    }
    if (query.afterId !== undefined) {
      where.push('id > ?');
      params.push(query.afterId);
    }
    if (query.types !== undefined) {
      if (query.types.length === 0) return [];
      where.push(`type IN (${query.types.map(() => '?').join(', ')})`);
      params.push(...query.types);
    }
    let sql = `SELECT * FROM audit_events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id`;
    if (query.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(query.limit);
    }
    return (this.db.prepare(sql).all(...params) as AuditRow[]).map(toEvent);
  }

  /**
   * D-163: input + output tokens of every `usage` agent event of these tasks, summed in SQL (no payload is parsed in JS).
   * Gives the same number as summing `tokensUsedBy` over the tasks; used where many tasks are counted per request (board).
   */
  usageTokens(taskIds: readonly string[]): number {
    if (taskIds.length === 0) return 0;
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(COALESCE(json_extract(payload, '$.event.inputTokens'), 0) + COALESCE(json_extract(payload, '$.event.outputTokens'), 0)), 0) AS n
         FROM audit_events
         WHERE task_id IN (${taskIds.map(() => '?').join(', ')}) AND type = 'agent_event' AND json_extract(payload, '$.event.type') = 'usage'`,
      )
      .get(...taskIds) as { n: number };
    return row.n;
  }

  /** One JSON object per line (for the Audit screen export). */
  exportJsonl(query: AuditQuery = {}): string {
    return this.list(query)
      .map((e) => JSON.stringify(e))
      .join('\n');
  }

  /**
   * Walk the whole chain in id order. Detects edited rows (hash mismatch) and
   * removed/reordered/inserted rows (hash_prev not equal to previous row's hash).
   * Truncation of the newest rows is not detectable by a chain alone.
   */
  verify(): VerifyResult {
    let prev = GENESIS_HASH;
    let count = 0;
    for (const r of this.db.prepare('SELECT * FROM audit_events ORDER BY id').iterate() as IterableIterator<AuditRow>) {
      if (r.hash_prev !== prev) return { ok: false, count, brokenAtId: r.id, reason: 'chain_broken' };
      const expected = computeEventHash({
        id: r.id,
        taskId: r.task_id,
        ts: r.ts,
        actor: r.actor,
        type: r.type,
        payload: r.payload,
        hashPrev: r.hash_prev,
      });
      if (expected !== r.hash) return { ok: false, count, brokenAtId: r.id, reason: 'hash_mismatch' };
      prev = r.hash;
      count++;
    }
    return { ok: true, count };
  }
}
