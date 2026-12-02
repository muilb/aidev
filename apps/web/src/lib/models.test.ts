import { describe, expect, it } from 'vitest';
import { checkAllLabel, checkedText, modelsFor, sortModels, suggestReplacements, toggledEnabled, validateNewModel } from './models';
import type { ModelView } from './types';

const row = (provider: 'claude' | 'codex', model: string, o: Partial<ModelView> = {}): ModelView => ({ provider, model, enabled: false, source: 'catalog', status: 'unchecked', checkedAt: null, ...o });

const rows = [
  row('codex', 'gpt-5.4', { enabled: true, status: 'unavailable' }),
  row('claude', 'opus', { enabled: false }),
  row('codex', 'gpt-5-codex', { source: 'default', enabled: true }),
  row('claude', 'sonnet', { enabled: true, status: 'available' }),
  row('codex', 'my-model', { source: 'custom', enabled: true }),
  row('claude', 'haiku', { enabled: true }),
];

describe('models: sort and filter', () => {
  it('orders by provider, default first, enabled before disabled, then name', () => {
    expect(sortModels(rows).map((m) => m.model)).toEqual(['haiku', 'sonnet', 'opus', 'gpt-5-codex', 'gpt-5.4', 'my-model']);
    expect(modelsFor(rows, 'codex').map((m) => m.model)).toEqual(['gpt-5-codex', 'gpt-5.4', 'my-model']);
  });
});

describe('models: replacement suggestions', () => {
  it('same provider, not the blocked or unavailable model, available first, then enabled', () => {
    expect(suggestReplacements(rows, 'codex', 'gpt-5.4')).toEqual(['gpt-5-codex', 'my-model']);
    expect(suggestReplacements(rows, 'claude', 'haiku')).toEqual(['sonnet']);
  });
  it('is empty when nothing is usable', () => {
    expect(suggestReplacements([row('codex', 'x', { status: 'unavailable' })], 'codex', 'y')).toEqual([]);
  });
});

describe('models: enabled list', () => {
  it('toggling keeps the other stored models and drops default-only ones', () => {
    expect(toggledEnabled(rows, { provider: 'claude', model: 'opus' }, true)).toEqual([
      { provider: 'codex', model: 'gpt-5.4' },
      { provider: 'claude', model: 'sonnet' },
      { provider: 'codex', model: 'my-model' },
      { provider: 'claude', model: 'haiku' },
      { provider: 'claude', model: 'opus' },
    ]);
    expect(toggledEnabled(rows, { provider: 'claude', model: 'sonnet' }, false).map((m) => m.model)).not.toContain('sonnet');
  });
  it('validates a new model', () => {
    expect(validateNewModel(rows, 'codex', ' ').error).toBeTruthy();
    expect(validateNewModel(rows, 'codex', 'a b').error).toMatch(/spaces/);
    expect(validateNewModel(rows, 'codex', 'x'.repeat(201)).error).toMatch(/200/);
    expect(validateNewModel(rows, 'codex', 'gpt-5.4').error).toMatch(/already/);
    expect(validateNewModel(rows, 'claude', 'gpt-5.4')).toEqual({ model: 'gpt-5.4' });
    expect(validateNewModel(rows, 'codex', ' gpt-6 ')).toEqual({ model: 'gpt-6' });
  });
});

describe('models: labels', () => {
  it('check-all label names how many models it will run', () => {
    expect(checkAllLabel(rows)).toBe('Check 5 enabled models');
    expect(checkAllLabel([row('claude', 'a', { enabled: true })])).toBe('Check 1 enabled model');
  });
  it('relative check time', () => {
    const now = Date.parse('2026-01-01T01:00:00Z');
    expect(checkedText(null, now)).toBe('never');
    expect(checkedText('2026-01-01T00:59:40Z', now)).toBe('just now');
    expect(checkedText('2026-01-01T00:55:00Z', now)).toBe('5 min ago');
    expect(checkedText('2026-01-01T00:00:00Z', now)).toBe('1 h ago');
  });
});
