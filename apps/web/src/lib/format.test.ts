import { describe, expect, it } from 'vitest';
import { taskToFormValues, fromParam } from './cloneTask';
import { cloneRoute, errorHint, extractModelName, auditTypeOptions, isTemporaryProviderError, turnLabel, waitText } from './format';

const REAL = 'model: codex: Project `proj_TEST` does not have access to model `gpt-5.4`';

describe('errorHint', () => {
  it('model: prefix gives a model hint with the model name and both actions', () => {
    const h = errorHint(REAL, { taskId: 't1' });
    expect(h).toMatchObject({ kind: 'model', model: 'gpt-5.4', link: '/settings' });
    expect(h!.text).toContain('gpt-5.4');
    expect(h!.actions).toEqual([
      { kind: 'settings', label: 'Open Settings', to: '/settings' },
      { kind: 'clone', label: 'New session with same settings', to: '/new?from=t1' },
    ]);
  });
  it('end_reason model_unavailable is enough, even without the prefix or a model name', () => {
    expect(errorHint('something odd', { endReason: 'model_unavailable', taskId: 't2' })).toMatchObject({ kind: 'model' });
    expect(errorHint('', { endReason: 'model_unavailable' })?.model).toBeUndefined();
    expect(errorHint('something odd', { endReason: 'agent_error' })).toBeUndefined();
  });
  it('no clone action without a task id (timeline lines)', () => {
    expect(errorHint(REAL)!.actions.map((a) => a.kind)).toEqual(['settings']);
  });
  it('quota and auth hints keep working', () => {
    expect(errorHint('quota: usage limit reached', { taskId: 't3' })).toMatchObject({ kind: 'quota', actions: [{ kind: 'clone', to: '/new?from=t3' }] });
    expect(errorHint('quota: usage limit reached')!.actions).toEqual([]);
    expect(errorHint('auth: not logged in', { taskId: 't3' })).toMatchObject({ kind: 'auth', link: '/settings' });
    expect(errorHint('auth: x')!.actions.map((a) => a.kind)).toEqual(['settings']);
  });
  it('unrelated or empty messages give nothing', () => {
    expect(errorHint('something else')).toBeUndefined();
    expect(errorHint(null)).toBeUndefined();
    expect(errorHint(undefined, { taskId: 'x' })).toBeUndefined();
  });
  it('extractModelName handles both quote orders', () => {
    expect(extractModelName('does not have access to model `gpt-5.4`')).toBe('gpt-5.4');
    expect(extractModelName('the `foo-1` model does not exist')).toBe('foo-1');
    expect(extractModelName('no name here')).toBeUndefined();
  });
  it('cloneRoute encodes the id', () => {
    expect(cloneRoute('a b')).toBe('/new?from=a%20b');
  });
});

describe('cloneTask', () => {
  it('copies what the user chose, not resolved values', () => {
    expect(taskToFormValues({ projectId: 'p', skill: null, description: 'd', approvePlan: true, approvePR: false, maxIterations: null })).toEqual({
      projectId: 'p', skill: 'auto', description: 'd', approvePlan: true, approvePR: false, maxIterations: '',
    });
    expect(taskToFormValues({ projectId: 'p', skill: 'bugfix', description: 'd', approvePlan: false, approvePR: true, maxIterations: 3 })).toMatchObject({ skill: 'bugfix', approvePR: true, maxIterations: '3' });
  });
  it('reads the from param', () => {
    expect(fromParam(new URLSearchParams('from=abc'))).toBe('abc');
    expect(fromParam(new URLSearchParams('from=%20'))).toBeUndefined();
    expect(fromParam(new URLSearchParams(''))).toBeUndefined();
  });
});

describe('auditTypeOptions (B-107)', () => {
  it('by name; the selected type stays listed when the other filters leave none of it', () => {
    const types = [{ type: 'task_state', count: 12 }, { type: 'approvals_changed', count: 5 }];
    expect(auditTypeOptions(types, '').map((t) => t.type)).toEqual(['approvals_changed', 'task_state']);
    expect(auditTypeOptions(types, 'approvals_changed')).toHaveLength(2);
    expect(auditTypeOptions(types, 'plan_approved')).toEqual([
      { type: 'approvals_changed', count: 5 },
      { type: 'plan_approved', count: 0 },
      { type: 'task_state', count: 12 },
    ]);
  });
});

describe('temporary provider errors (B-112)', () => {
  const OVERLOADED = 'claude: API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment. If it persists, check https://status.claude.com.';
  it('recognises overload, 5xx and dropped connections, not errors about the request itself', () => {
    for (const m of [OVERLOADED, 'API Error: 503 Service Unavailable', 'TypeError: fetch failed', 'read ECONNRESET']) expect([m, isTemporaryProviderError(m)]).toEqual([m, true]);
    for (const m of ['claude: API Error: 429 rate_limit_error', 'claude: API Error: 400 prompt is too long', 'usage limit reached', 'agent finished without a done event', '']) expect([m, isTemporaryProviderError(m)]).toEqual([m, false]);
  });
  it('the error card says it was retried and offers the same session again; a line inside a turn only explains', () => {
    const card = errorHint(OVERLOADED, { endReason: 'agent_error', taskId: 't1' });
    expect(card).toMatchObject({ kind: 'temporary', actions: [{ kind: 'clone', to: cloneRoute('t1') }] });
    expect(card!.text).toMatch(/tried the turn again and it kept failing: start the session again in a few minutes\.$/);
    expect(errorHint(OVERLOADED)).toEqual({ kind: 'temporary', text: 'The provider was overloaded or could not be reached. This is usually temporary.', actions: [] });
    // the classified errors keep their own hint
    expect(errorHint('quota: usage limit reached (503)')!.kind).toBe('quota');
  });
  it('turnLabel (B-113): a step named after its turn type keeps the plain word; any other step is named', () => {
    expect(turnLabel('implement')).toEqual({ text: 'implementing' });
    expect(turnLabel('implement', 'implement')).toEqual({ text: 'implementing' });
    expect(turnLabel('plan', 'plan')).toEqual({ text: 'planning' });
    expect(turnLabel('implement', 'test')).toEqual({ text: 'step test', title: 'Flow step "test": a writing turn' });
    expect(turnLabel('review', 'security-review')).toEqual({ text: 'step security-review', title: 'Flow step "security-review": a review turn' });
    expect(turnLabel('ask')).toEqual({ text: 'ask' });
  });
  it('waitText', () => {
    expect([30_000, 90_000, 180_000, 120_000, 1].map(waitText)).toEqual(['30 s', '90 s', '3 min', '2 min', '0 s']);
  });
});
