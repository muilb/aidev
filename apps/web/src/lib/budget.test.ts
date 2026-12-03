import { describe, expect, it } from 'vitest';
import { budgetBar, budgetCapPlaceholder, formatCap, parseBudgetCap, roleTokens, suggestBudgetCap } from './budget';
import { reasonLabel } from './format';
import { buildResumeBody, blockerText } from './resume';
import { EMPTY_CHOICE } from './models';
import { needsYou, needsYouKind, NEEDS_LABEL, type SessionRow } from './sessions';

const form = { from: 'REVIEWING' as const, note: '', maxIterations: '', reviewerOpen: false, reviewer: EMPTY_CHOICE, iteration: 1 };

describe('token budget helpers (B-072)', () => {
  it('end reason `budget` has a label', () => {
    expect(reasonLabel('budget')).toMatch(/token budget/i);
  });

  it('budgetBar: none without a cap; percent, near and exhausted', () => {
    expect(budgetBar(10, null)).toBeNull();
    expect(budgetBar(10, undefined)).toBeNull();
    expect(budgetBar(250, 1000)).toMatchObject({ pct: 25, exhausted: false, near: false, text: '250 / 1000 tokens' });
    expect(budgetBar(850, 1000)).toMatchObject({ pct: 85, near: true, exhausted: false });
    expect(budgetBar(1000, 1000)).toMatchObject({ pct: 100, exhausted: true, near: false });
    expect(budgetBar(5000, 1000)).toMatchObject({ pct: 100, exhausted: true });
  });

  it('roleTokens: per role totals, empty roles left out', () => {
    expect(roleTokens(undefined)).toEqual([]);
    expect(roleTokens({ implementer: { inputTokens: 10, outputTokens: 5 }, reviewer: { inputTokens: 0, outputTokens: 0 } })).toEqual([{ role: 'implementer', label: 'implementer', tokens: 15 }]);
    expect(roleTokens({ implementer: { inputTokens: 10, outputTokens: 5 }, reviewer: { inputTokens: 0, outputTokens: 0 } }, true)).toEqual([{ role: 'implementer', label: 'coordinator', tokens: 15 }]);
  });

  it('parseBudgetCap: empty is unset; k/m suffixes; must exceed what was used', () => {
    expect(parseBudgetCap('', 100)).toEqual({});
    expect(parseBudgetCap('500k', 0)).toEqual({ value: 500_000 });
    expect(parseBudgetCap('1.5m', 0)).toEqual({ value: 1_500_000 });
    expect(parseBudgetCap('1,000', 0)).toEqual({ value: 1000 });
    expect(parseBudgetCap('100', 100).error).toMatch(/above the 100 tokens/);
    expect(parseBudgetCap('101', 100)).toEqual({ value: 101 });
    expect(parseBudgetCap('abc', 0).error).toBeTruthy();
    expect(parseBudgetCap('-5', 0).error).toBeTruthy();
    expect(parseBudgetCap('0', 0).error).toBeTruthy();
  });

  it('suggestBudgetCap: about double, rounded up to 10k, at least 10k', () => {
    expect(suggestBudgetCap(0)).toBe(10_000);
    expect(suggestBudgetCap(12_345)).toBe(30_000);
  });

  it('formatCap writes a cap the way the box takes it', () => {
    expect(formatCap(500_000)).toBe('500k');
    expect(formatCap(1_500_000)).toBe('1.5m');
    expect(formatCap(12_345)).toBe('12345');
    expect(formatCap(1_000)).toBe('1k');
  });

  it('budgetCapPlaceholder: the skill cap first, then Settings, else no limit', () => {
    expect(budgetCapPlaceholder(500_000, 100_000)).toBe('500k (skill)');
    expect(budgetCapPlaceholder(undefined, 100_000)).toBe('100k (settings)');
    expect(budgetCapPlaceholder(null, null)).toBe('no limit');
    expect(budgetCapPlaceholder(0, 0)).toBe('no limit');
  });

  it('buildResumeBody: sends budgetCap only when given and validates it against the used tokens', () => {
    expect(buildResumeBody(form).body).toEqual({ from: 'REVIEWING' });
    expect(buildResumeBody({ ...form, budgetCap: '200k', tokensUsed: 15 }).body).toEqual({ from: 'REVIEWING', budgetCap: 200_000 });
    expect(buildResumeBody({ ...form, budgetCap: '10', tokensUsed: 15 }).error).toMatch(/above/);
    expect(blockerText('budget_exhausted')).toMatch(/budget/i);
    expect(blockerText('invalid_budget_cap')).toMatch(/budget/i);
  });

  it('Needs you: a resumable session stopped by the budget is its own kind; a blocked one is not listed', () => {
    const base: SessionRow = {
      id: 't', seq: 1, description: 'd', state: 'STOPPED', pendingApproval: null, queued: false, createdAt: '', updatedAt: '', projectId: 'p', projectName: 'p', iteration: 1, effectiveMaxIterations: 5,
      endReason: 'budget',
      resumable: { reviewing: null, implementing: null },
    };
    expect(needsYouKind(base)).toBe('budget');
    expect(NEEDS_LABEL.budget).toMatch(/budget/i);
    expect(needsYou([base]).map((x) => x.kind)).toEqual(['budget']);
    expect(needsYouKind({ ...base, endReason: 'agent_error' })).toBe('resume');
    expect(needsYouKind({ ...base, resumable: { reviewing: 'no_worktree', implementing: 'no_worktree' } })).toBeNull();
  });
});
