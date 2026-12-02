/** B-064: the coordinator loop — read-only `coordinate` turns that only store proposals. */
import { afterEach, describe, expect, it } from 'vitest';
import {
  FAKE_INVALID_PROPOSALS,
  coordinateJson,
  fakeScenario,
  parseCoordinatorOutput,
  type FakeProviderOptions,
  type OrchestratorConfig,
  type OrchestratorEvent,
} from '../src/index.js';
import { createHarness, type Harness } from './helpers.js';

let h: Harness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
});

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const of = <T extends OrchestratorEvent['type']>(x: Harness, type: T, taskId?: string) =>
  x.events.filter((e): e is Extract<OrchestratorEvent, { type: T }> => e.type === type && (taskId === undefined || e.taskId === taskId));

function setup(opts: { provider?: FakeProviderOptions; config?: OrchestratorConfig } = {}) {
  h = createHarness({ provider: opts.provider ?? fakeScenario('pass'), config: { maxParallel: 3, maxPerProject: 1, coordinatorDebounceMs: 0, ...opts.config } });
  return h;
}

const coordinator = (x: Harness, description = 'Epic: add a greeting API with a UI and docs', extra: { budgetCap?: number } = {}) =>
  x.orchestrator.createTask({ projectId: x.project.id, description, kind: 'coordinator', approvePlan: true, ...extra });

