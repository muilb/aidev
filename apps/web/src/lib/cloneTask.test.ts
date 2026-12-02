import { describe, expect, it } from 'vitest';
import { fromParam, taskToFormValues } from './cloneTask';

const base = {
  projectId: 'p1',
  skill: null,
  description: 'do it',
  approvePlan: true,
  approvePR: false,
  maxIterations: null,
  implementerProvider: null,
  implementerModel: null,
  implementerEffort: null,
  reviewerProvider: null,
  reviewerModel: null,
  reviewerEffort: null,
};

describe('taskToFormValues', () => {
  it('copies the form fields', () => {
    const v = taskToFormValues({ ...base, skill: 'fix', maxIterations: 3 });
    expect(v).toMatchObject({ projectId: 'p1', skill: 'fix', description: 'do it', approvePlan: true, approvePR: false, maxIterations: '3' });
    expect(taskToFormValues(base).skill).toBe('auto');
  });

  it('copies the raw agent choice, not the resolved one (B-012)', () => {
    const v = taskToFormValues({ ...base, implementerEffort: 'high', reviewerProvider: 'codex', reviewerModel: 'gpt-5.4', reviewerEffort: 'low' });
    expect(v.agents).toEqual({
      implementer: { provider: '', model: '', effort: 'high' },
      reviewer: { provider: 'codex', model: 'gpt-5.4', effort: 'low' },
    });
    expect(taskToFormValues(base).agents).toBeUndefined();
  });
});

describe('fromParam', () => {
  it('ignores blank', () => {
    expect(fromParam(new URLSearchParams('from= '))).toBeUndefined();
    expect(fromParam(new URLSearchParams('from=abc'))).toBe('abc');
  });
});
