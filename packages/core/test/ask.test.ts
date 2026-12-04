import { afterEach, describe, expect, it } from 'vitest';
import { AskError, MAX_QUESTIONS_PER_APPROVAL, parsePhaseMarker, reviewJson, type FakeTurn } from '../src/index.js';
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
