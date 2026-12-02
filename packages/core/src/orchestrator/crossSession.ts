import type { AuditLog } from '../audit/auditLog.js';
import type { CrossEvent, CrossEventStore, TaskStore } from '../db/stores.js';
import type { Actor } from '../types.js';
import type { OrchestratorEventBody } from './events.js';

/** `cross_events.payload` of kind `overlap` (B-057). */
export interface OverlapPayload {
  projectId: string;
  /** Every overlapping file reported so far for this pair (sorted union). */
  files: string[];
}

export interface OverlapDetectorDeps {
  tasks: Pick<TaskStore, 'get'>;
  audit: Pick<AuditLog, 'list'>;
  crossEvents: CrossEventStore;
  /** Tasks in progress in this orchestrator: running or waiting for an approval (they hold a slot, D-124). */
  activeTaskIds: () => string[];
  /** Orchestrator.record (audit + listeners). */
  record: (body: OrchestratorEventBody, actor: Actor) => void;
}

/**
 * Two sessions of one project changing the same files (B-057; only possible with `maxPerProject >= 2`, Q8).
 * Fed every recorded event (`observe`), it never changes a run: it only stores a `cross_events` row of kind
 * `overlap` and records `overlap_detected` on the task that just committed. Handling the overlap is B-058.
 *
 * - **When:** after a task's `commit`, once the round's `diff` (recorded right after the commit) is known.
 * - **Files compared:** `diff.files` of each task's latest `diff` event. That diff is `baseRef..HEAD`
 *   (D-85), so it is already cumulative over every round since the base, not just the last round.
 *   A task without a `diff` in this process yet (e.g. just resumed) falls back to its last `diff` in the audit log.
 * - **Against:** the other tasks of the same project that are running or waiting for an approval. Finished,
 *   queued or not-yet-started tasks are not compared.
 * - **Once per pair + files:** a pair whose overlap only has files already reported for it (in its latest
 *   `overlap` row, whatever its status) gives nothing new. New files on an `open` row → that row's
 *   `payload.files` grows (union) and a new `overlap_detected` is recorded with the same `crossEventId`;
 *   new files after the row was resolved/dismissed → a new row.
 */
export class OverlapDetector {
  /** `diff.files` of each task's latest `diff` seen in this process. */
  private readonly files = new Map<string, string[]>();
  /** Tasks whose `commit` waits for the round's `diff`. */
  private readonly committed = new Set<string>();

  constructor(private readonly deps: OverlapDetectorDeps) {}

  observe(e: OrchestratorEventBody): void {
    switch (e.type) {
      case 'commit':
        this.committed.add(e.taskId);
        return;
      case 'diff':
        this.files.set(e.taskId, [...e.diff.files]);
        if (this.committed.delete(e.taskId)) this.check(e.taskId);
        return;
      case 'task_finished':
        this.files.delete(e.taskId);
        this.committed.delete(e.taskId);
        return;
      default:
        return;
    }
  }

  private filesOf(taskId: string): string[] {
    const known = this.files.get(taskId);
    if (known) return known;
    const last = this.deps.audit
      .list({ taskId })
      .filter((a) => a.type === 'diff')
      .at(-1)?.payload as { diff?: { files?: string[] } } | undefined;
    return last?.diff?.files ?? [];
  }

