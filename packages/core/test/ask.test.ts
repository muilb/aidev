import { afterEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { AskError, fakeScenario, ProposalError, endedAskCount, MAX_QUESTIONS_PER_APPROVAL, ResumeError, parsePhaseMarker, reviewJson, type FakeTurn } from '../src/index.js';
import { createHarness, type Harness } from './helpers.js';

let h: Harness;
afterEach(() => h?.close());

const PLAN: FakeTurn = { finalText: '1. do it', usage: { inputTokens: 10, outputTokens: 5 } };
const IMPL: FakeTurn = { files: { 'src/a.ts': 'export const a = 1;\n' }, finalText: 'done', usage: { inputTokens: 10, outputTokens: 5 } };
const PASS: FakeTurn = { finalText: reviewJson('pass') };

/** Runs `at` once when the task first waits for `kind`; resolves with what it returned. */
function atApproval<T>(kind: 'plan' | 'pr', at: (taskId: string) => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    let seen = false;
    h.orchestrator.subscribe((e) => {
      if (e.type !== 'awaiting_approval' || e.kind !== kind || seen) return;
      seen = true;
      setTimeout(() => at(e.taskId).then(resolve, reject), 1);
    });
  });
}

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof AskError ? e.code : `other: ${String(e)}`));

describe('B-102: asking the agent at an approval', () => {
  it('answers at the plan approval without changing state, plan or files; the approval then runs as usual', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS, ask: { finalText: ' Because it is small. ', usage: { inputTokens: 7, outputTokens: 3 } } } } });
    const asked = atApproval('plan', async (id) => {
      const r = await h.orchestrator.ask(id, 'Why this order?');
      const mid = h.tasks.get(id)!;
      const pending = h.orchestrator.pendingApprovals();
      h.orchestrator.approvePlan(id);
      return { r, state: mid.state, plan: mid.plan, pending };
    });
    const task = await h.run({ approvePlan: true });
    const a = await asked;
    expect(a.r).toEqual({ askId: 1, answer: 'Because it is small.' });
    expect(a).toMatchObject({ state: 'AWAITING_PLAN_APPROVAL', plan: '1. do it', pending: [{ taskId: task.id, kind: 'plan' }] });
    expect(task.state).toBe('PR_CREATED');
    // the question and the answer are in the audit log, between the wait and the approval
    const types = h.audit.list({ taskId: task.id }).map((e) => e.type).filter((t) => ['awaiting_approval', 'agent_question', 'agent_answer', 'approval'].includes(t));
    expect(types).toEqual(['awaiting_approval', 'agent_question', 'agent_answer', 'approval']);
    const q = h.audit.list({ taskId: task.id }).find((e) => e.type === 'agent_question')!;
    expect(q).toMatchObject({ actor: 'user', payload: { kind: 'plan', askId: 1, question: 'Why this order?' } });
    // a read-only turn: phase `ask`, empty write scope, no shell; the plan and the question are in the prompt
    const call = h.implementer.calls.find((c) => parsePhaseMarker(c.prompt)?.phase === 'ask')!;
    expect(call.prompt).toContain('## Question\nWhy this order?');
    expect(call.prompt).toContain('## Plan\n1. do it');
    // B-113: the turns of a flow step name the step; an ask turn belongs to no step
    const prompts = h.events.filter((e) => e.type === 'agent_prompt' && e.taskId === task.id).map((e) => (e.type === 'agent_prompt' ? [e.phase, e.step] : []));
    expect(prompts).toEqual([['plan', 'plan'], ['ask', undefined], ['implement', 'implement'], ['review', 'review']]);
    const prompt = h.audit.list({ taskId: task.id }).find((e) => e.type === 'agent_prompt' && (e.payload as { phase: string }).phase === 'ask')!;
    expect(prompt.payload).toMatchObject({ writeScopes: [[]], bash: false });
    // its tokens count toward the task (D-172)
    expect(task.id && h.audit.list({ taskId: task.id }).some((e) => e.type === 'agent_event' && (e.payload as { phase: string; event: { type: string } }).phase === 'ask' && (e.payload as { event: { type: string } }).event.type === 'usage')).toBe(true);
  });

  it('answers at the PR approval too', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } } });
    const asked = atApproval('pr', async (id) => {
      const r = await h.orchestrator.ask(id, 'What did you change?');
      const state = h.tasks.get(id)!.state;
      h.orchestrator.approvePR(id);
      return { r, state };
    });
    const task = await h.run({ approvePR: true });
    const a = await asked;
    expect(a.state).toBe('AWAITING_PR_APPROVAL');
    expect(a.r.answer).toContain('What did you change?');
    expect(task.state).toBe('PR_CREATED');
  });

  it('a turn that changes files gives no answer: the changes are discarded and the approval keeps waiting', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS, ask: { files: { 'sneaky.txt': 'x\n' }, finalText: 'I also fixed it.' } } } });
    const asked = atApproval('plan', async (id) => {
      const c = await code(h.orchestrator.ask(id, 'Can you just do it?'));
      const state = h.tasks.get(id)!.state;
      h.orchestrator.approvePlan(id);
      return { c, state };
    });
    const task = await h.run({ approvePlan: true });
    expect(await asked).toEqual({ c: 'read_only', state: 'AWAITING_PLAN_APPROVAL' });
    expect(task.state).toBe('PR_CREATED');
    const events = h.audit.list({ taskId: task.id });
    expect(events.find((e) => e.type === 'agent_answer_failed')!.payload).toMatchObject({ reason: 'read_only', askId: 1 });
    expect(events.some((e) => e.type === 'agent_answer')).toBe(false);
    expect(events.find((e) => e.type === 'step_guard_failed')!.payload).toMatchObject({ step: 'ask', guard: 'read_only' });
  });

  it('an agent error does not end the task', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS, ask: { error: 'boom' } } } });
    const asked = atApproval('plan', async (id) => {
      const c = await code(h.orchestrator.ask(id, 'Hello?'));
      const state = h.tasks.get(id)!.state;
      h.orchestrator.approvePlan(id);
      return { c, state };
    });
    const task = await h.run({ approvePlan: true });
    expect(await asked).toEqual({ c: 'agent_error', state: 'AWAITING_PLAN_APPROVAL' });
    expect(task.state).toBe('PR_CREATED');
  });

  it('one question at a time, no decision while the agent answers, and a limit per approval', async () => {
    h = createHarness({ provider: { delayMs: 15, phases: { plan: PLAN, implement: IMPL, review: PASS } } });
    const asked = atApproval('plan', async (id) => {
      const first = h.orchestrator.ask(id, 'one');
      const second = await code(h.orchestrator.ask(id, 'two'));
      let decide = '';
      try {
        h.orchestrator.approvePlan(id);
      } catch (e) {
        decide = e instanceof AskError ? e.code : String(e);
      }
      await first;
      for (let i = 2; i <= MAX_QUESTIONS_PER_APPROVAL; i++) await h.orchestrator.ask(id, `q${i}`);
      const over = await code(h.orchestrator.ask(id, 'one too many'));
      const state = h.tasks.get(id)!.state;
      h.orchestrator.approvePlan(id);
      return { second, decide, over, state };
    });
    const task = await h.run({ approvePlan: true });
    expect(await asked).toEqual({ second: 'ask_in_progress', decide: 'ask_in_progress', over: 'limit', state: 'AWAITING_PLAN_APPROVAL' });
    expect(task.state).toBe('PR_CREATED');
  });

  it('refuses when the task is not waiting for an approval', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } } });
    const task = await h.run();
    expect(await code(h.orchestrator.ask(task.id, 'late'))).toBe('not_waiting');
    expect(await code(h.orchestrator.ask('nope', 'x'))).toBe('not_waiting');
  });
});

