/** B-064: the coordinator loop — read-only `coordinate` turns that only store proposals. */
import { afterEach, describe, expect, it } from 'vitest';
import {
  FAKE_INVALID_PROPOSALS,
  coordinateJson,
  fakeScenario,
  parseCoordinatorOutput,
  isTerminalState,
  InMemorySkillRegistry,
  Orchestrator,
  runCoordinatorLoop,
  type CoordinatorLoopHost,
  type FakeProviderOptions,
  type Proposal,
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
    // B-091 (D-164): a waiting coordinator holds no maxParallel slot; it is counted as `waiting`.
    expect(x.orchestrator.slots()).toEqual({ running: 0, max: 3, queued: 0, waiting: 1 });
    expect(x.orchestrator.coordinatorSlot(c.id)).toBe('released');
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

  it('a child that ended wakes the next turn (summary, not transcript); the turn cap ends it STOPPED coordinator_done', async () => {
    const x = setup({ config: { coordinatorMaxTurns: 2 } });
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    const [split] = x.proposals.list({ coordinatorTaskId: c.id });
    x.orchestrator.approveProposal(split!.id);
    // maxPerProject 1: the coordinator does not take the project slot, so a child of the same project starts.
    // B-107: only a session that ended starts a turn — the UI part (it waits for the API part) is stopped.
    const [waits] = x.orchestrator.children(c.id).filter((k) => x.orchestrator.waitingOn(k.id).length > 0);
    x.orchestrator.stop(waits!.id);
    // B-092: turn 2 is the last one, but the second split of turn 1 is still open → it waits for that decision first.
    await until(() => x.tasks.get(c.id)!.iteration === 2 && x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    const [left] = x.proposals.list({ coordinatorTaskId: c.id, status: ['open'] });
    x.orchestrator.rejectProposal(left!.id, 'not needed');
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
    const [child] = x.orchestrator.children(c.id);
    await until(() => x.tasks.get(child!.id)!.state === 'AWAITING_PLAN_APPROVAL');
    x.orchestrator.stop(child!.id); // B-107: a session that ended asks for the next turn
    await until(() => x.tasks.get(c.id)!.state === 'STOPPED');
    expect(x.tasks.get(c.id)).toMatchObject({ endReason: 'budget' });
    expect(x.implementer.calls.filter((k) => k.phase === 'coordinate')).toHaveLength(1);
    for (const k of x.orchestrator.children(c.id)) x.orchestrator.stop(k.id);
    await x.orchestrator.whenIdle();
  });
});

