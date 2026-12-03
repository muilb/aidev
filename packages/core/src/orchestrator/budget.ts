import type { AuditLog } from '../audit/auditLog.js';

/** B-072: token budget helpers. The budget counts input + output tokens of every agent turn of a task, all runs. */

/**
 * Tokens a task has used so far over all its runs: the sum of every `usage` agent event in the audit (the same
 * source the summary falls back on, D-98). Includes runs that were interrupted before recording `task_finished`.
 */
export function tokensUsedBy(audit: AuditLog, taskId: string): number {
  let total = 0;
  for (const e of audit.list({ taskId })) {
    if (e.type !== 'agent_event') continue;
    const ev = (e.payload as { event?: { type?: string; inputTokens?: number; outputTokens?: number } }).event;
    if (ev?.type === 'usage') total += (ev.inputTokens ?? 0) + (ev.outputTokens ?? 0);
  }
  return total;
}

/**
 * D-163: tokens used by several tasks together (an epic: the coordinator and its children), aggregated in SQL. Same total
 * as `tokensUsedBy` summed over `taskIds` (tested), without reading every audit event into memory.
 */
export function tokensUsedByAll(audit: AuditLog, taskIds: readonly string[]): number {
  return audit.usageTokens([...new Set(taskIds)]);
}

/** Cap of a task: task → skill → app default (D-128 order); null = no limit. A cap of 0 or less counts as none. */
export function effectiveBudgetCap(
  task: { budgetCap: number | null },
  skill: { budgetCap?: number } | undefined,
  defaultCap: number | null | undefined,
): number | null {
  const cap = task.budgetCap ?? skill?.budgetCap ?? defaultCap ?? null;
  return cap !== null && cap > 0 ? cap : null;
}
