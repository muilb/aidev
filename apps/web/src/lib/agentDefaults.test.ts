import { describe, expect, it } from 'vitest';
import { describeAgent, reviewerProviderNote, toAgentForm, toAgentPayload, withProvider } from './agentDefaults';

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