const FAIL: FakeTurn = { finalText: reviewJson('fail', [{ severity: 'major', message: 'wrong' }]) };
const types = (id: string) => h.audit.list({ taskId: id }).map((e) => e.type);

describe('B-102: asking the agent after the session ended (D-173)', () => {
  it('answers about a FAILED session: state and audit end stay, the prompt says how it ended, the stored session continues', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: FAIL, ask: { finalText: 'The review kept failing.', usage: { inputTokens: 4, outputTokens: 2 } } } } });
    const task = await h.run({ maxIterations: 1 });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'max_iterations' });
    const session = task.implementerSessionId;
    const r = await h.orchestrator.ask(task.id, 'Why did it fail?');
    expect(r).toEqual({ askId: 1, answer: 'The review kept failing.' });
    expect((await h.orchestrator.ask(task.id, 'And now?')).askId).toBe(2);
    expect(h.tasks.get(task.id)).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: task.iteration });
    const after = types(task.id).slice(types(task.id).lastIndexOf('task_finished') + 1).filter((t) => !t.startsWith('agent_event') && t !== 'agent_prompt');
    expect(after).toEqual(['agent_question', 'agent_answer', 'agent_question', 'agent_answer']);
    expect(h.audit.list({ taskId: task.id }).find((e) => e.type === 'agent_question')!.payload).toMatchObject({ kind: 'ended', askId: 1 });
    const call = h.implementer.calls.find((c) => parsePhaseMarker(c.prompt)?.phase === 'ask')!;
    expect(call.prompt).toContain('## How the session ended\nFAILED · max_iterations');
    expect(call.prompt).toContain('## Question\nWhy did it fail?');
    expect(call).toMatchObject({ sessionId: session, writeScopes: [[]], bash: false });
  });

  it('one question at a time, and no resume while the agent answers', async () => {
    h = createHarness({ provider: { delayMs: 15, phases: { plan: PLAN, implement: IMPL, review: FAIL } } });
    const task = await h.run({ maxIterations: 1 });
    const first = h.orchestrator.ask(task.id, 'one');
    expect(await code(h.orchestrator.ask(task.id, 'two'))).toBe('ask_in_progress');
    const resume = await h.orchestrator.resume(task.id, { from: 'IMPLEMENTING', maxIterations: 3 }).then(
      () => 'ok',
      (e: unknown) => (e instanceof ResumeError ? e.code : String(e)),
    );
    expect(resume).toBe('ask_in_progress');
    await first;
    expect(h.tasks.get(task.id)!.state).toBe('FAILED');
  });

  it('a turn that changes files gives no answer and the changes are discarded', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: FAIL, ask: { files: { 'sneaky.txt': 'x\n' }, finalText: 'fixed' } } } });
    const task = await h.run({ maxIterations: 1 });
    expect(await code(h.orchestrator.ask(task.id, 'Just fix it'))).toBe('read_only');
    expect(h.audit.list({ taskId: task.id }).find((e) => e.type === 'agent_answer_failed')!.payload).toMatchObject({ kind: 'ended', reason: 'read_only' });
    expect(h.tasks.get(task.id)!.state).toBe('FAILED');
  });

  it('a stored agent session that is gone: asks once more in a new session', async () => {
    let n = 0;
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: FAIL, ask: (c) => (n++ === 0 && c.sessionId ? { error: 'no such session' } : { finalText: 'fresh' }) } } });
    const task = await h.run({ maxIterations: 1 });
    expect((await h.orchestrator.ask(task.id, 'Why?')).answer).toBe('fresh');
    const asks = h.implementer.calls.filter((c) => parsePhaseMarker(c.prompt)?.phase === 'ask');
    expect(asks.map((c) => c.sessionId !== undefined)).toEqual([true, false]);
  });

  it('refuses: token budget used up, worktree gone, a session that created its PR', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } } });
    const stopped = await h.run({ budgetCap: 1 });
    expect(stopped).toMatchObject({ state: 'STOPPED', endReason: 'budget' });
    expect(await code(h.orchestrator.ask(stopped.id, 'Why?'))).toBe('budget');
    h.tasks.update(stopped.id, { budgetCap: 1_000_000 });
    expect(await code(h.orchestrator.ask(stopped.id, 'Why?'))).toBe('ok');
    rmSync(stopped.worktreePath!, { recursive: true, force: true });
    expect(await code(h.orchestrator.ask(stopped.id, 'Why?'))).toBe('no_worktree');
    const done = await h.run();
    expect(done.state).toBe('PR_CREATED');
    expect(await code(h.orchestrator.ask(done.id, 'late'))).toBe('not_waiting');
  });

  it('counts questions since the session last ended', () => {
    const ev = (...t: string[]) => t.map((type) => ({ type }));
    expect(endedAskCount(ev('agent_question', 'task_finished', 'agent_question', 'agent_question'))).toBe(2);
    expect(endedAskCount(ev('task_finished', 'agent_question', 'task_resumed', 'task_finished'))).toBe(0);
  });
});

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('B-102: asking the coordinator about a proposal (D-174)', () => {
  const epic = (delayMs = 0) => {
    h = createHarness({ provider: { ...fakeScenario('pass'), delayMs }, config: { maxParallel: 3, maxPerProject: 1, coordinatorDebounceMs: 0 } });
    return h.orchestrator.createTask({ projectId: h.project.id, description: 'Epic: add a greeting API with a UI and docs', kind: 'coordinator', approvePlan: true });
  };
  const waiting = (id: string) => until(() => h.tasks.get(id)!.state === 'AWAITING_PLAN_APPROVAL');

  it('answers between turns: the proposal stays open and unchanged, the coordinator keeps waiting, the audit has both', async () => {
    const c = epic();
    await waiting(c.id);
    const [p] = h.proposals.list({ coordinatorTaskId: c.id });
    const r = await h.orchestrator.askProposal(p!.id, 'Why must the UI wait?');
    expect(r).toMatchObject({ askId: 1, taskId: c.id });
    expect(r.answer).toContain('Why must the UI wait?');
    expect((await h.orchestrator.askProposal(p!.id, 'Sure?')).askId).toBe(2);
    expect(h.proposals.get(p!.id)).toEqual(p);
    expect(h.tasks.get(c.id)).toMatchObject({ state: 'AWAITING_PLAN_APPROVAL', iteration: 1 });
    expect(h.proposals.list({ coordinatorTaskId: c.id })).toHaveLength(2); // an answer never stores a proposal
    const q = h.audit.list({ taskId: c.id }).find((e) => e.type === 'agent_question')!;
    expect(q.payload).toMatchObject({ kind: 'proposal', proposalId: p!.id, askId: 1 });
    expect(h.audit.list({ taskId: c.id }).find((e) => e.type === 'agent_answer')!.payload).toMatchObject({ kind: 'proposal', proposalId: p!.id });
    const call = h.implementer.calls.find((x) => x.phase === 'ask')!;
    expect(call).toMatchObject({ writeScopes: [[]], bash: false, sessionId: h.implementer.calls[0]!.sessionId ?? expect.any(String) });
    expect(call.prompt).toContain(`## The proposal being asked about\nproposal ${p!.id} split`);
    expect(call.prompt).toContain('Your rationale: The UI needs the endpoint first.');
    expect(call.prompt).toContain('## Question\nWhy must the UI wait?');
    h.orchestrator.stop(c.id);
    await h.orchestrator.whenIdle();
  });

  it('refused during a turn; one question at a time; no decision while it answers; then the decision goes through', async () => {
    const c = epic(20);
    await until(() => h.implementer.calls.length > 0);
    await until(() => h.proposals.list({ coordinatorTaskId: c.id }).length > 0 || h.tasks.get(c.id)!.state !== 'PLANNING');
    await waiting(c.id);
    const [p, other] = h.proposals.list({ coordinatorTaskId: c.id });
    const first = h.orchestrator.askProposal(p!.id, 'one');
    expect(await code(h.orchestrator.askProposal(other!.id, 'two'))).toBe('ask_in_progress');
    const decide = (fn: () => unknown) => {
      try {
        fn();
        return 'ok';
      } catch (e) {
        return e instanceof ProposalError ? e.code : String(e);
      }
    };
    expect(decide(() => h.orchestrator.approveProposal(p!.id))).toBe('ask_in_progress');
    expect(decide(() => h.orchestrator.rejectProposal(other!.id, 'no'))).toBe('ask_in_progress');
    await first;
    expect(decide(() => h.orchestrator.rejectProposal(other!.id, 'no'))).toBe('ok');
    expect(await code(h.orchestrator.askProposal(other!.id, 'late'))).toBe('not_waiting');
    expect(await code(h.orchestrator.askProposal(9999, 'x'))).toBe('not_found');
    h.orchestrator.stop(c.id);
    await h.orchestrator.whenIdle();
    expect(await code(h.orchestrator.askProposal(p!.id, 'ended'))).toBe('not_waiting');
  });

  it('a question while the coordinator is in a turn is refused coordinator_busy', async () => {
    const c = epic(30);
    await until(() => h.tasks.get(c.id)!.state === 'PLANNING' && h.implementer.calls.length > 0);
    // no proposal exists yet in turn 1, so use the runner check through a stored proposal of this coordinator
    const p = h.proposals.create({ coordinatorTaskId: c.id, kind: 'split', payload: { parts: [] } });
    expect(await code(h.orchestrator.askProposal(p.id, 'now?'))).toBe('coordinator_busy');
    h.orchestrator.stop(c.id);
    await h.orchestrator.whenIdle();
  });

  it('D-175: revise sends the proposal back: rejected with the change, the coordinator runs a turn now and proposes again', async () => {
    const c = epic();
    await waiting(c.id);
    const [p, other] = h.proposals.list({ coordinatorTaskId: c.id });
    const done = h.orchestrator.reviseProposal(p!.id, '  split the UI in two  ');
    expect(done).toMatchObject({ status: 'rejected', decision: { reason: 'split the UI in two', revise: true } });
    await until(() => h.proposals.list({ coordinatorTaskId: c.id }).length === 3);
    await waiting(c.id);
    const all = h.proposals.list({ coordinatorTaskId: c.id });
    expect(all.map((x) => x.status)).toEqual(['rejected', 'open', 'open']);
    expect((all[2]!.payload as { tasks: { key: string }[] }).tasks.map((t) => t.key)).toEqual(['api', 'ui-core', 'ui-filter']);
    expect(h.tasks.get(c.id)).toMatchObject({ state: 'AWAITING_PLAN_APPROVAL', iteration: 2 });
    const turn2 = h.implementer.calls.filter((x) => x.phase === 'coordinate')[1]!;
    expect(turn2.prompt).toContain(`## Changes the user asked for`);
    expect(turn2.prompt).toContain(`- proposal ${p!.id}: split the UI in two`);
    expect(turn2.prompt).toContain(`proposal ${p!.id} split rejected (user's reason: split the UI in two)`);
    expect(h.audit.list({ taskId: c.id }).find((e) => e.type === 'proposal_decided')!.payload).toMatchObject({ action: 'reject', revise: true, reason: 'split the UI in two' });
    // the untouched proposal is still open; an empty change is refused and changes nothing
    expect(h.proposals.get(other!.id)!.status).toBe('open');
    const refused = (fn: () => unknown) => {
      try {
        fn();
        return 'ok';
      } catch (e) {
        return e instanceof ProposalError ? e.code : String(e);
      }
    };
    expect(refused(() => h.orchestrator.reviseProposal(other!.id, '   '))).toBe('invalid_instruction');
    expect(refused(() => h.orchestrator.reviseProposal(p!.id, 'again'))).toBe('not_open');
    h.orchestrator.stop(c.id);
    await h.orchestrator.whenIdle();
    expect(refused(() => h.orchestrator.reviseProposal(9999, 'x'))).toBe('not_found');
  });

  it('D-175: revising the only open proposal does not end the coordinator; at the turn cap it is refused', async () => {
    h = createHarness({ provider: fakeScenario('pass'), config: { maxParallel: 3, maxPerProject: 1, coordinatorDebounceMs: 0, coordinatorMaxTurns: 2 } });
    const c = h.orchestrator.createTask({ projectId: h.project.id, description: 'Epic: greeting', kind: 'coordinator', approvePlan: true });
    await waiting(c.id);
    const [p, other] = h.proposals.list({ coordinatorTaskId: c.id });
    h.orchestrator.rejectProposal(other!.id);
    h.orchestrator.reviseProposal(p!.id, 'three parts'); // nothing open, no session: without the revision it would end
    await until(() => h.proposals.list({ coordinatorTaskId: c.id, status: ['open'] }).length === 1 && h.tasks.get(c.id)!.iteration === 2);
    expect(h.tasks.get(c.id)!.state).not.toBe('STOPPED');
    const [again] = h.proposals.list({ coordinatorTaskId: c.id, status: ['open'] });
    let code2 = '';
    try {
      h.orchestrator.reviseProposal(again!.id, 'once more');
    } catch (e) {
      code2 = e instanceof ProposalError ? e.code : String(e);
    }
    expect(code2).toBe('turn_cap');
    expect(h.proposals.get(again!.id)!.status).toBe('open');
    h.orchestrator.stop(c.id);
    await h.orchestrator.whenIdle();
  });
});

