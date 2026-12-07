/**
 * B-112 (D-183): an agent turn that ends with a temporary provider error (overloaded, 5xx, a dropped connection) is run
 * again after a wait instead of ending the session. An error about the request itself is never retried.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_RETRY_DELAYS_MS, fakeScenario, isTransientAgentError, type FakeTurn, type OrchestratorEvent } from '../src/index.js';
import { createHarness, type Harness } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.orchestrator.shutdown();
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

/** The message of the real failure (session #76 of the user's test). */
const OVERLOADED = 'claude: API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment. If it persists, check https://status.claude.com.';
const pass = fakeScenario('pass').phases!;
const of = <T extends OrchestratorEvent['type']>(x: Harness, type: T, taskId: string) => x.events.filter((e): e is Extract<OrchestratorEvent, { type: T }> => e.type === type && e.taskId === taskId);
const fails = (n: number, then: FakeTurn): FakeTurn[] => [...Array.from({ length: n }, () => ({ events: [{ type: 'message' as const, text: 'working…' }], usage: { inputTokens: 10, outputTokens: 2 }, error: OVERLOADED })), then];

function setup(phases: Record<string, unknown>, delays: number[] = [1, 1]) {
  h = createHarness({ provider: { phases: { ...pass, ...phases } as never }, config: { agentRetryDelaysMs: delays } });
  return h;
}

describe('isTransientAgentError', () => {
  it('server overload, 5xx and dropped connections are temporary', () => {
    for (const m of [
      OVERLOADED,
      'claude: overloaded_error: Overloaded',
      'API Error: 503 Service Unavailable',
      'codex: HTTP 502 Bad Gateway',
      'Internal server error',
      'request failed: read ECONNRESET',
      'TypeError: fetch failed',
      'APIConnectionError: Connection error.',
      'socket hang up',
    ])
      expect([m, isTransientAgentError(m)]).toEqual([m, true]);
  });

  it('an error about the request itself is not: it would fail the same way again', () => {
    for (const m of [
      'model: codex: no access to model `x`',
      'claude: API Error: 400 prompt is too long',
      'claude: API Error: 401 invalid x-api-key',
      'claude: API Error: 429 rate_limit_error',
      'Claude usage limit reached. Your limit will reset at 5pm.',
      'You have exceeded your quota (503 seen upstream)',
      'agent finished without a done event',
      '',
      null,
      undefined,
    ])
      expect([m, isTransientAgentError(m)]).toEqual([m, false]);
  });

  it('the default is three retries over about five minutes', () => {
    expect(DEFAULT_AGENT_RETRY_DELAYS_MS).toEqual([30_000, 90_000, 180_000]);
  });
});

