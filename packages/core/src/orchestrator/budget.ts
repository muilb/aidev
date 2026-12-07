import type { AuditLog } from '../audit/auditLog.js';

/**
 * B-072 / B-109: token budget helpers. The budget of a task counts every agent turn of all its runs, in **budget tokens**:
 * each kind of token weighted by what it costs relative to plain input (D-180).
 */

/**
 * D-180: weight of each kind of token in the budget, relative to one plain input token. These are the list-price ratios
 * of the Claude models (cache read 0.05 to 0.1 of input, 5-minute cache write 1.25, output 5); the higher cache-read
 * ratio is used. An agent conversation re-reads itself from the cache on every model call, so counting those reads in
 * full (as before B-109) made the budget measure the number of tool calls, not the work.
 */
export const BUDGET_WEIGHTS = { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 } as const;

/** The token counts of a `usage` event (or a sum of them). */
export interface UsageTokens {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/**
 * Budget tokens of a usage (not rounded: round a sum once). The cache parts are parts of `inputTokens`; a usage without
 * them (other providers, logs from before B-109) counts all its input as plain input.
 */
export function budgetTokens(u: UsageTokens): number {
  const input = Math.max(0, u.inputTokens ?? 0);
  const read = Math.min(input, Math.max(0, u.cacheReadTokens ?? 0));
  const write = Math.min(input - read, Math.max(0, u.cacheWriteTokens ?? 0));
  const w = BUDGET_WEIGHTS;
  return (input - read - write) * w.input + read * w.cacheRead + write * w.cacheWrite + Math.max(0, u.outputTokens ?? 0) * w.output;
}

/**
 * Budget tokens a task has used so far over all its runs: every `usage` agent event in the audit, weighted
 * (`budgetTokens`), rounded once. Includes runs that were interrupted before recording `task_finished`.
 */
export function tokensUsedBy(audit: AuditLog, taskId: string): number {
  let total = 0;
  for (const e of audit.list({ taskId })) {
    if (e.type !== 'agent_event') continue;
    const ev = (e.payload as { event?: { type?: string } & UsageTokens }).event;
    if (ev?.type === 'usage') total += budgetTokens(ev);
  }
  return Math.round(total);
}

/**
 * D-163: plain tokens (input + output, not weighted) used by several tasks together (an epic: the coordinator and its
 * children), aggregated in SQL without reading every audit event into memory. A number to show, not a budget.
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
