import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { FakeProvider, fakeScenario, gateFail, gatePass, reviewJson, type FakeTurn } from '../src/index.js';
import { createHarness, type Harness } from './helpers.js';

/**
 * B-024 / R1: event-sequence snapshots taken BEFORE the TaskRunner split (and kept for B-050/B-051).
 * Each line is one audit entry: `task actor type key-fields #hash`, where the hash covers the whole payload
 * after task ids and temp paths are replaced by placeholders. Audit ids and timestamps are not compared.
 * A refactor of the orchestrator must leave these snapshots untouched.
 */

let h: Harness;
afterEach(() => h?.close());

const PLAN: FakeTurn = { finalText: '1. do it' };
const IMPL: FakeTurn = { files: { 'src/a.ts': 'export const a = 1;\n' }, finalText: 'done', usage: { inputTokens: 10, outputTokens: 5 } };
const PASS: FakeTurn = { finalText: reviewJson('pass') };
const G1_OK = [[gatePass('integrity'), gatePass('lint')]];

/** Like the resume tests: gate sessions export a baseline and G1 reports a passed integrity gate. */
function resumable(opts: Parameters<typeof createHarness>[0] = {}): Harness {
  const harness = createHarness({ ...opts, gates: { ...opts.gates, stages: { g1: G1_OK, ...opts.gates?.stages } } });
  const init = harness.gates.init.bind(harness.gates);
  harness.gates.init = async (input) => ({ ...(await init(input)), exportBaseline: () => '{"v":"start"}' });
  return harness;
}

const KEYS = ['from', 'to', 'reason', 'stage', 'iteration', 'iterations', 'attempt', 'role', 'providerId', 'phase', 'kind', 'approved', 'state', 'call', 'by', 'skill', 'sha'] as const;

/** One line per audit entry of the whole log (all tasks, in order). */
function sequence(h: Harness): string[] {
  const ids = h.tasks
    .list()
    .sort((a, b) => a.seq - b.seq)
    .map((t) => t.id);
  const normalize = (s: string): string => {
    let out = s.split(JSON.stringify(h.home).slice(1, -1)).join('<home>').split(h.home).join('<home>');
    ids.forEach((id, i) => (out = out.split(id).join(`<task${i + 1}>`)));
    return out;
  };
  const entries = h.audit.list();
  // Subscribers see exactly what the audit stores, in the same order.
  expect(h.events.map((e) => [e.auditId, e.type, e.taskId])).toEqual(entries.map((e) => [e.id, e.type, e.taskId]));
  return entries.map((e) => {
    const p = e.payload as Record<string, unknown>;
    const fields: string[] = [];
    for (const k of KEYS) if (p[k] !== undefined && p[k] !== null) fields.push(`${k}=${normalize(String(p[k]))}`);
    if (e.type === 'agent_event') fields.push(`event=${(p.event as { type: string }).type}`);
    if (e.type === 'gate_results') fields.push(`results=${(p.results as { gate: string; status: string }[]).map((r) => `${r.gate}:${r.status}`).join(',')}`);
    if (e.type === 'review') fields.push(p.review ? `verdict=${(p.review as { verdict: string }).verdict}` : 'parseError');
    const hash = createHash('sha256').update(normalize(JSON.stringify(p))).digest('hex').slice(0, 12);
    return `${normalize(e.taskId ?? '-')} ${e.actor} ${e.type}${fields.length ? ` ${fields.join(' ')}` : ''} #${hash}`;
  });
}

