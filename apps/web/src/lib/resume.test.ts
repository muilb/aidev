import { describe, expect, it } from 'vitest';
import { EMPTY_CHOICE } from './models';
import { applyEvents, emptyTimeline, resumeCount, resumedTitle, reviewerOverrideText } from './timeline';
import { BLOCKER_TEXT, blockerText, buildResumeBody, checkResumeReviewer, MAX_NOTE_CHARS, noteStatus, parseMaxIterations, resumeActions, resumeErrorView } from './resume';
import type { ModelView, WireEvent } from './types';

const CODES = ['not_resumable_state', 'no_worktree', 'no_baseline', 'integrity_failed', 'integrity_unverified', 'gates_not_passed', 'verifying_findings', 'head_changed', 'empty_diff', 'no_plan', 'unsupported', 'not_found', 'invalid_reviewer', 'invalid_note', 'invalid_max_iterations'];

describe('blocker text', () => {
  it('has a readable sentence for every code', () => {
    for (const c of CODES) {
      expect(BLOCKER_TEXT[c], c).toBeTruthy();
      expect(blockerText(c)).not.toContain(c);
    }
    expect(blockerText('brand_new')).toContain('brand_new');
  });
});

describe('resumeActions', () => {
  it('locks a target with its reason', () => {
    const a = resumeActions({ reviewing: 'gates_not_passed', implementing: null });
    expect(a.map((x) => [x.label, x.blocker])).toEqual([['Resume from review', 'gates_not_passed'], ['Resume from implement', null]]);
    expect(a[0]!.reason).toBe(BLOCKER_TEXT.gates_not_passed);
    expect(a[1]!.reason).toBeUndefined();
  });
  it('locks implement with no_plan when the task failed before a plan existed (B-080)', () => {
    const a = resumeActions({ reviewing: 'integrity_unverified', implementing: 'no_plan' });
    expect(a.every((x) => x.blocker && x.reason)).toBe(true);
    expect(a[1]!.reason).toBe(BLOCKER_TEXT.no_plan);
  });
  it('is empty when unknown', () => {
    expect(resumeActions(undefined)).toEqual([]);
  });
  it('B-116: after a failed integrity check the review is locked and points to implement; implement is open', () => {
    const a = resumeActions({ reviewing: 'integrity_failed', implementing: null, implementingStep: 'build' });
    expect(a[0]!.reason).toMatch(/Resume from implement instead/);
    expect(a[1]).toMatchObject({ blocker: null, hint: 'Continues at step "build" of the flow, with the findings of the last round. Steps before it are not run again.' });
    expect(a[1]!.reason).toBeUndefined();
    // `standard` names no step: no hint
    expect(resumeActions({ reviewing: 'integrity_failed', implementing: null })[1]).not.toHaveProperty('hint');
  });
  it('B-116: implement locked by the integrity check says why this flow cannot go on; a locked target never has a hint', () => {
    const a = resumeActions({ reviewing: 'integrity_failed', implementing: 'integrity_failed', implementingStep: 'build' });
    expect(a[1]!.reason).toMatch(/does not run it again after its last writing step/);
    expect(a[1]!.reason).not.toBe(a[0]!.reason);
    expect(a[1]).not.toHaveProperty('hint');
    expect(blockerText('integrity_failed')).toBe(BLOCKER_TEXT.integrity_failed);
  });
});

describe('note and max iterations', () => {
  it('counts the note', () => {
    expect(noteStatus('abc')).toEqual({ count: 3, over: false, text: `3 / ${MAX_NOTE_CHARS}` });
    expect(noteStatus('x'.repeat(MAX_NOTE_CHARS + 1)).over).toBe(true);
  });
  it('parses max iterations', () => {
    expect(parseMaxIterations('', 3)).toEqual({});
    expect(parseMaxIterations(' 5 ', 3)).toEqual({ value: 5 });
    expect(parseMaxIterations('3', 3).error).toBeTruthy();
    expect(parseMaxIterations('x', 3).error).toBeTruthy();
    expect(parseMaxIterations('1.5', 3).error).toBeTruthy();
  });
});

describe('buildResumeBody', () => {
  const base = { from: 'REVIEWING' as const, note: '', maxIterations: '', reviewerOpen: false, reviewer: EMPTY_CHOICE, iteration: 2 };
  it('sends only what was set', () => {
    expect(buildResumeBody(base).body).toEqual({ from: 'REVIEWING' });
    expect(buildResumeBody({ ...base, note: '  fix it  ', maxIterations: '6', reviewerOpen: true, reviewer: { provider: 'codex', model: 'gpt-5.5', effort: '' } }).body).toEqual({
      from: 'REVIEWING',
      note: 'fix it',
      maxIterations: 6,
      reviewer: { provider: 'codex', model: 'gpt-5.5' },
    });
  });
  it('ignores a closed reviewer override', () => {
    expect(buildResumeBody({ ...base, reviewer: { provider: 'codex', model: 'x', effort: '' } }).body).toEqual({ from: 'REVIEWING' });
  });
  it('rejects bad input', () => {
    expect(buildResumeBody({ ...base, note: 'x'.repeat(MAX_NOTE_CHARS + 1) }).error).toBeTruthy();
    expect(buildResumeBody({ ...base, maxIterations: '2' }).error).toBeTruthy();
  });
});

