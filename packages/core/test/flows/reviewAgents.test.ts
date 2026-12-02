import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FakeProvider,
  HandoffDetector,
  flowAgentIssues,
  lastRoundFindings,
  loadFlow,
  parseFlow,
  reviewJson,
  type AgentProvider,
  type FakeTurn,
  type FlowDefinition,
  type ResolvedAgent,
} from '../../src/index.js';
import { createHarness, type Harness } from '../helpers.js';

/** B-067: a review step with several reviewers (`agents`) and a merge rule. */

let h: Harness | undefined;
let savedHome: string | undefined;
beforeEach(() => {
  savedHome = process.env.AIDEV_HOME;
});
afterEach(() => {
  h?.close();
  h = undefined;
  if (savedHome === undefined) delete process.env.AIDEV_HOME;
  else process.env.AIDEV_HOME = savedHome;
});

const AGENTS_YAML = 'agents:\n  rev-a: { provider: claude, access: read }\n  rev-b: { provider: codex, access: read }\n  rev-c: { provider: copilot, access: read }\n';
const WRITE: FakeTurn = { files: { 'src/hello.txt': 'hello\n' }, finalText: 'done' };
const PASS: FakeTurn = { finalText: reviewJson('pass') };
const CRITICAL: FakeTurn = { finalText: reviewJson('fail', [{ file: 'src/hello.txt', line: 1, severity: 'critical', message: 'Deletes the database' }]) };

/** `quick` whose review step has `agents` (+ `merge`). */
async function quickReview(agents: string[], merge?: string): Promise<FlowDefinition> {
  const q = await loadFlow('quick');
  const steps = q.steps.map((s) => (s.kind === 'review' ? { ...s, agents, ...(merge ? { merge } : {}) } : s));
  return { name: q.name, description: q.description, steps } as FlowDefinition;
}

/** Harness whose reviewers are one FakeProvider per provider id (claude → rev-a, codex → rev-b, copilot → rev-c). */
function harness(
  turns: Record<'claude' | 'codex' | 'copilot', FakeTurn | FakeTurn[]>,
  extra: Pick<Parameters<typeof createHarness>[0] & object, 'decider' | 'gates'> = {},
): Harness & { reviewers: Record<string, FakeProvider> } {
  const reviewers: Record<string, FakeProvider> = {
    claude: new FakeProvider({ id: 'claude', phases: { review: turns.claude } }),
    codex: new FakeProvider({ id: 'codex', phases: { review: turns.codex } }),
    copilot: new FakeProvider({ id: 'copilot', phases: { review: turns.copilot } }),
  };
  const x = createHarness({
    ...extra,
    provider: { phases: { implement: WRITE } },
    resolveProvider: (role, id): AgentProvider => (role === 'reviewer' && id ? reviewers[id]! : x.implementer),
  });
  h = x;
  process.env.AIDEV_HOME = x.home;
  writeFileSync(join(x.home, 'agents.yaml'), AGENTS_YAML);
  return Object.assign(x, { reviewers });
}

const events = (x: Harness, taskId: string, type: string) => x.audit.list({ taskId }).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>);

describe('review step with several agents: schema (B-067)', () => {
  const flowWith = async (review: Record<string, unknown>) => {
    const q = await loadFlow('quick');
    return { name: 'q', description: 'q', steps: q.steps.map((s) => (s.kind === 'review' ? { id: s.id, kind: 'review', on_fail: 'implement', ...review } : s)) };
  };
  const paths = async (review: Record<string, unknown>) => parseFlow(await flowWith(review), 'q.yaml').issues.map((i) => i.path);

  it('accepts agents with or without merge; rejects both agent and agents, duplicates, merge alone, bad values', async () => {
    expect(await paths({ agents: ['a', 'b'] })).toEqual([]);
    expect(await paths({ agents: ['a', 'b', 'c'], merge: 'majority' })).toEqual([]);
    expect(await paths({ agents: ['a'], merge: 'any-critical-blocks' })).toEqual([]);
    expect(await paths({ agent: 'a', agents: ['b', 'c'] })).toEqual(['steps.2.agents']);
    expect(await paths({ agents: ['a', 'b', 'a'] })).toEqual(['steps.2.agents.2']);
    expect(await paths({ agent: 'a', merge: 'majority' })).toEqual(['steps.2.merge']);
    expect(await paths({ agents: [] })).toEqual(['steps.2.agents']);
    expect(await paths({ agents: ['ok', 'Not A Slug'] })).toEqual(['steps.2.agents.1']);
    expect(await paths({ agents: ['a', 'b'], merge: 'unanimous' })).toEqual(['steps.2.merge']);
    // agents/merge belong to review steps only.
    const q = await loadFlow('quick');
    const onImplement = { name: 'q', description: 'q', steps: q.steps.map((s) => (s.kind === 'implement' ? { ...s, agents: ['a'] } : s)) };
    expect(parseFlow(onImplement, 'q.yaml').issues.map((i) => i.path)).toEqual(['steps.0.agents']);
  });

  it('flowAgentIssues checks each of agents against the roster', async () => {
    const roster: ResolvedAgent[] = [{ name: 'rev-a', provider: 'claude', access: 'read', source: 'global' }];
    expect(flowAgentIssues(await quickReview(['rev-a', 'ghost']), roster, 'q')).toEqual([{ file: 'q', path: 'steps.2.agents.1', message: expect.stringContaining('unknown agent "ghost"') }]);
  });
});