describe('B-102: request changes at the PR approval (D-176)', () => {
  /** Decide each PR approval in turn with `steps`; the last one repeats. */
  const atPr = (steps: ((id: string) => void)[]) => {
    let n = 0;
    h.orchestrator.subscribe((e) => {
      if (e.type !== 'awaiting_approval' || e.kind !== 'pr') return;
      const step = steps[Math.min(n++, steps.length - 1)]!;
      setTimeout(() => step(e.taskId), 1);
    });
  };
  const impl = (n: number): FakeTurn => ({ files: { 'src/a.ts': `export const a = ${n};\n` }, finalText: 'done', usage: { inputTokens: 10, outputTokens: 5 } });

  it('sends the change back: one more implement round with the request, gates and review again, then the PR approval again', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: [impl(1), impl(2)], review: PASS } } });
    atPr([(id) => h.orchestrator.requestPRChanges(id, '  rename a to b  '), (id) => h.orchestrator.approvePR(id)]);
    const task = await h.run({ approvePR: true });
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
    const implCalls = h.implementer.calls.filter((c) => c.phase === 'implement');
    expect(implCalls).toHaveLength(2);
    expect(implCalls[1]!.prompt).toContain('## Changes the user asked for (round 2)');
    expect(implCalls[1]!.prompt).toContain('rename a to b');
    expect(implCalls[1]!.prompt).not.toContain('## Fix these findings');
    expect(implCalls[0]!.prompt).not.toContain('Changes the user asked for');
    expect(h.implementer.calls.filter((c) => c.phase === 'review')).toHaveLength(2);
    const approvals = h.audit.list({ taskId: task.id }).filter((e) => e.type === 'approval').map((e) => e.payload);
    expect(approvals).toMatchObject([
      { kind: 'pr', approved: false, changes: true, comment: 'rename a to b' },
      { kind: 'pr', approved: true },
    ]);
    const states = h.states(task.id);
    expect(states.filter((s) => s === 'AWAITING_PR_APPROVAL')).toHaveLength(2);
    expect(states.at(-1)).toBe('PR_CREATED');
    expect(h.workspace.pullRequests).toHaveLength(1);
  });

  it('the requested round runs even when the iteration cap is used up; a plain reject still stops the task', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: [impl(1), impl(2)], review: PASS } } });
    atPr([(id) => h.orchestrator.requestPRChanges(id, 'one more thing'), (id) => h.orchestrator.rejectPR(id, 'no')]);
    const task = await h.run({ approvePR: true, maxIterations: 1 });
    expect(task).toMatchObject({ state: 'STOPPED', endReason: 'pr_rejected', iteration: 2 });
  });

  it('refused: an empty request, a task that is not waiting for the PR approval', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } } });
    const task = await h.run();
    expect(() => h.orchestrator.requestPRChanges(task.id, 'x')).toThrow(/not waiting/);
    expect(() => h.orchestrator.requestPRChanges(task.id, '   ')).toThrow(/what the agent should change/);
  });
});
