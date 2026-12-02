import { describe, expect, it } from 'vitest';
import { relativeText } from './timeline';

const WT = '/home/me/.aidev/worktrees/task-7';

describe('relativeText', () => {
  it('returns the text unchanged without a worktree', () => {
    expect(relativeText(`${WT}/src/a.ts`)).toBe(`${WT}/src/a.ts`);
  });

  it('strips the worktree prefix from every occurrence', () => {
    expect(relativeText(`cp ${WT}/a.ts ${WT}/b.ts`, WT)).toBe('cp a.ts b.ts');
  });

  it('turns the bare worktree path into a dot', () => {
    expect(relativeText(`Worktree ready: ${WT}`, WT)).toBe('Worktree ready: .');
    expect(relativeText(`${WT}.`, WT)).toBe('..');
  });

  it('does not touch a sibling path that only shares the prefix', () => {
    expect(relativeText(`${WT}2/x`, WT)).toBe(`${WT}2/x`);
  });

  it('tolerates a trailing slash on the worktree', () => {
    expect(relativeText(`${WT}/a`, `${WT}/`)).toBe('a');
  });
});
