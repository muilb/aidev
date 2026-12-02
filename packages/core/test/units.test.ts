import { describe, expect, it } from 'vitest';
import {
  RESUME_STATES,
  TASK_STATES,
  canResume,
  canTransition,
  resumeBlocker,
  findingSetKey,
  normalizeMessage,
  parsePhaseMarker,
  parseReview,
  phaseMarker,
  reviewJson,
} from '../src/index.js';

describe('review parsing', () => {
  it('accepts plain, fenced and prose-wrapped JSON', () => {
    const json = reviewJson('fail', [{ file: 'a.ts', line: 3, severity: 'major', message: 'bad' }]);
    for (const text of [json, '```json\n' + json + '\n```', `Here you go:\n${json}\nThanks`]) {
      const r = parseReview(text);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.review.findings[0]).toMatchObject({ id: 'F1', file: 'a.ts', line: 3, severity: 'major', source: 'review' });
    }
  });

  it('fills defaults for missing file/line/id', () => {
    const r = parseReview('{"verdict":"pass","findings":[{"severity":"minor","message":"nit"}]}');
    expect(r).toEqual({ ok: true, review: { verdict: 'pass', findings: [{ id: 'F1', file: '', line: 0, severity: 'minor', message: 'nit', source: 'review' }] } });
  });

  it('coerces null / negative / non-integer file and line', () => {
    const r = parseReview(
      '{"verdict":"fail","findings":[{"file":null,"line":null,"severity":"major","message":"a"},{"line":-3,"severity":"minor","message":"b"},{"file":5,"line":1.5,"severity":"minor","message":"c"}]}',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.review.findings.map((f) => [f.file, f.line])).toEqual([['', 0], ['', 0], ['', 0]]);
  });

  it('tries every fenced block and the outer {…} span until one validates', () => {
    const good = reviewJson('pass');
    const text = '```\nnot json\n```\nexample: ```json\n{"verdict":"maybe"}\n```\nfinal:\n```json\n' + good + '\n```';
    expect(parseReview(text)).toMatchObject({ ok: true, review: { verdict: 'pass' } });
    expect(parseReview('prefix {"note": "x"} then ' + good.slice(0, -1) + '}')).toMatchObject({ ok: false });
    expect(parseReview('Result: ' + good + ' done')).toMatchObject({ ok: true });
  });

  it('rejects non-JSON and schema mismatches', () => {
    expect(parseReview('looks good to me').ok).toBe(false);
    expect(parseReview('{"verdict":"maybe","findings":[]}').ok).toBe(false);
    expect(parseReview('{"verdict":"fail","findings":[{"severity":"blocker","message":"x"}]}').ok).toBe(false);
  });
});

describe('finding normalisation (D-09)', () => {
  it('ignores case, digits, whitespace and order', () => {
    expect(normalizeMessage('  Expected 3   got 4\nIN Test ')).toBe('expected got in test');
    const a = [
      { file: 'src/a.ts', message: 'Expected 3 got 4' },
      { file: 'src/b.ts', message: 'Missing   return' },
    ];
    const b = [
      { file: './src/b.ts', message: 'missing return' },
      { file: 'src/a.ts', message: 'expected 10 got 11' },
    ];
    expect(findingSetKey(a)).toBe(findingSetKey(b));
    expect(findingSetKey(a)).not.toBe(findingSetKey([a[0]!]));
    // keepDigits (D-37): numbers matter for synthesised gate-summary findings.
    expect(findingSetKey([{ file: '', message: 'test failed: 5 tests failed', keepDigits: true }])).not.toBe(
      findingSetKey([{ file: '', message: 'test failed: 4 tests failed', keepDigits: true }]),
    );
  });
});

describe('state machine', () => {
  it('allows the SPEC §4 edges and forbids others', () => {
    expect(canTransition('CREATED', 'PLANNING')).toBe(true);
    expect(canTransition('G2', 'REVIEWING')).toBe(true);
    expect(canTransition('G3', 'IMPLEMENTING')).toBe(true);
    expect(canTransition('IMPLEMENTING', 'STOPPED')).toBe(true);
    expect(canTransition('CREATED', 'REVIEWING')).toBe(false);
    expect(canTransition('PR_CREATED', 'FAILED')).toBe(false);
  });

  it('canTransition still forbids leaving a terminal state (resume uses canResume, B-018)', () => {
    for (const from of ['FAILED', 'STOPPED', 'PR_CREATED'] as const) {
      for (const to of TASK_STATES) expect(canTransition(from, to)).toBe(false);
    }
  });

  it('canResume: FAILED|STOPPED → IMPLEMENTING|REVIEWING only', () => {
    const allowed = new Set(['FAILED>IMPLEMENTING', 'FAILED>REVIEWING', 'STOPPED>IMPLEMENTING', 'STOPPED>REVIEWING']);
    for (const from of TASK_STATES) {
      for (const to of TASK_STATES) expect(canResume(from, to), `${from} → ${to}`).toBe(allowed.has(`${from}>${to}`));
    }
    expect([...RESUME_STATES]).toEqual(['IMPLEMENTING', 'REVIEWING']);
  });

  it('resumeBlocker: state, worktree, and integrity of the last G1 run', () => {
    const task = { state: 'FAILED' as const, worktreePath: '/wt' };
    const g1 = (integrity: 'pass' | 'fail' | 'env_error') => ({ stage: 'g1' as const, results: [{ gate: 'integrity', status: integrity }, { gate: 'lint', status: 'fail' as const }] });
    expect(resumeBlocker(task, [])).toBeNull();
    expect(resumeBlocker({ ...task, state: 'STOPPED' }, [g1('pass')])).toBeNull();
    for (const state of ['CREATED', 'IMPLEMENTING', 'REVIEWING', 'PR_CREATED'] as const) {
      expect(resumeBlocker({ ...task, state }, [])).toBe('not_resumable_state');
    }
    expect(resumeBlocker({ ...task, worktreePath: null }, [])).toBe('no_worktree');
    expect(resumeBlocker(task, [g1('fail')])).toBe('integrity_failed');
    // Only the most recent G1 run counts; later non-G1 stages do not hide it.
    expect(resumeBlocker(task, [g1('fail'), g1('pass')])).toBeNull();
    expect(resumeBlocker(task, [g1('pass'), g1('fail'), { stage: 'g2', results: [{ gate: 'test', status: 'pass' }] }])).toBe('integrity_failed');
    expect(resumeBlocker(task, [g1('env_error')])).toBeNull();
  });
});

describe('phase marker', () => {
  it('round-trips', () => {
    expect(parsePhaseMarker(`${phaseMarker('implement', 3)}\nrest`)).toEqual({ phase: 'implement', iteration: 3 });
    expect(parsePhaseMarker('no marker')).toBeUndefined();
  });
});
