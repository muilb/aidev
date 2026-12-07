import { describe, expect, it } from 'vitest';
import { coordinatorModelNote, defaultRolesFor, roleDefault, ROLE_DEFAULT_KEY, canSubmit, checkAllLabel, checkedText, checkRole, choicePayload, EMPTY_CHOICE, isModelBlock, modelsFor, previewAgent, sortModels, suggestReplacements, toggledEnabled, validateNewModel, withChoiceProvider } from './models';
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

describe('new session: effective agent preview (B-012)', () => {
  const settings = {
    defaultImplementer: { provider: 'claude' as const },
    defaultReviewer: { provider: 'codex' as const, model: 'gpt-5-codex', effort: 'high' },
    defaultImplementerSaved: false,
    defaultReviewerSaved: true,
  };
  const input = { settings, metaReviewer: 'codex' };

  it('task value > settings (when provider matches) > default', () => {
    const p = previewAgent('reviewer', EMPTY_CHOICE, input);
    expect(p.provider).toEqual({ value: 'codex', source: 'settings' });
    expect(p.model).toEqual({ value: 'gpt-5-codex', source: 'settings' });
    expect(p.effort).toEqual({ value: 'high', source: 'settings' });
    const q = previewAgent('reviewer', { provider: 'claude', model: '', effort: '' }, input);
    expect(q.provider.source).toBe('task');
    expect(q.model).toEqual({ value: null, source: 'default' });
    expect(previewAgent('reviewer', { provider: '', model: ' x ', effort: 'low' }, input).model).toEqual({ value: 'x', source: 'task' });
  });

  it('implementer is always claude; unsaved reviewer follows the server meta', () => {
    expect(previewAgent('implementer', EMPTY_CHOICE, input).provider.value).toBe('claude');
    const unsaved = { settings: { ...settings, defaultReviewerSaved: false }, metaReviewer: 'claude' };
    expect(previewAgent('reviewer', EMPTY_CHOICE, unsaved).provider).toEqual({ value: 'claude', source: 'default' });
    expect(previewAgent('reviewer', EMPTY_CHOICE, unsaved).model.value).toBeNull();
  });

  it('only sends what was set', () => {
    expect(choicePayload(EMPTY_CHOICE)).toBeUndefined();
    expect(choicePayload({ provider: 'codex', model: ' gpt-5.4 ', effort: '' })).toEqual({ provider: 'codex', model: 'gpt-5.4' });
  });

  it('keeps effort valid for the provider', () => {
    expect(withChoiceProvider({ provider: 'codex', model: '', effort: 'ultra' }, 'claude').effort).toBe('');
    expect(withChoiceProvider({ provider: 'claude', model: '', effort: 'high' }, 'codex').effort).toBe('high');
  });
});

describe('new session: blocking unavailable models (B-012)', () => {
  const settings = { defaultImplementer: { provider: 'claude' as const }, defaultReviewer: { provider: 'codex' as const }, defaultImplementerSaved: false, defaultReviewerSaved: false };
  const input = { settings, metaReviewer: 'codex' };
  const all = [row('codex', 'gpt-5.4', { enabled: true, status: 'unavailable' }), row('codex', 'gpt-5-codex', { enabled: true }), row('codex', 'other', { status: 'available' })];

  it('blocks an unavailable reviewer model and suggests replacements', () => {
    const c = checkRole('reviewer', { provider: '', model: 'gpt-5.4', effort: '' }, input, all);
    expect(c.blocked).toBe(true);
    expect(c.suggestions).toEqual(['other', 'gpt-5-codex']);
    expect(c.reason).toMatch(/gpt-5.4 is not available/);
  });

  it('does not block unchecked, available or empty models', () => {
    expect(checkRole('reviewer', { provider: '', model: 'gpt-5-codex', effort: '' }, input, all).blocked).toBe(false);
    expect(checkRole('reviewer', { provider: '', model: 'unknown', effort: '' }, input, all).blocked).toBe(false);
    expect(checkRole('reviewer', EMPTY_CHOICE, input, all).blocked).toBe(false);
  });

  it('a Settings default that is unavailable also blocks', () => {
    const s = { ...input, settings: { ...settings, defaultReviewer: { provider: 'codex' as const, model: 'gpt-5.4' }, defaultReviewerSaved: true } };
    expect(checkRole('reviewer', EMPTY_CHOICE, s, all).blocked).toBe(true);
  });

  it('submit needs a repository, a description and no blocked role', () => {
    const ok = { blocked: false, suggestions: [], status: 'unchecked' as const };
    const bad = { ...ok, blocked: true };
    const f = { hasProject: true, description: 'x', busy: false };
    expect(canSubmit(f, { implementer: ok, reviewer: ok })).toBe(true);
    expect(canSubmit(f, { implementer: ok, reviewer: bad })).toBe(false);
    expect(canSubmit({ ...f, description: ' ' }, { implementer: ok, reviewer: ok })).toBe(false);
    expect(canSubmit({ ...f, busy: true }, { implementer: ok, reviewer: ok })).toBe(false);
  });

  it('recognises the 422 body', () => {
    expect(isModelBlock({ error: 'e', role: 'reviewer', provider: 'codex', model: 'm', suggestions: [] })).toBe(true);
    expect(isModelBlock({ error: 'e' })).toBe(false);
    expect(isModelBlock(undefined)).toBe(false);
  });
});

describe('Settings: the default model of each role (B-108)', () => {
  const settings = { defaultImplementer: { provider: 'claude', model: 'sonnet' }, defaultReviewer: { provider: 'codex', model: 'gpt-5-codex' }, defaultCoordinator: { provider: 'claude', model: 'opus' } };
  it('only a Claude model can implement or coordinate; any provider can review', () => {
    expect(defaultRolesFor('claude')).toEqual(['implementer', 'reviewer', 'coordinator']);
    expect(defaultRolesFor('codex')).toEqual(['reviewer']);
    expect(defaultRolesFor('copilot')).toEqual(['reviewer']);
  });
  it('reads a role’s default and names the key it is saved under', () => {
    expect(roleDefault(settings, 'coordinator')).toEqual({ provider: 'claude', model: 'opus' });
    expect(roleDefault(settings, 'reviewer')).toEqual({ provider: 'codex', model: 'gpt-5-codex' });
    expect(roleDefault(settings, 'implementer')?.model).toBe('sonnet');
    expect(roleDefault(undefined, 'coordinator')).toBeUndefined();
    // a server from before B-108 sends no defaultCoordinator
    expect(roleDefault({ defaultImplementer: settings.defaultImplementer, defaultReviewer: settings.defaultReviewer }, 'coordinator')).toBeUndefined();
    expect(ROLE_DEFAULT_KEY).toEqual({ implementer: 'defaultImplementer', reviewer: 'defaultReviewer', coordinator: 'defaultCoordinator' });
  });
  it('says which model the coordinator runs: its own, else the implementer’s, else the provider default', () => {
    expect(coordinatorModelNote(settings)).toBe('The coordinator (it splits an epic into sessions) runs on opus.');
    expect(coordinatorModelNote({ ...settings, defaultCoordinator: { provider: 'claude' } })).toBe('The coordinator (it splits an epic into sessions) has no model of its own: it runs on the implementer\'s (sonnet). "Use as coordinator" on a Claude model gives it one.');
    expect(coordinatorModelNote({ defaultImplementer: { provider: 'claude' }, defaultReviewer: { provider: 'codex' } })).toContain("it runs on the implementer's, the provider default.");
    expect(coordinatorModelNote(undefined)).toContain('no model of its own');
  });
});