describe('Orchestrator — event-sequence snapshots (B-024, R1)', () => {
  it('pass in one round', async () => {
    h = createHarness({ provider: fakeScenario('pass') });
    const task = await h.run();
    expect(task.state).toBe('PR_CREATED');
    expect(sequence(h)).toMatchSnapshot();
    expect(h.audit.verify().ok).toBe(true);
  });

  it('fix-then-pass (review finding → second round → VERIFYING_FINDINGS)', async () => {
    h = createHarness({ provider: fakeScenario('fix-then-pass') });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
    expect(sequence(h)).toMatchSnapshot();
  });

  it('gate failure (G1) then pass, with an env_error retry on G2', async () => {
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } },
      gates: {
        stages: {
          g1: [[gateFail('lint', [{ file: 'src/x.ts', line: 7, message: 'no-unused-vars' }])], [gatePass('lint')]],
          g2: [[{ gate: 'test', status: 'env_error', summary: 'runner crashed', findings: [] }], [gatePass('test')]],
        },
      },
    });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
    expect(sequence(h)).toMatchSnapshot();
  });

  it('plan approval (rejected once, then approved) + PR approval', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } } });
    let rejected = false;
    h.orchestrator.subscribe((e) => {
      if (e.type !== 'awaiting_approval') return;
      // Decide on a later tick, like a user would (the approval is not pending yet inside the listener).
      setTimeout(() => {
        if (e.kind === 'pr') h.orchestrator.approvePR(e.taskId);
        else if (!rejected) {
          rejected = true;
          h.orchestrator.rejectPlan(e.taskId, 'smaller steps please');
        } else h.orchestrator.approvePlan(e.taskId);
      }, 1);
    });
    const task = await h.run({ approvePlan: true, approvePR: true });
    expect(task.state).toBe('PR_CREATED');
    expect(sequence(h)).toMatchSnapshot();
  });

  it('PR rejected → STOPPED', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } } });
    h.orchestrator.subscribe((e) => {
      if (e.type === 'awaiting_approval') setTimeout(() => h.orchestrator.rejectPR(e.taskId, 'not now'), 1);
    });
    const task = await h.run({ approvePR: true });
    expect(task).toMatchObject({ state: 'STOPPED', endReason: 'pr_rejected' });
    expect(sequence(h)).toMatchSnapshot();
  });

  it('stop in the middle of an implement turn', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } } });
    h.orchestrator.subscribe((e) => {
      if (e.type === 'agent_prompt' && e.phase === 'implement') h.orchestrator.stop(e.taskId);
    });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'STOPPED', endReason: 'user_stop' });
    expect(sequence(h)).toMatchSnapshot();
  });

  it('stop while waiting for plan approval; stop of a queued task; the next task still runs', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } } });
    h.orchestrator.subscribe((e) => {
      if (e.type === 'awaiting_approval') setTimeout(() => h.orchestrator.stop(e.taskId), 1);
    });
    const a = h.orchestrator.createTask({ projectId: h.project.id, description: 'first', approvePlan: true });
    const b = h.orchestrator.createTask({ projectId: h.project.id, description: 'second' });
    const c = h.orchestrator.createTask({ projectId: h.project.id, description: 'third' });
    expect(h.orchestrator.stop(b.id)).toBe(true);
    await h.orchestrator.whenIdle();
    expect([a, b, c].map((t) => h.tasks.get(t.id)!.state)).toEqual(['STOPPED', 'STOPPED', 'PR_CREATED']);
    expect(sequence(h)).toMatchSnapshot();
  });

  it('agent error → FAILED; recover() queues CREATED tasks and interrupts mid-run ones', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: { error: 'boom' }, review: PASS } } });
    const failed = await h.run();
    expect(failed).toMatchObject({ state: 'FAILED', endReason: 'agent_error' });
    const stuck = h.tasks.create({ projectId: h.project.id, description: 'left mid-run' });
    h.tasks.update(stuck.id, { state: 'IMPLEMENTING' });
    h.tasks.create({ projectId: h.project.id, description: 'left queued' });
    h.orchestrator.recover();
    await h.orchestrator.whenIdle();
    expect(sequence(h)).toMatchSnapshot();
  });

  it('resume into REVIEWING with another reviewer', async () => {
    const claudeImpl = new FakeProvider({ id: 'claude', phases: { plan: PLAN, implement: { ...IMPL, sessionId: 's-impl' } } });
    const codexRev = new FakeProvider({ id: 'codex', phases: { review: { error: 'model: codex: no access to model `gpt-5.4`' } } });
    const claudeRev = new FakeProvider({ id: 'claude', phases: { review: PASS } });
    h = resumable({ resolveProvider: (role, id) => (role === 'implementer' ? claudeImpl : id === 'claude' ? claudeRev : codexRev) });
    const failed = await h.run({ reviewerProvider: 'codex', reviewerModel: 'gpt-5.4' });
    expect(failed).toMatchObject({ state: 'FAILED', endReason: 'model_unavailable' });
    await h.orchestrator.resume(failed.id, { from: 'REVIEWING', reviewer: { provider: 'claude' } });
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(failed.id)).toMatchObject({ state: 'PR_CREATED', iteration: 1 });
    expect(sequence(h)).toMatchSnapshot();
    expect(h.audit.verify().ok).toBe(true);
  });

  it('resume into IMPLEMENTING with a note after max_iterations', async () => {
    h = resumable({
      provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } },
      gates: { stages: { g2: [[gateFail('test', [{ file: 'a.test.ts', message: 'expected 1 got 2' }])], [gatePass('test')]] } },
      config: { maxIterations: 1 },
    });
    const failed = await h.run();
    expect(failed).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 1 });
    await h.orchestrator.resume(failed.id, { from: 'IMPLEMENTING', note: 'look at the off-by-one' });
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(failed.id)).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
    expect(sequence(h)).toMatchSnapshot();
  });

  it('fork from the last commit of a finished task', async () => {
    const IMPL_B: FakeTurn = { files: { 'src/b.ts': 'export const b = 2;\n' }, finalText: 'done' };
    h = createHarness({ provider: { phases: { plan: PLAN, implement: [IMPL, IMPL_B], review: PASS } } });
    const src = await h.run();
    expect(src.state).toBe('PR_CREATED');
    const fork = h.orchestrator.forkTask(src.id, { description: 'continue from there' });
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(fork.id)).toMatchObject({ state: 'PR_CREATED', forkedFrom: src.id });
    expect(sequence(h)).toMatchSnapshot();
  });

  it('shutdown while a task runs leaves it without a terminal state (D-86)', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } } });
    let done: Promise<void> | undefined;
    h.orchestrator.subscribe((e) => {
      if (e.type === 'agent_prompt' && e.phase === 'implement') done = h.orchestrator.shutdown();
    });
    const t = h.orchestrator.createTask({ projectId: h.project.id, description: 'running' });
    h.orchestrator.createTask({ projectId: h.project.id, description: 'queued' });
    await h.orchestrator.whenIdle();
    await done;
    expect(h.tasks.get(t.id)!.state).toBe('IMPLEMENTING');
    expect(sequence(h)).toMatchSnapshot();
  });
});
