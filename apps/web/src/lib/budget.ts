import { formatTokens } from './format';

/*
 * B-072 / B-109: token budget helpers. The budget of a session counts all its runs in budget tokens: each kind of token
 * weighted by what it costs relative to plain input (server: `budgetTokens`, D-180). Pure; the page only renders.
 */

/** What a budget token is, for hints and tooltips. */
export const BUDGET_HINT = 'Budget tokens weigh each kind of token by its cost: plain input counts 1, input read from the cache 0.1, input written to the cache 1.25, output 5.';

/** "319.8k in (301.2k cached) · 4.2k out": the tokens of a turn; the cached part is input the agent re-read from the prompt cache. */
export function usageText(u: { inputTokens: number; outputTokens: number; cacheReadTokens?: number }): string {
  const cached = u.cacheReadTokens && u.cacheReadTokens > 0 ? ` (${formatTokens(u.cacheReadTokens)} cached)` : '';
  return `${formatTokens(u.inputTokens)} in${cached} · ${formatTokens(u.outputTokens)} out`;
}

export interface BudgetBar {
  used: number;
  cap: number;
  /** 0–100, clamped. */
  pct: number;
  /** used >= cap: the next turn boundary stops the session (or already did). */
  exhausted: boolean;
  /** Close to the cap (>= 80%) but not used up. */
  near: boolean;
  text: string;
}

/** The cap bar of the session page; null when there is no cap. */
export function budgetBar(used: number, cap: number | null | undefined): BudgetBar | null {
  if (cap === null || cap === undefined || !(cap > 0)) return null;
  const pct = Math.max(0, Math.min(100, Math.round((used / cap) * 100)));
  const exhausted = used >= cap;
  return { used, cap, pct, exhausted, near: !exhausted && pct >= 80, text: `${formatTokens(used)} / ${formatTokens(cap)} budget tokens` };
}

/** "implementer 8000 · reviewer 4000" parts of a summary's per-role totals; roles with nothing are left out. */
export function roleTokens(
  byRole: Record<'implementer' | 'reviewer', { inputTokens: number; outputTokens: number }> | undefined,
  /** B-097: a coordinator's turns are recorded as `implementer`; label that share "coordinator". */
  coordinator = false,
): { role: 'implementer' | 'reviewer'; label: string; tokens: number }[] {
  if (!byRole) return [];
  return (['implementer', 'reviewer'] as const)
    .map((role) => ({ role, label: coordinator && role === 'implementer' ? 'coordinator' : role, tokens: (byRole[role]?.inputTokens ?? 0) + (byRole[role]?.outputTokens ?? 0) }))
    .filter((r) => r.tokens > 0);
}

/**
 * Parses the token-cap box: '' = unset; digits with an optional `k` / `m` suffix ("500k", "1.5m"). A new cap must be above
 * the budget tokens already used (server: `invalid_budget_cap`).
 */
export function parseBudgetCap(raw: string, used: number): { value?: number; error?: string } {
  const s = raw.trim().toLowerCase().replace(/[,_\s]/g, '');
  if (!s) return {};
  const m = /^(\d+(?:\.\d+)?)([km]?)$/.exec(s);
  if (!m) return { error: 'Token budget must be a number of tokens, e.g. 500000 or 500k' };
  const n = Math.round(Number(m[1]) * (m[2] === 'k' ? 1_000 : m[2] === 'm' ? 1_000_000 : 1));
  if (!Number.isSafeInteger(n) || n < 1) return { error: 'Token budget must be at least 1 token' };
  if (n <= used) return { error: `Token budget must be above the ${used} budget token${used === 1 ? '' : 's'} already used` };
  return { value: n };
}

/** A suggestion for the new cap of a session that used up its budget: about double what it used, rounded up to 10k. */
export function suggestBudgetCap(used: number): number {
  return Math.max(10_000, Math.ceil((used * 2) / 10_000) * 10_000);
}

/** A cap written the way the box takes it: "500k", "1.5m", or the plain number. */
export function formatCap(n: number): string {
  if (n >= 1_000_000 && n % 100_000 === 0) return `${n / 1_000_000}m`;
  if (n >= 1_000 && n % 100 === 0) return `${n / 1_000}k`;
  return String(n);
}

/**
 * Placeholder of the New session token box (B-074): the cap that applies when the box is left empty, the chosen skill's
 * first, then Settings' default.
 */
export function budgetCapPlaceholder(skillCap: number | null | undefined, defaultCap: number | null | undefined): string {
  if (skillCap && skillCap > 0) return `${formatCap(skillCap)} (skill)`;
  if (defaultCap && defaultCap > 0) return `${formatCap(defaultCap)} (settings)`;
  return 'no limit';
}
