import { describe, expect, it } from 'vitest';
import { canFork, forkBody, forkedFromLabel, forkErrorMessage } from './fork';

describe('fork helpers', () => {
  it('canFork needs a base commit', () => {
    expect(canFork({ baseRef: null })).toBe(false);
    expect(canFork({ baseRef: 'abc' })).toBe(true);
  });
  it('forkBody omits an unchanged or blank description', () => {
    expect(forkBody('last_commit', '  ', 'x')).toEqual({ at: 'last_commit' });
    expect(forkBody('base', 'x\n', 'x')).toEqual({ at: 'base' });
    expect(forkBody('base', ' new ', 'x')).toEqual({ at: 'base', description: 'new' });
  });
  it('forkedFromLabel', () => {
    expect(forkedFromLabel({ forkedFrom: null, forkedFromSeq: null, forkPoint: null })).toBeUndefined();
    expect(forkedFromLabel({ forkedFrom: 'a', forkedFromSeq: 3, forkPoint: 'abcdef0123' })).toBe('forked from #3 at abcdef0');
  });
  it('forkErrorMessage', () => {
    expect(forkErrorMessage(409, { error: 'e', code: 'no_commit' }, 'f')).toMatch(/from the base/);
    expect(forkErrorMessage(422, { error: 'model "x" is not available' }, 'f')).toBe('model "x" is not available');
    expect(forkErrorMessage(404, undefined, 'f')).toBe('Task not found.');
    expect(forkErrorMessage(500, undefined, 'boom')).toBe('boom');
  });
});
