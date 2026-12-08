import { describe, expect, it } from 'vitest';
import {
  RESUME_STATES,
  TASK_STATES,
  canResume,
  canTransition,
  dedupeFindings,
  resumeBlocker,
  resumedRunMaxIterations,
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

  it('canTransition table (B-052): terminal states are final, nothing returns to CREATED, CREATED only enters a first step', () => {
    const terminal = ['FAILED', 'STOPPED', 'PR_CREATED'];
    const active = TASK_STATES.filter((s) => s !== 'CREATED' && !terminal.includes(s));
    for (const from of terminal) for (const to of TASK_STATES) expect(canTransition(from as never, to), `${from} → ${to}`).toBe(false);
    for (const from of TASK_STATES) expect(canTransition(from, 'CREATED'), `${from} → CREATED`).toBe(false);
    for (const to of TASK_STATES) {
      expect(canTransition('CREATED', to), `CREATED → ${to}`).toBe(['PLANNING', 'IMPLEMENTING', 'STOPPED', 'FAILED'].includes(to));
    }
    for (const from of active) {
      for (const to of TASK_STATES) {
        expect(canTransition(from, to), `${from} → ${to}`).toBe(to !== 'CREATED');
      }
    }
  });

  it('resumeBlocker: no_plan into IMPLEMENTING when the task ended before a plan existed (B-080)', () => {
    const base = { state: 'FAILED' as const, worktreePath: '/w', gateBaseline: '{}' };
    expect(resumeBlocker({ ...base, plan: null, lastActiveState: 'PLANNING' }, [], 'IMPLEMENTING')).toBe('no_plan');
    expect(resumeBlocker({ ...base, plan: '  ', lastActiveState: 'CREATED' }, [], 'IMPLEMENTING')).toBe('no_plan');
    expect(resumeBlocker({ ...base, plan: 'do it', lastActiveState: 'IMPLEMENTING' }, [], 'IMPLEMENTING')).toBeNull();
    // a flow without a plan step fails later and keeps working; an unknown plan field is not judged
    expect(resumeBlocker({ ...base, plan: null, lastActiveState: 'IMPLEMENTING' }, [], 'IMPLEMENTING')).toBeNull();
    expect(resumeBlocker({ ...base, lastActiveState: 'PLANNING' }, [], 'IMPLEMENTING')).toBeNull();
    // a flow with no plan step whose setup failed in PLANNING (flow picked late) may still resume into IMPLEMENTING
    const noPlanFlow = { gateSteps: [], review: false, plan: false, steps: [] };
    expect(resumeBlocker({ ...base, plan: null, lastActiveState: 'PLANNING' }, [], 'IMPLEMENTING', () => noPlanFlow)).toBeNull();
    expect(resumeBlocker({ ...base, plan: null, lastActiveState: 'PLANNING' }, [], 'IMPLEMENTING', () => ({ ...noPlanFlow, plan: true }))).toBe('no_plan');
    expect(resumeBlocker({ ...base, plan: null, lastActiveState: 'PLANNING' }, [], 'IMPLEMENTING', () => undefined)).toBe('no_plan');
  });

  it('resumeBlocker: a flow given as a function is asked only when it decides (REVIEWING, or a failed integrity run)', () => {
    const task = { state: 'FAILED' as const, worktreePath: '/w', gateBaseline: '{}' };
    let calls = 0;
    const flow = () => {
      calls++;
      return undefined;
    };
    const passed = [{ stage: 'g1' as const, results: [{ gate: 'integrity', status: 'pass' as const }] }];
    const failedRun = [{ stage: 'g1' as const, results: [{ gate: 'integrity', status: 'fail' as const }] }];
    expect(resumeBlocker({ ...task, state: 'CREATED' as never }, [], 'REVIEWING', flow)).toBe('not_resumable_state');
    expect(resumeBlocker({ ...task, worktreePath: null }, [], 'REVIEWING', flow)).toBe('no_worktree');
    expect(resumeBlocker({ ...task, gateBaseline: null }, [], 'REVIEWING', flow)).toBe('no_baseline');
    expect(resumeBlocker(task, passed, 'IMPLEMENTING', flow)).toBeNull();
    expect(calls).toBe(0);
    // B-116 (D-187): a failed integrity run no longer blocks IMPLEMENTING (the flow is still asked: its shape decides).
    expect(resumeBlocker(task, failedRun, 'IMPLEMENTING', flow)).toBeNull();
    expect(calls).toBe(1);
    resumeBlocker(task, passed, 'REVIEWING', flow);
    expect(calls).toBe(2);
  });

  it('canResume: FAILED|STOPPED → IMPLEMENTING|REVIEWING only', () => {
    const allowed = new Set(['FAILED>IMPLEMENTING', 'FAILED>REVIEWING', 'STOPPED>IMPLEMENTING', 'STOPPED>REVIEWING']);
    for (const from of TASK_STATES) {
      for (const to of TASK_STATES) expect(canResume(from, to), `${from} → ${to}`).toBe(allowed.has(`${from}>${to}`));
    }
    expect([...RESUME_STATES]).toEqual(['IMPLEMENTING', 'REVIEWING']);
  });

  it('B-082: resumedRunMaxIterations never leaves the cap of a resumed run below the round it reaches', () => {
    expect(resumedRunMaxIterations(2, { to: 'IMPLEMENTING', iteration: 2 })).toBe(3);
    expect(resumedRunMaxIterations(2, { to: 'IMPLEMENTING', iteration: 3 })).toBe(4); // resumed again after the granted round
    expect(resumedRunMaxIterations(5, { to: 'IMPLEMENTING', iteration: 2 })).toBe(5); // cap not used up: unchanged
    expect(resumedRunMaxIterations(2, { to: 'REVIEWING', iteration: 2 })).toBe(2);
    expect(resumedRunMaxIterations(2, { to: 'REVIEWING', iteration: 3 })).toBe(3); // review of round 3 again after a granted round
    expect(resumedRunMaxIterations(2, undefined)).toBe(2);
    expect(resumedRunMaxIterations(2, null)).toBe(2);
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

  it('resumeBlocker (B-019, D-103): no baseline; REVIEWING needs a passed integrity and passed G1/G2 of the current iteration', () => {
    const task = { state: 'FAILED' as const, worktreePath: '/wt', gateBaseline: '{}', iteration: 2 };
    const g1 = (integrity: 'pass' | 'fail' | 'env_error', iteration = 2, other: 'pass' | 'fail' = 'pass') => ({
      stage: 'g1' as const,
      iteration,
      results: [{ gate: 'integrity', status: integrity }, { gate: 'lint', status: other }],
    });
    const g2 = (status: 'pass' | 'fail' | 'env_error', iteration = 2) => ({ stage: 'g2' as const, iteration, results: [{ gate: 'test', status }] });
    const ok = [g1('pass'), g2('pass')];
    expect(resumeBlocker(task, ok, 'REVIEWING')).toBeNull();
    expect(resumeBlocker(task, ok, 'IMPLEMENTING')).toBeNull();
    // A NULL baseline blocks every resume (task from before migration 4, or crashed before storing it).
    expect(resumeBlocker({ ...task, gateBaseline: null }, ok, 'IMPLEMENTING')).toBe('no_baseline');
    expect(resumeBlocker({ ...task, gateBaseline: null }, ok)).toBe('no_baseline');
    // env_error (or no G1 at all) = integrity not verified: IMPLEMENTING only.
    expect(resumeBlocker(task, [g1('env_error'), g2('pass')], 'REVIEWING')).toBe('integrity_unverified');
    expect(resumeBlocker(task, [g1('env_error')], 'IMPLEMENTING')).toBeNull();
    expect(resumeBlocker(task, [], 'REVIEWING')).toBe('integrity_unverified');
    expect(resumeBlocker(task, [g1('fail'), g2('pass')], 'REVIEWING')).toBe('integrity_failed');
    // B-116 (D-187): IMPLEMENTING may follow a failed integrity check: G1 checks it again before any review.
    expect(resumeBlocker(task, [g1('fail')], 'IMPLEMENTING')).toBeNull();
    expect(resumeBlocker(task, [g1('fail')])).toBe('integrity_failed');
    // A flow other than `standard`: only when a gate step after its last writing step runs `integrity` again.
    const shape = (integrity: boolean) => ({ gateSteps: [{ id: 'checks', stage: 'g1' as const, integrity }], review: true, plan: true, steps: [] });
    expect(resumeBlocker(task, [g1('fail')], 'IMPLEMENTING', shape(true))).toBeNull();
    expect(resumeBlocker(task, [g1('fail')], 'IMPLEMENTING', shape(false))).toBe('integrity_failed');
    expect(resumeBlocker(task, [g1('fail')], 'REVIEWING', shape(true))).toBe('integrity_failed');
    // Reviewing skips G1/G2, so they must have passed entirely, in the current iteration.
    expect(resumeBlocker(task, [g1('pass', 2, 'fail')], 'REVIEWING')).toBe('gates_not_passed');
    expect(resumeBlocker(task, [g1('pass')], 'REVIEWING')).toBe('gates_not_passed');
    expect(resumeBlocker(task, [g1('pass'), g2('fail')], 'REVIEWING')).toBe('gates_not_passed');
    expect(resumeBlocker(task, [g1('pass'), g2('env_error'), g2('pass')], 'REVIEWING')).toBeNull();
    expect(resumeBlocker(task, [g2('pass', 1), g1('pass')], 'REVIEWING')).toBe('gates_not_passed');
    expect(resumeBlocker(task, [g1('pass', 1), g2('pass', 1)], 'REVIEWING')).toBe('gates_not_passed');
    expect(resumeBlocker({ ...task, state: 'PR_CREATED' }, ok, 'REVIEWING')).toBe('not_resumable_state');
    // Ended while checking open review findings → the verifier must not be skipped.
    expect(resumeBlocker({ ...task, lastActiveState: 'VERIFYING_FINDINGS' }, ok, 'REVIEWING')).toBe('verifying_findings');
    expect(resumeBlocker({ ...task, lastActiveState: 'VERIFYING_FINDINGS' }, ok, 'IMPLEMENTING')).toBeNull();
    expect(resumeBlocker({ ...task, lastActiveState: 'REVIEWING' }, ok, 'REVIEWING')).toBeNull();
  });
});

describe('phase marker', () => {
  it('round-trips', () => {
    expect(parsePhaseMarker(`${phaseMarker('implement', 3)}\nrest`)).toEqual({ phase: 'implement', iteration: 3 });
    expect(parsePhaseMarker('no marker')).toBeUndefined();
  });
});

describe('dedupeFindings (B-068)', () => {
  const f = (source: string, line: number, message: string, severity: 'critical' | 'major' | 'minor' = 'major', file = 'src/a.ts') => ({ file, line, severity, message, source });
  const never = async () => {
    throw new Error('not asked');
  };

  it('same file, lines within 3, same D-09 message → one finding with both sources and the highest severity', async () => {
    const r = await dedupeFindings([f('codex', 10, 'Null check missing (2 places)'), f('rev-b', 12, 'null check  missing (3 places)', 'critical', './src/a.ts')], never);
    expect(r.findings).toEqual([{ ...f('codex', 10, 'Null check missing (2 places)', 'critical'), sources: ['codex', 'rev-b'] }]);
    expect(r.pairs).toEqual([]);
  });

  it('lines more than N apart, or another file → kept apart; N is configurable', async () => {
    const two = [f('codex', 10, 'x'), f('rev-b', 14, 'x')];
    expect((await dedupeFindings(two, never)).findings).toHaveLength(2);
    expect((await dedupeFindings(two, never, 4)).findings).toHaveLength(1);
    expect((await dedupeFindings([f('codex', 1, 'x'), f('rev-b', 1, 'x', 'major', 'src/b.ts')], never)).findings).toHaveLength(2);
  });

  it('near pairs of different reviewers are asked; yes merges, no keeps both; one reviewer\'s own findings are never asked', async () => {
    const asked: string[] = [];
    const ask = (same: boolean) => async (a: { message: string }, b: { message: string }) => {
      asked.push(`${a.message}|${b.message}`);
      return { same, confidence: 0.9, source: 'jev' as const };
    };
    const input = [f('codex', 5, 'user can be null', 'minor'), f('codex', 6, 'loop is off by one'), f('rev-b', 5, 'possible null dereference', 'critical')];
    const yes = await dedupeFindings(input, ask(true));
    expect(yes.findings).toEqual([{ ...f('codex', 5, 'user can be null', 'critical'), sources: ['codex', 'rev-b'] }, { ...f('codex', 6, 'loop is off by one'), sources: ['codex'] }]);
    expect(asked).toEqual(['user can be null|possible null dereference']);
    expect(yes.pairs).toHaveLength(1);
    expect(yes.decisions).toEqual([{ same: true, confidence: 0.9, source: 'jev' }]);
    asked.length = 0;
    const no = await dedupeFindings(input, ask(false));
    expect(no.findings).toHaveLength(3);
    expect(asked).toEqual(['user can be null|possible null dereference', 'loop is off by one|possible null dereference']);
  });

  it('a Decider error keeps both and is noted in the decision; findings without a file are never asked', async () => {
    const r = await dedupeFindings([f('codex', 1, 'a'), f('rev-b', 1, 'b')], async () => {
      throw new Error('jev down');
    });
    expect(r.findings).toHaveLength(2);
    expect(r.decisions).toEqual([{ same: false, source: 'fallback', error: 'jev down' }]);
    expect((await dedupeFindings([f('codex', 0, 'a', 'major', ''), f('rev-b', 0, 'b', 'major', '')], never)).pairs).toEqual([]);
  });
});
