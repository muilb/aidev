import { describe, expect, it } from 'vitest';
import { agentFormDirty, changedAgentDefaults, describeAgent, reviewerProviderNote, reviewerSourceNote, toAgentForm, toAgentPayload, withProvider } from './agentDefaults';

describe('agentDefaults', () => {
  it('maps settings to form and back; empty = cleared', () => {
    expect(toAgentForm(undefined, 'codex')).toEqual({ provider: 'codex', model: '', effort: '' });
    const f = toAgentForm({ provider: 'codex', model: 'gpt-5-codex', effort: 'high' }, 'claude');
    expect(toAgentPayload({ ...f, model: '  m  ' })).toEqual({ provider: 'codex', model: 'm', effort: 'high' });
    expect(toAgentPayload({ provider: 'claude', model: '', effort: 'ultra' })).toEqual({ provider: 'claude', model: '', effort: '' });
  });
  it('drops an effort the new provider does not support', () => {
    expect(withProvider({ provider: 'codex', model: 'x', effort: 'ultra' }, 'claude')).toEqual({ provider: 'claude', model: 'x', effort: '' });
    expect(withProvider({ provider: 'codex', model: 'x', effort: 'high' }, 'claude').effort).toBe('high');
  });
  it('describes', () => {
    expect(describeAgent({ provider: 'claude', model: '', effort: '' })).toBe('Claude · SDK default model');
    expect(describeAgent({ provider: 'codex', model: 'gpt-5-codex', effort: 'high' })).toBe('Codex · gpt-5-codex · effort high');
  });
  it('notes that the reviewer provider has no effect yet', () => {
    expect(reviewerProviderNote('codex', 'claude')).toMatch(/currently Claude/);
    expect(reviewerProviderNote('codex', 'codex')).toMatch(/currently the same/);
    expect(reviewerProviderNote('codex', undefined)).toMatch(/no effect yet/);
  });
});

describe('agent defaults: only changed groups are saved (B-006)', () => {
  const loaded = { defaultImplementer: { provider: 'claude' as const }, defaultReviewer: { provider: 'claude' as const, model: 'opus' } };
  const forms = () => ({ defaultImplementer: toAgentForm(loaded.defaultImplementer, 'claude'), defaultReviewer: toAgentForm(loaded.defaultReviewer, 'codex') });

  it('unchanged forms send nothing (a value derived from AIDEV_REVIEWER is not pinned)', () => {
    expect(changedAgentDefaults(forms(), loaded)).toEqual({});
    // whitespace / an effort the provider ignores do not count as a change
    expect(changedAgentDefaults({ ...forms(), defaultReviewer: { provider: 'claude', model: ' opus ', effort: 'ultra' } }, loaded)).toEqual({});
  });

  it('sends only the changed group', () => {
    const f = forms();
    f.defaultReviewer = withProvider(f.defaultReviewer, 'codex');
    expect(changedAgentDefaults(f, loaded)).toEqual({ defaultReviewer: { provider: 'codex', model: 'opus', effort: '' } });
    const g = forms();
    g.defaultImplementer = { ...g.defaultImplementer, model: 'sonnet' };
    expect(changedAgentDefaults(g, loaded)).toEqual({ defaultImplementer: { provider: 'claude', model: 'sonnet', effort: '' } });
  });

  it('before settings load, compares with the fallbacks', () => {
    expect(agentFormDirty(toAgentForm(undefined, 'codex'), undefined, 'codex')).toBe(false);
    expect(changedAgentDefaults({ defaultImplementer: toAgentForm(undefined, 'claude'), defaultReviewer: toAgentForm(undefined, 'codex') }, undefined)).toEqual({});
  });

  it('says when the reviewer follows AIDEV_REVIEWER', () => {
    expect(reviewerSourceNote(false, false, 'claude')).toMatch(/Not saved: .*AIDEV_REVIEWER \(currently Claude\)/);
    expect(reviewerSourceNote(true, false, 'codex')).toMatch(/^Saved:/);
    expect(reviewerSourceNote(false, true, 'codex')).toMatch(/instead of AIDEV_REVIEWER/);
    expect(reviewerSourceNote(undefined, false, 'fake')).toMatch(/Fake mode/);
  });
});