describe('epic sign-off (B-086, D-162)', () => {
  it('rejects open proposals, ends the coordinator coordinator_done, leaves the children running; then terminal', async () => {
    const x = setup();
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    const [first, second] = x.proposals.list({ coordinatorTaskId: c.id });
    x.orchestrator.approveProposal(second!.id); // the docs part: one child, waits at its plan approval (inherited)
    const [child] = x.orchestrator.children(c.id);
    await until(() => x.tasks.get(child!.id)!.state === 'AWAITING_PLAN_APPROVAL');
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    const open = x.proposals.list({ coordinatorTaskId: c.id, status: ['open'] }).map((p) => p.id);
    expect(open).toContain(first!.id);

    const r = x.orchestrator.signOffEpic(c.id);
    expect(r).toEqual({ openRejected: open, children: [child!.id] });
    await until(() => x.tasks.get(c.id)!.state === 'STOPPED');
    expect(x.tasks.get(c.id)).toMatchObject({ endReason: 'coordinator_done', endDetail: 'signed off by user' });
    expect(of(x, 'task_finished', c.id)[0]).toMatchObject({ state: 'STOPPED', reason: 'coordinator_done', detail: 'signed off by user' });
    expect(x.proposals.list({ coordinatorTaskId: c.id, status: ['open'] })).toEqual([]);
    expect(x.proposals.get(first!.id)).toMatchObject({ status: 'rejected', decision: { reason: 'epic signed off' } });
    expect(of(x, 'epic_signed_off', c.id)).toEqual([expect.objectContaining({ children: [child!.id], openRejected: open })]);
    expect(x.audit.list({ taskId: c.id }).find((e) => e.type === 'epic_signed_off')!.actor).toBe('user');
    // The child is not stopped by the sign-off.
    expect(x.tasks.get(child!.id)!.state).toBe('AWAITING_PLAN_APPROVAL');
    expect(x.orchestrator.runningTaskIds()).toContain(child!.id);

    expect(() => x.orchestrator.signOffEpic(c.id)).toThrow(expect.objectContaining({ code: 'terminal' }));
    expect(() => x.orchestrator.signOffEpic(child!.id)).toThrow(expect.objectContaining({ code: 'not_coordinator' }));
    expect(() => x.orchestrator.signOffEpic('nope')).toThrow(expect.objectContaining({ code: 'not_found' }));
    x.orchestrator.stop(child!.id);
    await x.orchestrator.whenIdle();
  });

  it('a queued coordinator ends at once', async () => {
    const x = setup({ config: { maxParallel: 1 } });
    const s = x.orchestrator.createTask({ projectId: x.project.id, description: 'a session', approvePlan: true });
    const c = coordinator(x);
    expect(x.orchestrator.queuedTaskIds()).toContain(c.id);
    expect(x.orchestrator.signOffEpic(c.id)).toEqual({ openRejected: [], children: [] });
    expect(x.tasks.get(c.id)).toMatchObject({ state: 'STOPPED', endReason: 'coordinator_done', endDetail: 'signed off by user' });
    expect(x.orchestrator.queuedTaskIds()).not.toContain(c.id);
    x.orchestrator.stop(s.id);
    await x.orchestrator.whenIdle();
  });
});