describe('review step with several agents: running (B-067)', () => {
  it('any-critical-blocks: pass + fail with a critical → merged fail, G3 fails on the critical finding (source = agent)', async () => {
    const x = harness({ claude: PASS, codex: CRITICAL, copilot: PASS });
    const task = await x.run({ flowDef: JSON.stringify(await quickReview(['rev-a', 'rev-b'], 'any-critical-blocks')), maxIterations: 1 });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'max_iterations' });
    const reviews = events(x, task.id, 'review');
    expect(reviews.map((r) => [r.agent, r.providerId]).sort()).toEqual([['rev-a', 'claude'], ['rev-b', 'codex']]);
    const [merged] = events(x, task.id, 'review_merged');
    expect(merged).toMatchObject({
      step: 'review',
      merge: 'any-critical-blocks',
      verdict: 'fail',
      verdicts: [
        { agent: 'rev-a', providerId: 'claude', verdict: 'pass' },
        { agent: 'rev-b', providerId: 'codex', verdict: 'fail' },
      ],
      findings: [{ file: 'src/hello.txt', severity: 'critical', source: 'rev-b', message: 'Deletes the database' }],
    });
    const g3 = events(x, task.id, 'gate_results').find((g) => g.stage === 'g3')!;
    expect((g3.results as { status: string }[])[0]!.status).toBe('fail');
    // Each reviewer ran once, in its own session, read-only.
    expect(x.reviewers.claude!.calls.map((c) => c.phase)).toEqual(['review']);
    expect(x.reviewers.codex!.calls.map((c) => c.phase)).toEqual(['review']);
    expect(x.reviewers.claude!.calls[0]!.sessionId).toBeUndefined();
  });

  it('majority: 3 reviewers, 2 pass → pass; the outvoted findings stay in their own review event only', async () => {
    const x = harness({ claude: PASS, codex: CRITICAL, copilot: PASS });
    const task = await x.run({ flowDef: JSON.stringify(await quickReview(['rev-a', 'rev-b', 'rev-c'], 'majority')) });
    expect(task.state).toBe('PR_CREATED');
    const [merged] = events(x, task.id, 'review_merged');
    expect(merged).toMatchObject({ merge: 'majority', verdict: 'pass', findings: [] });
    expect((merged!.verdicts as { verdict: string }[]).map((v) => v.verdict)).toEqual(['pass', 'fail', 'pass']);
    const byB = events(x, task.id, 'review').find((r) => r.agent === 'rev-b')!;
    expect((byB.review as { findings: { source: string }[] }).findings[0]!.source).toBe('rev-b');
  });

  it('majority: a tie fails; an errored reviewer is not counted', async () => {
    const tie = harness({ claude: PASS, codex: CRITICAL, copilot: PASS });
    const t1 = await tie.run({ flowDef: JSON.stringify(await quickReview(['rev-a', 'rev-b'], 'majority')), maxIterations: 1 });
    expect(t1).toMatchObject({ state: 'FAILED', endReason: 'max_iterations' });
    expect(events(tie, t1.id, 'review_merged')[0]).toMatchObject({ verdict: 'fail' });
    tie.close();
    h = undefined;

    const x = harness({ claude: PASS, codex: { error: 'model: codex: no access to model `x`' }, copilot: PASS });
    const t2 = await x.run({ flowDef: JSON.stringify(await quickReview(['rev-a', 'rev-b'], 'majority')) });
    expect(t2.state).toBe('PR_CREATED');
    const [merged] = events(x, t2.id, 'review_merged');
    expect(merged).toMatchObject({ verdict: 'pass', verdicts: [{ agent: 'rev-a', verdict: 'pass' }, { agent: 'rev-b', verdict: 'error', error: expect.stringContaining('model_unavailable') }] });
    expect(merged!.error).toBeUndefined();
  });

  it('all-pass (default): a reviewer error fails the step — the task ends FAILED with the reviewer’s reason, recorded in review_merged', async () => {
    const x = harness({ claude: PASS, codex: { error: 'model: codex: no access to model `x`' }, copilot: PASS });
    const task = await x.run({ flowDef: JSON.stringify(await quickReview(['rev-a', 'rev-b'])) });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'model_unavailable' });
    const [merged] = events(x, task.id, 'review_merged');
    expect(merged).toMatchObject({ merge: 'all-pass', verdict: 'fail', error: expect.stringContaining('reviewer "rev-b"') });
    expect(events(x, task.id, 'gate_results').some((g) => g.stage === 'g3')).toBe(false);
  });

  it('any-critical-blocks: an errored reviewer is skipped; every reviewer errored fails the step', async () => {
    const x = harness({ claude: PASS, codex: { finalText: 'not json' }, copilot: { error: 'copilot: boom' } });
    const ok = await x.run({ flowDef: JSON.stringify(await quickReview(['rev-a', 'rev-b'], 'any-critical-blocks')) });
    expect(ok.state).toBe('PR_CREATED');
    expect(events(x, ok.id, 'review_merged')[0]).toMatchObject({ verdict: 'pass', verdicts: [{ verdict: 'pass' }, { verdict: 'error', error: expect.stringContaining('review_parse_error') }] });
    // rev-b's parse failure was retried once in its own session, like a single reviewer.
    expect(events(x, ok.id, 'review').filter((r) => r.agent === 'rev-b').map((r) => r.attempt)).toEqual([1, 2]);

    const bad = await x.run({ flowDef: JSON.stringify(await quickReview(['rev-b', 'rev-c'], 'any-critical-blocks')) });
    expect(bad).toMatchObject({ state: 'FAILED', endReason: 'review_parse_error' });
    expect(events(x, bad.id, 'review_merged')[0]).toMatchObject({ error: expect.stringContaining('every reviewer failed') });
  });

  it('a fail verdict without findings gets the D-36 finding per reviewer', async () => {
    const x = harness({ claude: PASS, codex: { finalText: reviewJson('fail') }, copilot: PASS });
    const task = await x.run({ flowDef: JSON.stringify(await quickReview(['rev-a', 'rev-b'])), maxIterations: 1 });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'max_iterations' });
    expect(events(x, task.id, 'review_merged')[0]!.findings).toEqual([expect.objectContaining({ severity: 'major', message: 'reviewer verdict fail without findings', source: 'rev-b' })]);
  });

  it('reviewers run in parallel through their provider slots', async () => {
    let inFlight = 0;
    let peak = 0;
    const slow = (): FakeTurn => ({ finalText: reviewJson('pass') });
    const x = harness({ claude: slow(), codex: slow(), copilot: slow() });
    for (const p of Object.values(x.reviewers)) {
      const run = p.run.bind(p);
      p.run = async function* (input) {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        try {
          yield* run(input);
        } finally {
          inFlight--;
        }
      };
    }
    const task = await x.run({ flowDef: JSON.stringify(await quickReview(['rev-a', 'rev-b', 'rev-c'])) });
    expect(task.state).toBe('PR_CREATED');
    expect(peak).toBe(3);
  });

  it('handoff (B-060): review_merged hands off its merged findings; the reviewers’ own vote reviews do not', () => {
    const rows: { kind: string; taskIds: string[]; payload: unknown; id: number }[] = [];
    const recorded: { type: string }[] = [];
    const detector = new HandoffDetector({
      tasks: { get: (id: string) => ({ id, projectId: 'p', seq: id === 'A' ? 1 : 2 }) } as never,
      audit: { list: () => [] } as never,
      crossEvents: {
        list: () => rows,
        create: (r: { kind: string; taskIds: string[]; payload: unknown }) => {
          const row = { ...r, id: rows.length + 1 };
          rows.push(row);
          return row;
        },
      } as never,
      activeTaskIds: () => ['A', 'B'],
      record: (b) => recorded.push(b),
    });
    const f = (message: string, source: string) => ({ file: 'shared.ts', line: 3, severity: 'critical' as const, message, source });
    detector.observe({ type: 'diff', taskId: 'B', iteration: 1, diff: { files: ['shared.ts'], patch: '', linesChanged: 0 }, truncated: false });
    detector.observe({ type: 'review', taskId: 'A', iteration: 1, attempt: 1, agent: 'rev-b', vote: true, review: { verdict: 'fail', findings: [f('outvoted', 'rev-b')] } });
    expect(rows).toHaveLength(0);
    detector.observe({ type: 'review_merged', taskId: 'A', iteration: 1, step: 'review', merge: 'all-pass', verdicts: [], verdict: 'fail', findings: [f('merged one', 'rev-a')] });
    expect(rows).toHaveLength(1);
    expect((rows[0]!.payload as { findings: { message: string }[] }).findings.map((x) => x.message)).toEqual(['merged one']);
    expect(recorded.map((r) => r.type)).toEqual(['handoff_proposed']);
  });

  it('resume: the open findings of a merged G3 fail come from review_merged (VERIFYING_FINDINGS, D-25)', () => {
    const f = (source: string) => ({ id: `${source}/F1`, file: 'a.ts', line: 1, severity: 'critical' as const, message: 'bad', source });
    const entries = [
      { type: 'review', payload: { iteration: 1, attempt: 1, agent: 'rev-a', review: { verdict: 'fail', findings: [f('rev-a')] } } },
      { type: 'review', payload: { iteration: 1, attempt: 1, agent: 'rev-b', review: { verdict: 'pass', findings: [] } } },
      { type: 'review_merged', payload: { iteration: 1, step: 'review', merge: 'all-pass', verdict: 'fail', findings: [f('rev-a')] } },
      { type: 'gate_results', payload: { iteration: 1, stage: 'g3', results: [{ gate: 'verdict', status: 'fail', summary: '', findings: [f('rev-a')] }] } },
    ];
    expect(lastRoundFindings(entries, 1)).toEqual({ findings: [f('rev-a')], open: [f('rev-a')] });
  });
});