describe('coordinator (B-064)', () => {
  it('epic → one read-only coordinate turn → 2 split proposals, then waits', async () => {
    const x = setup();
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    const props = x.proposals.list({ coordinatorTaskId: c.id });
    expect(props.map((p) => [p.kind, p.status])).toEqual([
      ['split', 'open'],
      ['split', 'open'],
    ]);
    expect(of(x, 'proposals_created', c.id)).toEqual([expect.objectContaining({ turn: 1, ids: props.map((p) => p.id), rationales: ['The UI needs the endpoint first.', 'Docs can go in parallel.'] })]);
    // One agent turn, phase `coordinate`, nothing writable and no shell; no flow ran.
    expect(x.implementer.calls).toHaveLength(1);
    expect(x.implementer.calls[0]).toMatchObject({ phase: 'coordinate', iteration: 1, writeScopes: [[]], bash: false });
    expect(x.implementer.calls[0]!.prompt).toContain('## Epic\nEpic: add a greeting API');
    expect(x.states(c.id)).toEqual(['CREATED', 'PLANNING', 'AWAITING_PLAN_APPROVAL']);
    expect(x.tasks.get(c.id)!.iteration).toBe(1);
    expect(x.orchestrator.slots().running).toBe(1); // holds a maxParallel slot while waiting
    expect(x.orchestrator.resumeCheck(c.id, 'IMPLEMENTING')).toBe('not_resumable_state');
    expect(x.orchestrator.stop(c.id)).toBe(true);
    await x.orchestrator.whenIdle();
    expect(x.tasks.get(c.id)).toMatchObject({ state: 'STOPPED', endReason: 'user_stop' });
  });

  it('invalid output → one retry in the same session → turn ends without proposals (audited), coordinator waits', async () => {
    const x = setup();
    const c = coordinator(x, `Epic ${FAKE_INVALID_PROPOSALS}`);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    expect(x.implementer.calls).toHaveLength(2);
    expect(x.implementer.calls[1]!.prompt).toContain('Your previous reply was not valid');
    expect(x.implementer.calls[0]!.sessionId).toBeUndefined();
    expect(x.implementer.calls[1]!.sessionId).toBe('fake-session-1'); // the retry resumes the turn's session
    expect(of(x, 'coordinator_output_invalid', c.id).map((e) => e.attempt)).toEqual([1, 2]);
    expect(of(x, 'coordinator_output_invalid', c.id)[0]!.issues.join(' ')).toContain('unknown key: missing');
    expect(of(x, 'coordinator_turn_failed', c.id)).toEqual([expect.objectContaining({ turn: 1, reason: 'invalid_output' })]);
    expect(x.proposals.list({ coordinatorTaskId: c.id })).toEqual([]);
    expect(of(x, 'proposals_created')).toEqual([]);
    x.orchestrator.stop(c.id);
    await x.orchestrator.whenIdle();
  });

  it('a turn that changes files fails read_only: changes discarded, no proposals stored', async () => {
    const x = setup({ provider: { phases: { coordinate: { files: { 'notes.md': 'oops' }, finalText: coordinateJson([{ kind: 'brief', payload: { text: 'hi' } }]) } } } });
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    expect(of(x, 'step_guard_failed', c.id)).toEqual([expect.objectContaining({ step: 'coordinate', guard: 'read_only', findings: [expect.objectContaining({ file: 'notes.md' })] })]);
    expect(of(x, 'coordinator_turn_failed', c.id)).toEqual([expect.objectContaining({ reason: 'read_only' })]);
    expect(of(x, 'workspace_restored', c.id)).toEqual([expect.objectContaining({ stage: 'step_guard', discarded: ['notes.md'] })]);
    expect(x.proposals.list({ coordinatorTaskId: c.id })).toEqual([]);
    x.orchestrator.stop(c.id);
    await x.orchestrator.whenIdle();
  });

  it('a child changing state wakes the next turn (summary, not transcript); the turn cap ends it STOPPED coordinator_done', async () => {
    const x = setup({ config: { coordinatorMaxTurns: 2 } });
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    const [split] = x.proposals.list({ coordinatorTaskId: c.id });
    x.orchestrator.approveProposal(split!.id);
    // maxPerProject 1: the coordinator does not take the project slot, so a child of the same project starts.
    await until(() => x.tasks.get(c.id)!.state === 'STOPPED');
    expect(x.tasks.get(c.id)).toMatchObject({ endReason: 'coordinator_done', iteration: 2 });
    const second = x.implementer.calls.filter((k) => k.phase === 'coordinate')[1]!;
    expect(second.iteration).toBe(2);
    expect(second.prompt).toMatch(/- #\d+ id=\S+ state=\w+/);
    expect(second.prompt).toContain('Add the API endpoint of the epic');
    expect(second.prompt).toMatch(/after=#\d+/); // the UI part waits for the API part
    expect(second.prompt).toMatch(/proposal \d+ split approved/);
    expect(second.prompt).not.toContain('Reading the repository and the epic'); // no transcript
    expect(of(x, 'task_finished', c.id)[0]).toMatchObject({ state: 'STOPPED', reason: 'coordinator_done' });
    for (const k of x.orchestrator.children(c.id)) x.orchestrator.stop(k.id);
    await x.orchestrator.whenIdle();
  });

  it('respects the token budget (D-143) before the next turn', async () => {
    const x = setup();
    const c = coordinator(x, 'Epic', { budgetCap: 100 });
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    x.orchestrator.approveProposal(x.proposals.list({ coordinatorTaskId: c.id })[1]!.id);
    await until(() => x.tasks.get(c.id)!.state === 'STOPPED');
    expect(x.tasks.get(c.id)).toMatchObject({ endReason: 'budget' });
    expect(x.implementer.calls.filter((k) => k.phase === 'coordinate')).toHaveLength(1);
    for (const k of x.orchestrator.children(c.id)) x.orchestrator.stop(k.id);
    await x.orchestrator.whenIdle();
  });
});

describe('parseCoordinatorOutput', () => {
  it('accepts fenced JSON and an empty list; rejects bad kinds, bad payloads, unknown fields', () => {
    expect(parseCoordinatorOutput('```json\n{"proposals":[]}\n```')).toEqual({ ok: true, proposals: [] });
    expect(parseCoordinatorOutput(coordinateJson([{ kind: 'brief', payload: { text: 'x' }, rationale: 'r' }]))).toEqual({ ok: true, proposals: [{ kind: 'brief', payload: { text: 'x' }, rationale: 'r' }] });
    expect(parseCoordinatorOutput('no json')).toMatchObject({ ok: false });
    expect(parseCoordinatorOutput(coordinateJson([{ kind: 'handoff', payload: {} }]))).toMatchObject({ ok: false });
    expect(parseCoordinatorOutput(coordinateJson([{ kind: 'split', payload: { tasks: [] } }]))).toMatchObject({ ok: false });
    expect(parseCoordinatorOutput('{"proposals":[],"extra":1}')).toMatchObject({ ok: false });
  });
});