describe('checkResumeReviewer', () => {
  const rows = [
    { provider: 'codex', model: 'gpt-5.4', enabled: true, source: 'custom', status: 'unavailable', checkedAt: null },
    { provider: 'codex', model: 'gpt-5.5', enabled: true, source: 'catalog', status: 'available', checkedAt: null },
  ] as ModelView[];
  const cur = { provider: 'codex', model: 'gpt-5.4' };
  it('blocks the unchanged unavailable model and suggests another', () => {
    const c = checkResumeReviewer(EMPTY_CHOICE, cur, rows);
    expect(c.blocked).toBe(true);
    expect(c.suggestions).toEqual(['gpt-5.5']);
  });
  it('passes after switching model; a provider switch drops the old model', () => {
    expect(checkResumeReviewer({ ...EMPTY_CHOICE, model: 'gpt-5.5' }, cur, rows).blocked).toBe(false);
    expect(checkResumeReviewer({ ...EMPTY_CHOICE, provider: 'claude' }, cur, rows).blocked).toBe(false);
  });
});

describe('resumeErrorView', () => {
  it('explains 409 blockers and offers implement for head_changed / empty_diff', () => {
    for (const code of ['head_changed', 'empty_diff']) {
      const v = resumeErrorView(409, { error: 'x', code }, 'REVIEWING');
      expect(v.text).toBe(BLOCKER_TEXT[code]);
      expect(v.suggestImplement).toBe(true);
    }
    expect(resumeErrorView(409, { error: 'x', code: 'head_changed' }, 'IMPLEMENTING').suggestImplement).toBe(false);
    expect(resumeErrorView(409, { error: 'x', code: 'no_worktree' }, 'REVIEWING').suggestImplement).toBe(false);
  });
  it('maps 400 codes and unknown errors', () => {
    expect(resumeErrorView(400, { error: 'raw', code: 'invalid_note' }, 'REVIEWING').text).toBe(BLOCKER_TEXT.invalid_note);
    expect(resumeErrorView(400, { error: 'raw message' }, 'REVIEWING').text).toBe('raw message');
    expect(resumeErrorView(500, undefined, 'REVIEWING').text).toContain('500');
  });
  it('keeps the 422 model block with suggestions', () => {
    const v = resumeErrorView(422, { error: 'e', role: 'reviewer', provider: 'codex', model: 'gpt-5.4', suggestions: ['gpt-5.5'] }, 'REVIEWING');
    expect(v.modelBlock?.suggestions).toEqual(['gpt-5.5']);
    expect(v.text).toContain('gpt-5.5');
  });
});

describe('timeline: task_resumed', () => {
  const ev = (id: number, type: string, data: unknown): WireEvent => ({ id, ts: `2026-01-01T00:00:0${id}Z`, type, data }) as WireEvent;
  it('keeps the first task_finished as history and adds a resumed marker', () => {
    const m = applyEvents(emptyTimeline, [
      ev(1, 'task_state', { from: 'REVIEWING', to: 'FAILED', iteration: 1 }),
      ev(2, 'task_finished', { state: 'FAILED', reason: 'model_unavailable', iterations: 1 }),
      ev(3, 'task_resumed', { from: 'FAILED', to: 'REVIEWING', by: 'user', iteration: 1, note: 'look at utils', reviewer: { provider: 'codex', model: 'gpt-5.5' } }),
      ev(4, 'task_state', { from: 'FAILED', to: 'REVIEWING', iteration: 1 }),
    ]);
    const items = m.sections.flatMap((s) => s.items);
    const r = items.find((i) => i.kind === 'resumed');
    expect(r).toMatchObject({ kind: 'resumed', to: 'REVIEWING', note: 'look at utils' });
    expect(resumedTitle(r as never)).toBe('Resumed from review by user');
    expect(reviewerOverrideText((r as never as { reviewer: object }).reviewer)).toBe('codex · gpt-5.5');
    expect(items.map((i) => i.kind)).toEqual(['state', 'finished', 'resumed', 'state']);
    expect(m.state).toBe('REVIEWING');
    expect(m.iteration).toBe(1);
    expect(resumeCount(m)).toBe(1);
  });
  it('implement resume title and no reviewer text', () => {
    expect(resumedTitle({ kind: 'resumed', to: 'IMPLEMENTING', by: 'user' } as never)).toBe('Resumed from implement by user');
    expect(reviewerOverrideText(undefined)).toBe('');
  });
});