describe('duplicate findings of several reviewers (B-068)', () => {
  const dup = (line: number, message: string, severity: 'critical' | 'major' = 'critical'): FakeTurn => ({
    finalText: reviewJson('fail', [{ file: 'src/hello.txt', line, severity, message }]),
  });
  // G3 allows one critical finding: two copies of the same one would fail it.
  const gates = { verdict: { maxCritical: 1, maxMajor: 0 } };

  it('Codex review + a second reviewer report the same finding → G3 counts it once, with both sources', async () => {
    const x = harness({ claude: dup(3, 'SQL built from user input (2 queries)'), codex: dup(1, 'sql built from user input (5 queries)', 'critical'), copilot: PASS }, { gates });
    const task = await x.run({ flowDef: JSON.stringify(await quickReview(['rev-b', 'rev-a'])) });
    expect(task.state).toBe('PR_CREATED');
    const [merged] = events(x, task.id, 'review_merged');
    expect(merged!.findings).toEqual([expect.objectContaining({ line: 1, severity: 'critical', source: 'rev-b', sources: ['rev-b', 'rev-a'] })]);
    expect(events(x, task.id, 'finding_dedup')).toEqual([]); // exact duplicates need no Decider
    expect(x.decider.sameCalls).toEqual([]);
  });

  it('a near pair is asked: below 0.8 (fallback answer) both are kept and G3 fails; finding_dedup audits the pair', async () => {
    const x = harness(
      { claude: dup(2, 'user input reaches the query unescaped'), codex: dup(1, 'SQL injection in the query builder'), copilot: PASS },
      { gates, decider: { isSame: () => ({ same: false, source: 'fallback' }) } },
    );
    const task = await x.run({ flowDef: JSON.stringify(await quickReview(['rev-b', 'rev-a'])), maxIterations: 1 });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'max_iterations' });
    expect((events(x, task.id, 'review_merged')[0]!.findings as unknown[]).length).toBe(2);
    const [audit] = events(x, task.id, 'finding_dedup');
    expect(audit).toMatchObject({ step: 'review', decisions: [{ same: false, source: 'fallback' }] });
    expect((audit!.pairs as { a: { source: string }; b: { source: string } }[]).map((p) => [p.a.source, p.b.source])).toEqual([['rev-b', 'rev-a']]);
  });

  it('a near pair that Jev calls the same (≥ 0.8) is merged; actor jev', async () => {
    const x = harness(
      { claude: dup(2, 'user input reaches the query unescaped'), codex: dup(1, 'SQL injection in the query builder', 'major'), copilot: PASS },
      { gates, decider: { isSame: () => ({ same: true, confidence: 0.92, source: 'jev' }) } },
    );
    const task = await x.run({ flowDef: JSON.stringify(await quickReview(['rev-b', 'rev-a'])) });
    expect(task.state).toBe('PR_CREATED');
    expect(events(x, task.id, 'review_merged')[0]!.findings).toEqual([expect.objectContaining({ severity: 'critical', sources: ['rev-b', 'rev-a'], message: 'SQL injection in the query builder' })]);
    expect(x.audit.list({ taskId: task.id }).find((e) => e.type === 'finding_dedup')!.actor).toBe('jev');
  });
});