describe('a turn that hits a temporary provider error is run again', () => {
  it('plan turn overloaded once: retried after the wait, the session goes on to its PR', async () => {
    const x = setup({ plan: fails(1, pass.plan as FakeTurn) }, [7, 9]);
    const t = x.orchestrator.createTask({ projectId: x.project.id, description: 'Add hello' });
    await x.orchestrator.whenIdle();
    expect(x.tasks.get(t.id)).toMatchObject({ state: 'PR_CREATED', endReason: null });
    expect(of(x, 'agent_retry', t.id)).toEqual([expect.objectContaining({ role: 'implementer', phase: 'plan', step: 'plan', iteration: 0, attempt: 1, retries: 2, waitMs: 7, error: OVERLOADED })]);
    // The same plan prompt ran twice (a read-only turn gets no note); the failed attempt is still in the audit, with its tokens.
    const plans = of(x, 'agent_prompt', t.id).filter((e) => e.phase === 'plan');
    expect(plans).toHaveLength(2);
    expect(plans[1]!.prompt).toBe(plans[0]!.prompt);
    expect(of(x, 'agent_event', t.id).filter((e) => e.phase === 'plan' && e.event.type === 'error')).toHaveLength(1);
    expect(x.tasks.get(t.id)!.plan).toContain('Add src/hello.txt');
  });

  it('still failing after every retry: FAILED agent_error with the provider message, one attempt per wait plus the first', async () => {
    const x = setup({ plan: { error: OVERLOADED } }, [1, 1, 1]);
    const t = x.orchestrator.createTask({ projectId: x.project.id, description: 'Add hello' });
    await x.orchestrator.whenIdle();
    expect(x.tasks.get(t.id)).toMatchObject({ state: 'FAILED', endReason: 'agent_error', endDetail: OVERLOADED });
    expect(of(x, 'agent_prompt', t.id).filter((e) => e.phase === 'plan')).toHaveLength(4);
    expect(of(x, 'agent_retry', t.id).map((e) => [e.attempt, e.retries])).toEqual([[1, 3], [2, 3], [3, 3]]);
  });

  it('an error that is not temporary, and `agentRetryDelaysMs: []`, are never retried', async () => {
    const x = setup({ plan: { error: 'claude: API Error: 401 invalid x-api-key' } });
    const t = x.orchestrator.createTask({ projectId: x.project.id, description: 'Add hello' });
    await x.orchestrator.whenIdle();
    expect(x.tasks.get(t.id)).toMatchObject({ state: 'FAILED', endReason: 'agent_error' });
    expect(of(x, 'agent_prompt', t.id)).toHaveLength(1);
    expect(of(x, 'agent_retry', t.id)).toEqual([]);
    await x.orchestrator.shutdown();
    x.close();
    const off = setup({ plan: fails(1, pass.plan as FakeTurn) }, []);
    const u = off.orchestrator.createTask({ projectId: off.project.id, description: 'Add hello' });
    await off.orchestrator.whenIdle();
    expect(off.tasks.get(u.id)).toMatchObject({ state: 'FAILED', endReason: 'agent_error', endDetail: OVERLOADED });
    expect(of(off, 'agent_retry', u.id)).toEqual([]);
  });

  it('a writing turn is told that part of the work may already be there; a review turn is retried as it was', async () => {
    const x = setup({ implement: fails(1, pass.implement as FakeTurn), review: fails(1, pass.review as FakeTurn) });
    const t = x.orchestrator.createTask({ projectId: x.project.id, description: 'Add hello' });
    await x.orchestrator.whenIdle();
    expect(x.tasks.get(t.id)).toMatchObject({ state: 'PR_CREATED' });
    expect(of(x, 'agent_retry', t.id).map((e) => [e.role, e.phase, e.iteration])).toEqual([
      ['implementer', 'implement', 1],
      ['reviewer', 'review', 1],
    ]);
    const [first, again] = of(x, 'agent_prompt', t.id).filter((e) => e.phase === 'implement');
    expect(again!.prompt).toBe(`${first!.prompt}\n\nNote: an earlier attempt at this step was cut off by a temporary server error. The worktree may already contain part of the work. Look at what is there first and continue from it; do not start over or undo it.`);
    const reviews = of(x, 'agent_prompt', t.id).filter((e) => e.phase === 'review');
    expect(reviews).toHaveLength(2);
    expect(reviews[1]!.prompt).toBe(reviews[0]!.prompt);
    // One round only: a retried turn is not a new iteration.
    expect(x.tasks.get(t.id)!.iteration).toBe(1);
  });

  it('Stop during the wait ends the session STOPPED at once; no further attempt runs', async () => {
    const x = setup({ plan: { error: OVERLOADED } }, [60_000]);
    const t = x.orchestrator.createTask({ projectId: x.project.id, description: 'Add hello' });
    await until(() => of(x, 'agent_retry', t.id).length === 1);
    const started = Date.now();
    x.orchestrator.stop(t.id);
    await x.orchestrator.whenIdle();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(x.tasks.get(t.id)).toMatchObject({ state: 'STOPPED', endReason: 'user_stop' });
    expect(of(x, 'agent_prompt', t.id)).toHaveLength(1);
  });
});
