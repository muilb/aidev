import type { AuditEvent, Db } from '@aidev/core';

export interface AuditFilter {
  taskId?: string;
  projectId?: string;
  /** Inclusive ISO timestamps. */
  from?: string;
  to?: string;
  actor?: string;
  type?: string;
}

interface Row {
  id: number;
  task_id: string | null;
  ts: string;
  actor: string;
  type: string;
  payload: string;
  hash_prev: string;
  hash: string;
}

function toEvent(r: Row): AuditEvent {
  return {
    id: r.id,
    taskId: r.task_id,
    ts: r.ts,
    actor: r.actor as AuditEvent['actor'],
    type: r.type,
    payload: JSON.parse(r.payload) as unknown,
    hashPrev: r.hash_prev,
    hash: r.hash,
  };
}

function where(f: AuditFilter): { sql: string; params: unknown[] } {
  const w: string[] = [];
  const params: unknown[] = [];
  if (f.taskId) {
    w.push('task_id = ?');
    params.push(f.taskId);
  }
  if (f.projectId) {
    w.push('task_id IN (SELECT id FROM tasks WHERE project_id = ?)');
    params.push(f.projectId);
  }
  if (f.from) {
    w.push('ts >= ?');
    params.push(f.from);
  }
  if (f.to) {
    w.push('ts <= ?');
    params.push(f.to);
  }
  if (f.actor) {
    w.push('actor = ?');
    params.push(f.actor);
  }
  if (f.type) {
    w.push('type = ?');
    params.push(f.type);
  }
  return { sql: w.length ? `WHERE ${w.join(' AND ')}` : '', params };
}

export function queryAudit(
  db: Db,
  f: AuditFilter,
  page: { limit: number; offset: number; order: 'asc' | 'desc' },
): { total: number; items: AuditEvent[] } {
  const { sql, params } = where(f);
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM audit_events ${sql}`).get(...params) as { n: number }).n;
  const rows = db
    .prepare(`SELECT * FROM audit_events ${sql} ORDER BY id ${page.order === 'asc' ? 'ASC' : 'DESC'} LIMIT ? OFFSET ?`)
    .all(...params, page.limit, page.offset) as Row[];
  return { total, items: rows.map(toEvent) };
}

/**
 * B-107: the event types present among the events matching `f` (its own `type` is ignored), with how many of each, by
 * name. Feeds the Type filter of the Audit page, so it offers only what the current selection holds.
 */
export function queryAuditTypes(db: Db, f: AuditFilter): { type: string; count: number }[] {
  const { sql, params } = where({ ...f, type: undefined });
  return db.prepare(`SELECT type, COUNT(*) AS count FROM audit_events ${sql} GROUP BY type ORDER BY type`).all(...params) as { type: string; count: number }[];
}

/** Streams every matching event (oldest first) as JSONL — same line format as AuditLog.exportJsonl. */
export function* iterateAuditJsonl(db: Db, f: AuditFilter): Generator<string> {
  const { sql, params } = where(f);
  for (const r of db.prepare(`SELECT * FROM audit_events ${sql} ORDER BY id`).iterate(...params) as IterableIterator<Row>) {
    yield JSON.stringify(toEvent(r)) + '\n';
  }
}