  private check(taskId: string): void {
    const task = this.deps.tasks.get(taskId);
    if (!task) return;
    const mine = new Set(this.filesOf(taskId));
    if (mine.size === 0) return;
    for (const otherId of this.deps.activeTaskIds()) {
      if (otherId === taskId || this.deps.tasks.get(otherId)?.projectId !== task.projectId) continue;
      const files = [...new Set(this.filesOf(otherId).filter((f) => mine.has(f)))].sort();
      if (files.length === 0) continue;
      const latest = this.deps.crossEvents.list({ kind: 'overlap', taskIds: [taskId, otherId] }).at(-1) as CrossEvent<OverlapPayload> | undefined;
      const reported = new Set(latest?.payload.files ?? []);
      if (files.every((f) => reported.has(f))) continue;
      const row =
        latest && latest.status === 'open'
          ? this.deps.crossEvents.update(latest.id, { payload: { ...latest.payload, files: [...new Set([...reported, ...files])].sort() } })
          : this.deps.crossEvents.create<OverlapPayload>({ kind: 'overlap', taskIds: [taskId, otherId], payload: { projectId: task.projectId, files } });
      this.deps.record({ type: 'overlap_detected', taskId, taskIds: row.taskIds, files, crossEventId: row.id }, 'system');
    }
  }
}

// ---------------------------------------------------------------- dependencies (B-058)

/**
 * Whether adding "`taskId` depends on `dependsOn`" closes a cycle: `dependsOn` is `taskId` itself, or already
 * (transitively) depends on it. `edges` = every stored dependency.
 */
export function closesCycle(edges: readonly { taskId: string; dependsOn: string }[], taskId: string, dependsOn: string): boolean {
  const next = new Map<string, string[]>();
  for (const e of edges) next.set(e.taskId, [...(next.get(e.taskId) ?? []), e.dependsOn]);
  const seen = new Set<string>();
  const stack = [dependsOn];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === taskId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(next.get(id) ?? []));
  }
  return false;
}

/**
 * Order of two tasks for a `sequence`/`stack` decision without an explicit `first` (B-058): the task that
 * started first (its first `task_state` out of CREATED in the audit log) goes first; a task that has not
 * started counts as later; ties (neither started) → lower `seq`. Returns `[first, second]`.
 */
export function startOrder(audit: Pick<AuditLog, 'list'>, tasks: Pick<TaskStore, 'get'>, ids: readonly [string, string]): [string, string] {
  const startedAt = (id: string) =>
    audit.list({ taskId: id }).find((e) => e.type === 'task_state' && (e.payload as { from?: string }).from === 'CREATED')?.id ?? Number.POSITIVE_INFINITY;
  const [a, b] = ids;
  const sa = startedAt(a);
  const sb = startedAt(b);
  if (sa !== sb) return sa < sb ? [a, b] : [b, a];
  return (tasks.get(a)?.seq ?? 0) <= (tasks.get(b)?.seq ?? 0) ? [a, b] : [b, a];
}

/** B-059: payload of a `base_sync_pending` event. */
export interface BaseSyncPending {
  from: string;
  to: string;
  branch: string;
  iteration: number;
  confirmedFiles?: string[];
}

/**
 * B-059: the last `base_sync_pending` of a task that no `base_rebased`, `base_rebase_conflict` or `base_rebase_failed`
 * followed — a harness rebase whose run ended before its outcome was stored — or undefined.
 */
export function openBaseSync(audit: Pick<AuditLog, 'list'>, taskId: string): BaseSyncPending | undefined {
  let open: BaseSyncPending | undefined;
  for (const e of audit.list({ taskId })) {
    if (e.type === 'base_sync_pending') open = e.payload as BaseSyncPending;
    else if (e.type === 'base_rebased' || e.type === 'base_rebase_conflict' || e.type === 'base_rebase_failed') open = undefined;
  }
  return open;
}

/**
 * The last commit with a sha recorded for a task, if any: a `commit` event, or the new HEAD of a later harness
 * rebase (`base_rebased.head`, B-059 — the rebase rewrote the earlier commits).
 */
export function lastCommitSha(audit: Pick<AuditLog, 'list'>, taskId: string): string | undefined {
  return audit
    .list({ taskId })
    .map((e) => (e.type === 'commit' ? (e.payload as { sha: string | null }).sha : e.type === 'base_rebased' ? (e.payload as { head: string }).head : null))
    .filter((s): s is string => !!s)
    .at(-1);
}