describe('coordinator end closes its proposals (D-163)', () => {
  it('Stop of a coordinator waiting at its turn cap (B-092): proposals still open are rejected "coordinator ended"', async () => {
    const x = setup({ config: { coordinatorMaxTurns: 1 } });
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    expect(x.orchestrator.stop(c.id)).toBe(true);
    await x.orchestrator.whenIdle();
    expect(x.tasks.get(c.id)).toMatchObject({ state: 'STOPPED', endReason: 'user_stop' });
    const props = x.proposals.list({ coordinatorTaskId: c.id });
    expect(props).toHaveLength(2);
    for (const p of props) expect(p).toMatchObject({ status: 'rejected', decision: { reason: 'coordinator ended' } });
    expect(of(x, 'proposal_decided', c.id).map((e) => [e.action, e.reason])).toEqual([
      ['reject', 'coordinator ended'],
      ['reject', 'coordinator ended'],
    ]);
    expect(() => x.orchestrator.approveProposal(props[0]!.id)).toThrow(expect.objectContaining({ code: 'not_open' }));
  });

  it('approve is refused (coordinator_ended) once the coordinator is stopping; Stop then closes the proposals', async () => {
    const x = setup();
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    const [first] = x.proposals.list({ coordinatorTaskId: c.id });
    expect(x.orchestrator.stop(c.id)).toBe(true);
    // Synchronously after the stop: the run has not ended yet, the proposal is still open, but approving it is refused.
    expect(x.proposals.get(first!.id)!.status).toBe('open');
    expect(() => x.orchestrator.approveProposal(first!.id)).toThrow(expect.objectContaining({ code: 'coordinator_ended' }));
    // Sign-off after Stop: Stop won (no second end, no epic_signed_off).
    expect(() => x.orchestrator.signOffEpic(c.id)).toThrow(expect.objectContaining({ code: 'terminal' }));
    await x.orchestrator.whenIdle();
    expect(x.tasks.get(c.id)).toMatchObject({ state: 'STOPPED', endReason: 'user_stop' });
    expect(of(x, 'epic_signed_off', c.id)).toEqual([]);
    expect(x.proposals.list({ coordinatorTaskId: c.id, status: ['open'] })).toEqual([]);
    expect(x.proposals.get(first!.id)).toMatchObject({ status: 'rejected', decision: { reason: 'coordinator ended' } });
  });

  it('a second sign-off while the first is still ending the run is refused (one epic_signed_off)', async () => {
    const x = setup();
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    x.orchestrator.signOffEpic(c.id);
    expect(isTerminalState(x.tasks.get(c.id)!.state)).toBe(false); // still ending asynchronously
    expect(() => x.orchestrator.signOffEpic(c.id)).toThrow(expect.objectContaining({ code: 'terminal' }));
    expect(x.orchestrator.stop(c.id)).toBe(true); // a Stop now does not change the end
    await x.orchestrator.whenIdle();
    expect(of(x, 'epic_signed_off', c.id)).toHaveLength(1);
    expect(x.tasks.get(c.id)).toMatchObject({ state: 'STOPPED', endReason: 'coordinator_done', endDetail: 'signed off by user' });
  });

  it('a sign-off that lands while a turn is finishing stores no proposal (race, deterministic)', async () => {
    let stopped = false;
    const created: unknown[] = [];
    const recorded: string[] = [];
    class End extends Error {}
    const host: CoordinatorLoopHost = {
      taskId: 't1',
      epic: 'Epic',
      maxTurns: () => 5,
      childLines: () => [],
      allChildrenEnded: () => false,
      proposals: () => [],
      createProposal: (p) => {
        created.push(p);
        return { id: created.length } as unknown as Proposal;
      },
      enter: () => undefined,
      checkBudget: () => undefined,
      // The fake hook: the user signs off while the agent turn is finishing (after it produced its reply).
      turn: async () => {
        await Promise.resolve();
        stopped = true;
        return { finalText: coordinateJson([{ kind: 'brief', payload: { text: 'late' } }]), sessionId: 's1', changed: [] };
      },
      waitForChange: () => new Promise<'change'>(() => undefined),
      waitForDecisions: () => new Promise(() => undefined),
      takeSlot: async () => 'change',
      record: (body) => recorded.push(body.type),
      checkStopped: () => {
        if (stopped) throw new End('stopped');
      },
      done: (detail) => {
        throw new End(detail);
      },
    };
    await expect(runCoordinatorLoop(host)).rejects.toBeInstanceOf(End);
    expect(created).toEqual([]);
    expect(recorded).not.toContain('proposals_created');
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

describe('coordinator slot only during a turn (B-091, D-164)', () => {
  it('maxParallel 2: two children run while the coordinator waits; its next turn takes the next free slot before a queued task', async () => {
    const x = setup({ config: { maxParallel: 2, maxPerProject: 2 } });
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    const [apiUi, docs] = x.proposals.list({ coordinatorTaskId: c.id });
    x.orchestrator.approveProposal(docs!.id);
    x.orchestrator.approveProposal(apiUi!.id);
    const kids = x.orchestrator.children(c.id);
    expect(kids).toHaveLength(3); // docs, api, ui (ui waits for api)
    const [ui] = kids.filter((k) => x.orchestrator.waitingOn(k.id).length > 0);
    const running = kids.filter((k) => k.id !== ui!.id);
    // Both startable children hold the two slots (they wait at their plan approval, inherited); the coordinator holds none.
    await until(() => running.every((k) => x.tasks.get(k.id)!.state === 'AWAITING_PLAN_APPROVAL'));
    expect(x.orchestrator.runningTaskIds()).toEqual(expect.arrayContaining([c.id, ...running.map((k) => k.id)]));
    // B-107: their state changes start no turn. The UI part (queued behind the API part, no slot) is stopped → a session
    // ended → the coordinator wants turn 2, but no slot is free: it asks for one and keeps waiting.
    await new Promise((r) => setTimeout(r, 20));
    expect(x.orchestrator.coordinatorSlot(c.id)).toBe('released');
    x.orchestrator.stop(ui!.id);
    await until(() => x.orchestrator.coordinatorSlot(c.id) === 'requested');
    expect(x.tasks.get(c.id)).toMatchObject({ state: 'AWAITING_PLAN_APPROVAL', iteration: 1 });
    expect(x.orchestrator.slots()).toMatchObject({ running: 2, max: 2, waiting: 0 });
    const plain = x.orchestrator.createTask({ projectId: x.project.id, description: 'an ordinary session', approvePlan: true });
    expect(x.orchestrator.queuedTaskIds()).toContain(plain.id);
    expect(x.orchestrator.slots().queued).toBe(2); // the plain task, the coordinator's request

    // A slot frees up: the coordinator's turn goes first, the plain task starts only once that turn released it again.
    x.orchestrator.stop(running[0]!.id);
    await until(() => x.tasks.get(c.id)!.iteration === 2);
    await until(() => x.tasks.get(plain.id)!.state !== 'CREATED');
    const idx = (pred: (e: OrchestratorEvent) => boolean) => x.events.findIndex(pred);
    const turn2 = idx((e) => e.type === 'task_state' && e.taskId === c.id && e.to === 'PLANNING' && e.iteration === 2);
    const turn2Done = idx((e) => e.type === 'task_state' && e.taskId === c.id && e.from === 'PLANNING' && e.iteration === 2);
    const plainStart = idx((e) => e.type === 'task_state' && e.taskId === plain.id);
    expect(turn2).toBeGreaterThan(-1);
    expect(turn2Done).toBeGreaterThan(turn2);
    expect(plainStart).toBeGreaterThan(turn2Done);
    expect(x.orchestrator.coordinatorSlot(c.id)).not.toBe('held');

    for (const k of [...x.orchestrator.children(c.id), plain]) x.orchestrator.stop(k.id);
    x.orchestrator.stop(c.id);
    await x.orchestrator.whenIdle();
    expect(x.orchestrator.slots()).toEqual({ running: 0, max: 2, queued: 0, waiting: 0 });
  });

  it('sign-off and Stop of a coordinator waiting for a slot: the request is dropped, slots stay truthful', async () => {
    const x = setup({ config: { maxParallel: 1, maxPerProject: 1 } });
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    const apiUi = x.proposals.list({ coordinatorTaskId: c.id })[0]!;
    x.orchestrator.approveProposal(apiUi.id); // the docs split stays open
    const kids = x.orchestrator.children(c.id);
    const [ui] = kids.filter((k) => x.orchestrator.waitingOn(k.id).length > 0);
    const [child] = kids.filter((k) => k.id !== ui!.id);
    // maxParallel 1: the API part gets the only slot, which the waiting coordinator gave back.
    await until(() => x.tasks.get(child!.id)!.state === 'AWAITING_PLAN_APPROVAL');
    // B-107: the UI part (no slot: it waits for the API part) ends → the coordinator wants a turn and asks for a slot.
    x.orchestrator.stop(ui!.id);
    await until(() => x.orchestrator.coordinatorSlot(c.id) === 'requested');
    expect(x.orchestrator.slots()).toEqual({ running: 1, max: 1, queued: 1, waiting: 0 });
    expect(x.orchestrator.signOffEpic(c.id).openRejected).toHaveLength(1);
    await until(() => x.tasks.get(c.id)!.state === 'STOPPED');
    expect(x.tasks.get(c.id)).toMatchObject({ endReason: 'coordinator_done', endDetail: 'signed off by user', iteration: 1 });
    expect(x.implementer.calls.filter((k) => k.phase === 'coordinate')).toHaveLength(1);
    await until(() => x.orchestrator.slots().queued === 0);
    expect(x.orchestrator.slots()).toEqual({ running: 1, max: 1, queued: 0, waiting: 0 });
    // The child keeps running (D-162).
    expect(x.tasks.get(child!.id)!.state).toBe('AWAITING_PLAN_APPROVAL');

    const c2 = coordinator(x, 'Epic two');
    expect(x.orchestrator.queuedTaskIds()).toContain(c2.id); // its first turn needs a slot like any task
    x.orchestrator.stop(child!.id);
    await until(() => x.tasks.get(c2.id)!.state === 'AWAITING_PLAN_APPROVAL');
    expect(x.orchestrator.coordinatorSlot(c2.id)).toBe('released');
    expect(x.orchestrator.stop(c2.id)).toBe(true);
    await x.orchestrator.whenIdle();
    expect(x.tasks.get(c2.id)).toMatchObject({ state: 'STOPPED', endReason: 'user_stop' });
    expect(x.orchestrator.slots()).toEqual({ running: 0, max: 1, queued: 0, waiting: 0 });
  });
});

describe('turn cap with open proposals (B-092, D-164)', () => {
  it('waits without a slot for the decisions; approve still creates children, their changes start no turn; ends after the last decision', async () => {
    const x = setup({ config: { coordinatorMaxTurns: 1 } });
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    expect(x.tasks.get(c.id)!.iteration).toBe(1);
    expect(x.orchestrator.coordinatorSlot(c.id)).toBe('released');
    const [apiUi, docs] = x.proposals.list({ coordinatorTaskId: c.id });
    x.orchestrator.approveProposal(docs!.id);
    const [child] = x.orchestrator.children(c.id);
    // The child runs to its plan approval (several state changes) — no further coordinator turn.
    await until(() => x.tasks.get(child!.id)!.state === 'AWAITING_PLAN_APPROVAL');
    x.orchestrator.stop(child!.id);
    await until(() => x.tasks.get(child!.id)!.state === 'STOPPED');
    await new Promise((r) => setTimeout(r, 30));
    expect(x.tasks.get(c.id)!.state).toBe('AWAITING_PLAN_APPROVAL');
    expect(x.implementer.calls.filter((k) => k.phase === 'coordinate')).toHaveLength(1);

    x.orchestrator.rejectProposal(apiUi!.id, 'later');
    await until(() => x.tasks.get(c.id)!.state === 'STOPPED');
    expect(x.tasks.get(c.id)).toMatchObject({ endReason: 'coordinator_done', endDetail: 'coordinator used its 1 turn(s)', iteration: 1 });
    expect(x.proposals.get(docs!.id)!.status).toBe('approved');
    expect(x.proposals.get(apiUi!.id)).toMatchObject({ status: 'rejected', decision: { reason: 'later' } });
    expect(of(x, 'proposal_decided', c.id).map((e) => e.reason ?? e.action)).toEqual(['approve', 'later']); // nothing "coordinator ended"
    await x.orchestrator.whenIdle();
  });

  it('no proposal open at the cap: ends at once', async () => {
    const x = setup({ provider: { phases: { coordinate: { finalText: coordinateJson([]) } } }, config: { coordinatorMaxTurns: 1 } });
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'STOPPED');
    expect(x.tasks.get(c.id)).toMatchObject({ endReason: 'coordinator_done', endDetail: 'coordinator used its 1 turn(s)' });
    expect(x.states(c.id)).toEqual(['CREATED', 'PLANNING', 'STOPPED']);
  });

  it('sign-off while waiting at the cap rejects the open proposals at once and ends "signed off by user"', async () => {
    const x = setup({ config: { coordinatorMaxTurns: 1 } });
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    const open = x.proposals.list({ coordinatorTaskId: c.id, status: ['open'] }).map((p) => p.id);
    // Rejecting the last open proposal would also end it: the sign-off must still win with its own end.
    expect(x.orchestrator.signOffEpic(c.id)).toMatchObject({ openRejected: open });
    await x.orchestrator.whenIdle();
    expect(x.tasks.get(c.id)).toMatchObject({ state: 'STOPPED', endReason: 'coordinator_done', endDetail: 'signed off by user' });
    for (const id of open) expect(x.proposals.get(id)).toMatchObject({ status: 'rejected', decision: { reason: 'epic signed off' } });
  });

  it('raising the cap while it waits there lets it carry on', async () => {
    const x = setup({ config: { coordinatorMaxTurns: 1 } });
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    x.orchestrator.setCoordinatorMaxTurns(2);
    const [apiUi, docs] = x.proposals.list({ coordinatorTaskId: c.id });
    x.orchestrator.rejectProposal(apiUi!.id);
    x.orchestrator.approveProposal(docs!.id); // last decision: the cap is 2 now, so it waits for its sessions instead of ending
    const [child] = x.orchestrator.children(c.id);
    await until(() => x.tasks.get(child!.id)!.state === 'AWAITING_PLAN_APPROVAL');
    expect(x.tasks.get(c.id)).toMatchObject({ state: 'AWAITING_PLAN_APPROVAL', iteration: 1 });
    x.orchestrator.stop(child!.id); // B-107: the session ended → turn 2
    await until(() => x.tasks.get(c.id)!.iteration === 2);
    await until(() => x.tasks.get(c.id)!.state === 'STOPPED');
    expect(x.tasks.get(c.id)).toMatchObject({ endReason: 'coordinator_done', endDetail: 'coordinator used its 2 turn(s)' });
    for (const k of x.orchestrator.children(c.id)) x.orchestrator.stop(k.id);
    await x.orchestrator.whenIdle();
  });

  it('a restart while waiting at the cap: FAILED interrupted, open proposals rejected (D-163 unchanged)', async () => {
    const x = setup({ config: { coordinatorMaxTurns: 1 } });
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    await x.orchestrator.shutdown();
    expect(x.tasks.get(c.id)!.state).toBe('AWAITING_PLAN_APPROVAL');
    const next = new Orchestrator({ tasks: x.tasks, projects: x.projects, audit: x.audit, proposals: x.proposals, taskDeps: x.taskDeps, implementer: x.implementer, reviewer: x.reviewer, gates: x.gates, workspace: x.workspace, decider: x.decider, skills: new InMemorySkillRegistry([]) });
    expect(next.recover().interrupted).toEqual([c.id]);
    expect(x.tasks.get(c.id)).toMatchObject({ state: 'FAILED', endReason: 'interrupted' });
    for (const p of x.proposals.list({ coordinatorTaskId: c.id })) expect(p).toMatchObject({ status: 'rejected', decision: { reason: 'coordinator ended' } });
    await next.shutdown();
  });
});

describe('a decision that leaves nothing to react to ends a waiting coordinator (D-164)', () => {
  /** Turn 1: one docs split + one brief; later turns: nothing. */
  const splitAndBrief = {
    phases: {
      coordinate: (call: { iteration?: number }) => ({
        usage: { inputTokens: 10, outputTokens: 5 },
        finalText:
          (call.iteration ?? 1) > 1
            ? coordinateJson([])
            : coordinateJson([
                { kind: 'split', payload: { tasks: [{ key: 'docs', description: 'Document the new feature' }] } },
                { kind: 'brief', payload: { text: 'Keep the API small.' } },
              ]),
      }),
    },
  } as FakeProviderOptions;

  /** Approve the split, stop its child, wait until the turn that child's end triggers finished and the coordinator waits again. */
  async function allChildrenEnded(x: Harness, c: { id: string }, splitId: number) {
    x.orchestrator.approveProposal(splitId);
    const [child] = x.orchestrator.children(c.id);
    await until(() => x.tasks.get(child!.id)!.state === 'AWAITING_PLAN_APPROVAL');
    x.orchestrator.stop(child!.id);
    // The child's end wakes one more turn; wait until that turn finished and the coordinator waits again.
    const ended = () => x.events.findIndex((e) => e.type === 'task_state' && e.taskId === child!.id && isTerminalState(e.to));
    await until(() => ended() >= 0 && x.events.slice(ended()).some((e) => e.type === 'task_state' && e.taskId === c.id && e.from === 'PLANNING' && e.to === 'AWAITING_PLAN_APPROVAL'));
    await until(() => x.orchestrator.coordinatorSlot(c.id) === 'released');
  }

  it('reject of the last open proposal while every session ended → coordinator_done, no further turn', async () => {
    const x = setup();
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    const [apiUi, docs] = x.proposals.list({ coordinatorTaskId: c.id });
    await allChildrenEnded(x, c, docs!.id);
    x.orchestrator.rejectProposal(apiUi!.id, 'not now');
    await until(() => x.tasks.get(c.id)!.state === 'STOPPED');
    expect(x.tasks.get(c.id)).toMatchObject({ endReason: 'coordinator_done', endDetail: 'no proposal is open and every session of the epic has ended' });
    const turns = x.tasks.get(c.id)!.iteration;
    expect(x.implementer.calls.filter((k) => k.phase === 'coordinate')).toHaveLength(turns); // the decision started no turn
    expect(x.proposals.get(apiUi!.id)).toMatchObject({ status: 'rejected', decision: { reason: 'not now' } });
    await x.orchestrator.whenIdle();
  });

  it('approve of the last open proposal (a brief: no new session) while every session ended ends it too', async () => {
    const x = setup({ provider: splitAndBrief });
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    const [split, brief] = x.proposals.list({ coordinatorTaskId: c.id });
    await allChildrenEnded(x, c, split!.id);
    x.orchestrator.approveProposal(brief!.id);
    await until(() => x.tasks.get(c.id)!.state === 'STOPPED');
    expect(x.tasks.get(c.id)).toMatchObject({ endReason: 'coordinator_done', endDetail: 'no proposal is open and every session of the epic has ended' });
    expect(x.proposals.get(brief!.id)!.status).toBe('approved');
    expect(x.implementer.calls.filter((k) => k.phase === 'coordinate')).toHaveLength(x.tasks.get(c.id)!.iteration);
    await x.orchestrator.whenIdle();
  });

  it('the last open proposal approved as a split while every session ended: its new sessions keep the coordinator waiting', async () => {
    const x = setup({ config: { coordinatorMaxTurns: 50 } }); // every child change wakes a turn: keep the cap out of the way
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    const [apiUi, docs] = x.proposals.list({ coordinatorTaskId: c.id });
    await allChildrenEnded(x, c, docs!.id);
    x.orchestrator.approveProposal(apiUi!.id);
    expect(x.orchestrator.children(c.id)).toHaveLength(3);
    await new Promise((r) => setTimeout(r, 20));
    expect(isTerminalState(x.tasks.get(c.id)!.state)).toBe(false);
    for (const k of x.orchestrator.children(c.id)) x.orchestrator.stop(k.id);
    x.orchestrator.stop(c.id);
    await x.orchestrator.whenIdle();
    expect(x.tasks.get(c.id)!.endReason).toBe('user_stop');
  });
});

describe('every turn after the first takes a slot (D-164 review)', () => {
  it('cap raised during the cap wait: the next turn waits for the slot a child holds (never 2 runs on maxParallel 1)', async () => {
    const x = setup({ config: { maxParallel: 1, maxPerProject: 1, coordinatorMaxTurns: 1 } });
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    const [apiUi, docs] = x.proposals.list({ coordinatorTaskId: c.id });
    x.orchestrator.approveProposal(apiUi!.id); // at the cap: the API part starts on the slot the coordinator gave back
    const kids = x.orchestrator.children(c.id);
    const [ui] = kids.filter((k) => x.orchestrator.waitingOn(k.id).length > 0);
    const [child] = kids.filter((k) => k.id !== ui!.id);
    await until(() => x.tasks.get(child!.id)!.state === 'AWAITING_PLAN_APPROVAL');
    x.orchestrator.stop(ui!.id); // B-107: a session ended while the coordinator waits at the cap: pending for it (dirty)
    await until(() => x.tasks.get(ui!.id)!.state === 'STOPPED');
    x.orchestrator.setCoordinatorMaxTurns(5);
    x.orchestrator.approveProposal(docs!.id); // last decision; the cap is 5 now → it carries on
    await until(() => x.orchestrator.coordinatorSlot(c.id) === 'requested');
    await new Promise((r) => setTimeout(r, 20));
    expect(x.tasks.get(c.id)).toMatchObject({ state: 'AWAITING_PLAN_APPROVAL', iteration: 1 });
    expect(x.implementer.calls.filter((k) => k.phase === 'coordinate')).toHaveLength(1);
    expect(x.orchestrator.slots()).toMatchObject({ running: 1, max: 1, waiting: 0 });
    // The child's slot frees up → the coordinator's turn 2 gets it (ahead of the queued docs part).
    x.orchestrator.stop(child!.id);
    await until(() => x.tasks.get(c.id)!.iteration === 2);
    expect(x.orchestrator.slots().running).toBeLessThanOrEqual(1);
    for (const k of x.orchestrator.children(c.id)) x.orchestrator.stop(k.id);
    x.orchestrator.stop(c.id);
    await x.orchestrator.whenIdle();
  });

  it('a last decision while the woken coordinator waits for its slot: no turn once granted, it ends coordinator_done', async () => {
    const x = setup({ config: { maxParallel: 1, maxPerProject: 1 } });
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    await until(() => x.orchestrator.coordinatorSlot(c.id) === 'released');
    const plain = x.orchestrator.createTask({ projectId: x.project.id, description: 'an ordinary session', approvePlan: true });
    await until(() => x.tasks.get(plain.id)!.state === 'AWAITING_PLAN_APPROVAL'); // holds the only slot
    const [apiUi, docs] = x.proposals.list({ coordinatorTaskId: c.id });
    x.orchestrator.approveProposal(docs!.id);
    const [child] = x.orchestrator.children(c.id);
    expect(x.orchestrator.queuedTaskIds()).toContain(child!.id);
    x.orchestrator.stop(child!.id); // ends while queued → wakes the coordinator, which asks for the busy slot
    await until(() => x.orchestrator.coordinatorSlot(c.id) === 'requested');
    x.orchestrator.rejectProposal(apiUi!.id); // nothing is left to react to now
    expect(x.tasks.get(c.id)!.state).toBe('AWAITING_PLAN_APPROVAL');
    x.orchestrator.stop(plain.id); // the slot frees up and goes to the coordinator
    await until(() => x.tasks.get(c.id)!.state === 'STOPPED');
    expect(x.tasks.get(c.id)).toMatchObject({ endReason: 'coordinator_done', endDetail: 'no proposal is open and every session of the epic has ended', iteration: 1 });
    expect(x.implementer.calls.filter((k) => k.phase === 'coordinate')).toHaveLength(1);
    await x.orchestrator.whenIdle();
  });

  it('the turn woken by the last child ending still runs (wrap-up turn, D-154)', async () => {
    const x = setup();
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    const [apiUi, docs] = x.proposals.list({ coordinatorTaskId: c.id });
    x.orchestrator.rejectProposal(apiUi!.id);
    x.orchestrator.approveProposal(docs!.id);
    const [child] = x.orchestrator.children(c.id);
    await until(() => x.tasks.get(child!.id)!.state === 'AWAITING_PLAN_APPROVAL');
    x.orchestrator.stop(child!.id);
    await until(() => x.tasks.get(c.id)!.state === 'STOPPED');
    expect(x.tasks.get(c.id)).toMatchObject({ endReason: 'coordinator_done', endDetail: 'every session of the epic has ended' });
    expect(x.implementer.calls.filter((k) => k.phase === 'coordinate').length).toBeGreaterThanOrEqual(2);
    await x.orchestrator.whenIdle();
  });

  it('B-107 (D-178): a session that only changes state (planning, waiting for an approval) starts no turn; one that ends does', async () => {
    const x = setup();
    const c = coordinator(x);
    await until(() => x.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    const turns = () => x.implementer.calls.filter((k) => k.phase === 'coordinate').length;
    const [apiUi, docs] = x.proposals.list({ coordinatorTaskId: c.id });
    x.orchestrator.rejectProposal(apiUi!.id);
    x.orchestrator.approveProposal(docs!.id);
    const [child] = x.orchestrator.children(c.id);
    // CREATED → PLANNING → AWAITING_PLAN_APPROVAL: three state changes, none of them an end.
    await until(() => x.tasks.get(child!.id)!.state === 'AWAITING_PLAN_APPROVAL');
    await new Promise((r) => setTimeout(r, 50)); // debounce is 0: a wake would have started the turn by now
    expect(turns()).toBe(1);
    expect(x.tasks.get(c.id)).toMatchObject({ state: 'AWAITING_PLAN_APPROVAL', iteration: 1 });
    x.orchestrator.stop(child!.id);
    await until(() => x.tasks.get(c.id)!.state === 'STOPPED');
    expect(turns()).toBe(2);
    await x.orchestrator.whenIdle();
  });
});
