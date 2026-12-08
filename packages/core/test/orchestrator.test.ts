import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  END_REASONS,
  FakeProvider,
  GatesConfigError,
  InMemorySkillRegistry,
  MAX_RESUME_NOTE_CHARS,
  Orchestrator,
  ResumeError,
  UnsupportedProviderError,
  implementerProviderError,
  type AgentProvider,
  fakeScenario,
  gateEnvError,
  gateFail,
  gatePass,
  resumedRunMaxIterations,
  reviewJson,
  type FakeTurn,
  type OrchestratorEvent,
  type Skill,
} from '../src/index.js';
import { createHarness, type Harness } from './helpers.js';

let h: Harness;
afterEach(() => h?.close());

const PLAN: FakeTurn = { finalText: '1. do it' };
const IMPL: FakeTurn = { files: { 'src/a.ts': 'export const a = 1;\n' }, finalText: 'done', usage: { inputTokens: 10, outputTokens: 5 } };
const PASS: FakeTurn = { finalText: reviewJson('pass') };
const failReview = (message: string): FakeTurn => ({
  finalText: reviewJson('fail', [{ file: 'src/a.ts', line: 1, severity: 'major', message }]),
});

function ofType<T extends OrchestratorEvent['type']>(events: OrchestratorEvent[], type: T) {
  return events.filter((e) => e.type === type) as Extract<OrchestratorEvent, { type: T }>[];
}

function implementPrompts(h: Harness): string[] {
  return h.implementer.calls.filter((c) => c.phase === 'implement').map((c) => c.prompt);
}

describe('Orchestrator — main branches (M1 done criterion)', () => {
  it('pass: runs straight through to PR_CREATED', async () => {
    h = createHarness({ provider: fakeScenario('pass') });
    const task = await h.run();

    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 1, endReason: null, branch: `aidev/${task.id}` });
    expect(task.prUrl).toContain('compare');
    expect(task.prKind).toBe('compare');
    expect(h.states(task.id)).toEqual(['CREATED', 'PLANNING', 'G_PLAN', 'IMPLEMENTING', 'G1', 'G2', 'REVIEWING', 'G3', 'G4', 'PR_CREATED']);
    expect(readFileSync(join(task.worktreePath!, 'src/hello.txt'), 'utf8')).toBe('hello\n');
    expect(h.workspace.commits).toHaveLength(1);
    expect(h.gates.calls.map((c) => c.stage)).toEqual(['plan', 'g1', 'g2', 'g3', 'g4']);
    expect(h.gates.calls.find((c) => c.stage === 'g4')!.input.diff!.files).toEqual(['src/hello.txt']);

    // Everything is in the audit log and the chain verifies.
    const types = new Set(h.audit.list({ taskId: task.id }).map((e) => e.type));
    for (const t of ['task_created', 'task_state', 'agent_prompt', 'agent_event', 'gate_results', 'commit', 'diff', 'review', 'pr_created', 'task_finished']) {
      expect(types).toContain(t);
    }
    expect(h.audit.verify().ok).toBe(true);
    const finished = ofType(h.events, 'task_finished')[0]!;
    expect(finished.usage.implementer).toEqual({ inputTokens: 420, outputTokens: 190 });
    expect(finished.usage.reviewer).toEqual({ inputTokens: 500, outputTokens: 20 });
    // Emitted events carry the audit id (usable as SSE id).
    expect(h.events.every((e, i) => i === 0 || e.auditId > h.events[i - 1]!.auditId)).toBe(true);
  });

  it('fail → fix → pass: review finding goes back to the implementer', async () => {
    h = createHarness({ provider: fakeScenario('fix-then-pass') });
    const task = await h.run();

    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
    expect(h.states(task.id)).toEqual([
      'CREATED', 'PLANNING', 'G_PLAN',
      'IMPLEMENTING', 'G1', 'G2', 'REVIEWING', 'G3',
      'IMPLEMENTING', 'G1', 'G2', 'VERIFYING_FINDINGS', 'REVIEWING', 'G3', 'G4',
      'PR_CREATED',
    ]);
    const prompts = implementPrompts(h);
    expect(prompts[1]).toContain('Typo: "helo"');
    expect(readFileSync(join(task.worktreePath!, 'src/hello.txt'), 'utf8')).toBe('hello\n');
    expect(h.workspace.commits.map((c) => c.message)).toEqual([
      `aidev(${task.id}): iteration 1`,
      `aidev(${task.id}): iteration 2`,
    ]);
    // FallbackDecider-like fake marks the open finding resolved (D-05).
    expect(h.decider.resolutionCalls).toHaveLength(1);
    // Implementer session is resumed across turns.
    expect(h.implementer.calls.filter((c) => c.phase === 'implement')[1]!.sessionId).toBe('fake-session-1');
  });

  it('fail → fix → pass: gate (G1) findings go back to the implementer', async () => {
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } },
      gates: { stages: { g1: [[gateFail('lint', [{ file: 'src/x.ts', line: 7, message: 'no-unused-vars' }])], [gatePass('lint')]] } },
    });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
    expect(implementPrompts(h)[1]).toMatch(/\(lint\) src\/x\.ts:7 — no-unused-vars/);
    expect(h.states(task.id)).not.toContain('VERIFYING_FINDINGS');
  });

  it('max_iterations exceeded → FAILED', async () => {
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } },
      // Different findings every round so the stuck rule does not fire first.
      gates: { stages: { g2: (_input, n) => [gateFail('test', [{ file: 'a.test.ts', message: `failure kind ${'abc'[n] ?? 'z'}` }])] } },
      config: { maxIterations: 3 },
    });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 3 });
    expect(implementPrompts(h)).toHaveLength(3);
    expect(h.states(task.id).at(-2)).toBe('G2');
  });

  it('stuck loop (same findings twice in a row) → FAILED', async () => {
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL, review: [failReview('Null check missing on line 10'), failReview('null check  MISSING on line 12')] } },
    });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'stuck', iteration: 2 });
    expect(implementPrompts(h)).toHaveLength(2);
  });
});

describe('Orchestrator — other paths', () => {
  it('max_iterations: task setting > gates.yaml loop.max_iterations > default', async () => {
    // A different finding every round so the stuck rule never fires (digits are normalised away, so use letters).
    let n = 0;
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL } },
      gates: { stages: { g1: () => [gateFail('lint', [{ message: `kind ${String.fromCharCode(97 + n++)}` }])] }, loop: { maxIterations: 2 } },
    });
    expect(await h.run()).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 2 });
    expect(await h.run({ maxIterations: 4 })).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 4 });
  });

  it('stuck: a review finding the decider still reports unresolved', async () => {
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL, review: [failReview('bug'), PASS] } },
      decider: { isResolved: () => false },
    });
    const task = await h.run();
    // iteration 1: review fails with "bug"; iteration 2: decider says unresolved → same set → stuck.
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'stuck', iteration: 2 });
    expect(h.reviewer.calls.filter((c) => c.phase === 'review')).toHaveLength(1);
  });

  it('decider "not resolved" returns to the implementer and counts an iteration (D-05)', async () => {
    const twoFindings: FakeTurn = {
      finalText: reviewJson('fail', [
        { file: 'a.ts', severity: 'major', message: 'first problem' },
        { file: 'b.ts', severity: 'major', message: 'second problem' },
      ]),
    };
    let checks = 0;
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL, review: [twoFindings, PASS] } },
      // Iteration 2: "first problem" unresolved, "second problem" resolved. Iteration 3: resolved.
      decider: { isResolved: (f) => f.message !== 'first problem' || ++checks > 1 },
    });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 3 });
    expect(implementPrompts(h)[2]).toContain('first problem');
    expect(implementPrompts(h)[2]).not.toContain('second problem');
    expect(h.reviewer.calls.filter((c) => c.phase === 'review')).toHaveLength(2);
    expect(h.states(task.id).filter((s) => s === 'VERIFYING_FINDINGS')).toHaveLength(2);
  });

  it('gate env_error is retried without counting an iteration (D-03)', async () => {
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } },
      gates: { stages: { g2: [[gateEnvError('test')], [gateEnvError('test')], [gatePass('test')]] } },
    });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 1 });
    expect(ofType(h.events, 'gate_results').filter((e) => e.stage === 'g2').map((e) => e.attempt)).toEqual([1, 2, 3]);
  });

  it('gate env_error persisting after 2 re-runs → FAILED', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL } }, gates: { stages: { g1: [[gateEnvError('lint', 'npm missing')]] } } });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'gate_env_error', iteration: 1 });
    expect(task.endDetail).toContain('npm missing');
    expect(h.gates.calls.filter((c) => c.stage === 'g1')).toHaveLength(3);
  });

  it('review JSON: one retry, then success', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: [{ finalText: 'LGTM!' }, PASS] } } });
    const task = await h.run();
    expect(task.state).toBe('PR_CREATED');
    const reviewCalls = h.reviewer.calls.filter((c) => c.phase === 'review');
    expect(reviewCalls).toHaveLength(2);
    expect(reviewCalls[1]!.prompt).toContain('could not be parsed');
    expect(reviewCalls[1]!.sessionId).toBeDefined();
  });

  it('review JSON: invalid twice → FAILED', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: { finalText: 'not json' } } } });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'review_parse_error' });
    expect(ofType(h.events, 'review').map((e) => e.attempt)).toEqual([1, 2]);
  });

  it('separate reviewer provider is used for REVIEWING', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL } }, reviewer: { phases: { review: PASS } } });
    const task = await h.run();
    expect(task.state).toBe('PR_CREATED');
    expect(h.implementer.calls.map((c) => c.phase)).toEqual(['plan', 'implement']);
    expect(h.reviewer.calls.map((c) => c.phase)).toEqual(['review']);
    const reviewerEvents = h.audit.list({ taskId: task.id }).filter((e) => e.actor === 'codex');
    expect(reviewerEvents.length).toBeGreaterThan(0);
  });

  it('per-task model/effort reach each role; agent_prompt records model; NULL → not passed (B-005)', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL } }, reviewer: { phases: { review: PASS } } });
    const task = await h.run({ implementerModel: 'im', implementerEffort: 'high', reviewerModel: 'rm', reviewerEffort: 'low' });
    expect(task.state).toBe('PR_CREATED');
    expect(h.implementer.calls.map((c) => [c.model, c.effort])).toEqual([['im', 'high'], ['im', 'high']]);
    expect(h.reviewer.calls.map((c) => [c.model, c.effort])).toEqual([['rm', 'low']]);
    const prompts = h.audit.list({ taskId: task.id }).filter((e) => e.type === 'agent_prompt');
    expect(prompts.map((e) => (e.payload as { model?: string }).model)).toEqual(['im', 'im', 'rm']);
  });

  it('task without agent settings passes no model/effort and no model in agent_prompt (B-005)', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL } }, reviewer: { phases: { review: PASS } } });
    const task = await h.run();
    expect([...h.implementer.calls, ...h.reviewer.calls].every((c) => c.model === undefined && c.effort === undefined)).toBe(true);
    const prompts = h.audit.list({ taskId: task.id }).filter((e) => e.type === 'agent_prompt');
    expect(prompts.every((e) => !('model' in (e.payload as object)))).toBe(true);
  });

  it('task_created carries the per-task agent choice only when set (B-007)', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL } }, reviewer: { phases: { review: PASS } } });
    const withAgents = await h.run({ reviewerProvider: 'codex', reviewerModel: 'rm' });
    const created = ofType(h.events, 'task_created').find((e) => e.taskId === withAgents.id)!;
    expect(created.reviewer).toEqual({ provider: 'codex', model: 'rm', effort: null });
    expect('implementer' in created).toBe(false);
  });

  it('persists base_ref, the implementer session id and the gate baseline (B-018)', async () => {
    h = createHarness({ provider: { phases: { plan: { ...PLAN, sessionId: 's-plan' }, implement: { ...IMPL, sessionId: 's-impl' } } }, reviewer: { phases: { review: { ...PASS, sessionId: 'r-1' } } } });
    const init = h.gates.init.bind(h.gates);
    h.gates.init = async (input) => ({ ...(await init(input)), exportBaseline: () => '{"v":1}' });
    const task = await h.run();
    expect(task.state).toBe('PR_CREATED');
    const created = ofType(h.events, 'workspace_created')[0]!;
    expect(task.baseRef).toBe(created.baseRef);
    expect(task.implementerSessionId).toBe('s-impl');
    expect(h.tasks.getGateBaseline(task.id)).toBe('{"v":1}');
    expect(h.gates.inits[0]!.baseline).toBeUndefined();
  });

  it('a gate session without exportBaseline stores no baseline (B-018)', async () => {
    h = createHarness({ provider: fakeScenario('pass') });
    const task = await h.run();
    expect(task.state).toBe('PR_CREATED');
    expect(h.tasks.getGateBaseline(task.id)).toBeNull();
    expect(task.implementerSessionId).toMatch(/^fake-session-/);
  });

  it('agent error event (e.g. quota) → FAILED', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: { error: 'usage limit reached' } } } });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'agent_error', endDetail: 'usage limit reached' });
  });

  it('model-unavailable error (prefix `model:`) → FAILED model_unavailable, detail keeps the model (B-003)', async () => {
    const msg = 'model: codex: Project `proj_TEST` does not have access to model `gpt-5.4`';
    h = createHarness({ provider: { phases: { plan: PLAN, implement: { error: msg } } } });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'model_unavailable', endDetail: msg });
    expect(task.endDetail).toContain('`gpt-5.4`');
  });

  it('agent turn timeout → FAILED (D-18)', async () => {
    h = createHarness({ provider: { phases: { plan: { hang: true } } }, config: { agentTimeoutMs: 30 } });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'agent_timeout' });
  });

  it('G_PLAN failure → FAILED', async () => {
    h = createHarness({ provider: { phases: { plan: { finalText: '   ' } } } });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'plan_gate_failed' });
  });
});

describe('Orchestrator — approvals and stop', () => {
  it('plan rejection re-plans with the comment, then approval continues (D-04)', async () => {
    h = createHarness({ provider: { phases: { plan: [{ finalText: 'plan A' }, { finalText: 'plan B' }], implement: IMPL, review: PASS } } });
    let rejected = false;
    h.orchestrator.subscribe((e) => {
      if (e.type !== 'awaiting_approval' || e.kind !== 'plan') return;
      setTimeout(() => {
        if (!rejected) {
          rejected = true;
          h.orchestrator.rejectPlan(e.taskId, 'Use plan B please');
        } else h.orchestrator.approvePlan(e.taskId);
      }, 1);
    });
    const task = await h.run({ approvePlan: true });
    expect(task).toMatchObject({ state: 'PR_CREATED', plan: 'plan B' });
    expect(h.states(task.id).slice(0, 7)).toEqual([
      'CREATED', 'PLANNING', 'G_PLAN', 'AWAITING_PLAN_APPROVAL', 'PLANNING', 'G_PLAN', 'AWAITING_PLAN_APPROVAL',
    ]);
    expect(h.implementer.calls[1]!.prompt).toContain('Use plan B please');
    expect(h.audit.list({ taskId: task.id }).filter((e) => e.type === 'approval').map((e) => e.actor)).toEqual(['user', 'user']);
  });

  it('PR approval creates the PR; PR rejection → STOPPED (D-04)', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } } });
    const decisions = [true, false];
    h.orchestrator.subscribe((e) => {
      if (e.type === 'awaiting_approval' && e.kind === 'pr') {
        const ok = decisions.shift();
        setTimeout(() => (ok ? h.orchestrator.approvePR(e.taskId) : h.orchestrator.rejectPR(e.taskId, 'not now')), 1);
      }
    });
    const approved = await h.run({ approvePR: true });
    expect(approved.state).toBe('PR_CREATED');
    expect(h.states(approved.id).slice(-2)).toEqual(['AWAITING_PR_APPROVAL', 'PR_CREATED']);

    const rejected = await h.run({ approvePR: true });
    expect(rejected).toMatchObject({ state: 'STOPPED', endReason: 'pr_rejected', endDetail: 'not now' });
    expect(h.workspace.pullRequests).toHaveLength(1);
    expect(existsSync(rejected.worktreePath!)).toBe(true);
  });

  it('approve API rejects calls when nothing is pending', async () => {
    h = createHarness();
    expect(() => h.orchestrator.approvePlan('nope')).toThrow(/not waiting/);
  });

  it('stop while the agent is running → STOPPED', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: { hang: true } } } });
    h.orchestrator.subscribe((e) => {
      if (e.type === 'agent_prompt' && e.phase === 'implement') setTimeout(() => h.orchestrator.stop(e.taskId), 5);
    });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'STOPPED', endReason: 'user_stop' });
  });

  it('stop while waiting for approval → STOPPED', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN } } });
    h.orchestrator.subscribe((e) => {
      if (e.type === 'awaiting_approval') setTimeout(() => h.orchestrator.stop(e.taskId), 1);
    });
    const task = await h.run({ approvePlan: true });
    expect(task).toMatchObject({ state: 'STOPPED', endReason: 'user_stop' });
    expect(h.orchestrator.pendingApproval()).toBeUndefined();
  });
});

describe('Orchestrator — queue, recovery, skills', () => {
  it('runs one task at a time in FIFO order (D-06); queued tasks can be stopped', async () => {
    h = createHarness({ provider: { delayMs: 2, phases: { plan: PLAN, implement: IMPL, review: PASS } } });
    const a = h.orchestrator.createTask({ projectId: h.project.id, description: 'a' });
    const b = h.orchestrator.createTask({ projectId: h.project.id, description: 'b' });
    const c = h.orchestrator.createTask({ projectId: h.project.id, description: 'c' });
    expect(h.tasks.get(b.id)!.state).toBe('CREATED');
    expect(h.orchestrator.stop(c.id)).toBe(true);
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(a.id)!.state).toBe('PR_CREATED');
    expect(h.tasks.get(b.id)!.state).toBe('PR_CREATED');
    expect(h.tasks.get(c.id)).toMatchObject({ state: 'STOPPED', endReason: 'user_stop' });
    expect(ofType(h.events, 'task_finished').filter((e) => e.taskId === c.id)).toMatchObject([{ state: 'STOPPED', reason: 'user_stop' }]);
    const started = ofType(h.events, 'task_state').filter((e) => e.to === 'PLANNING').map((e) => e.taskId);
    expect(started).toEqual([a.id, b.id]);
    const aDone = h.events.findIndex((e) => e.type === 'task_finished' && e.taskId === a.id);
    const bStart = h.events.findIndex((e) => e.type === 'task_state' && e.taskId === b.id && e.to === 'PLANNING');
    expect(aDone).toBeLessThan(bStart);
  });

  it('recover() fails interrupted tasks and re-queues CREATED ones (D-07)', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } } });
    const running = h.tasks.create({ projectId: h.project.id, description: 'was running' });
    h.tasks.update(running.id, { state: 'IMPLEMENTING', iteration: 2 });
    const queued = h.tasks.create({ projectId: h.project.id, description: 'queued' });
    const r = h.orchestrator.recover();
    expect(r).toEqual({ interrupted: [running.id], queued: [queued.id] });
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(running.id)).toMatchObject({ state: 'FAILED', endReason: 'interrupted' });
    expect(ofType(h.events, 'task_finished').filter((e) => e.taskId === running.id)).toMatchObject([{ state: 'FAILED', reason: 'interrupted', iterations: 2 }]);
    expect(h.tasks.get(queued.id)!.state).toBe('PR_CREATED');
  });

  it('Auto skill: decider chooses; skill prompts and extraGates are used', async () => {
    const skills: Skill[] = [
      { name: 'implement-feature', description: 'features', implementPrompt: 'FEATURE MODE', reviewCriteria: 'check features', extraGates: [] },
      {
        name: 'fix-bug',
        description: 'bugs',
        implementPrompt: 'BUG MODE',
        reviewCriteria: 'check regression test',
        extraGates: [{ name: 'regression', run: 'node check.js', timeout: 30 }],
        outputFormat: 'Explain root cause',
      },
    ];
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } }, skills, decider: { chooseSkill: () => 'fix-bug' } });
    const task = await h.run({ description: 'Fix crash on empty input' });
    expect(task).toMatchObject({ state: 'PR_CREATED', skill: null, resolvedSkill: 'fix-bug' });
    expect(h.gates.inits[0]!.extraGates.map((g) => g.name)).toEqual(['regression']);
    const impl = implementPrompts(h)[0]!;
    expect(impl).toContain('BUG MODE');
    expect(impl).toContain('Explain root cause');
    expect(h.reviewer.calls.find((c) => c.phase === 'review')!.prompt).toContain('check regression test');
  });

  it('unknown explicit skill → FAILED', async () => {
    h = createHarness();
    expect(await h.run({ skill: 'nope' })).toMatchObject({ state: 'FAILED', endReason: 'config_error' });
  });
});

describe('Orchestrator — review fixes', () => {
  it('stuck across sources: gate finding then the same review finding', async () => {
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL, review: failReview('Null check missing') } },
      gates: { stages: { g2: [[gateFail('test', [{ file: 'src/a.ts', line: 4, message: 'null check missing' }])], [gatePass('test')]] } },
    });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'stuck', iteration: 2 });
    expect(h.reviewer.calls.filter((c) => c.phase === 'review')).toHaveLength(1);
  });

  it('verdict "fail" without findings does not pass G3 (D-36)', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: [{ finalText: reviewJson('fail') }, PASS] } } });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
    expect(implementPrompts(h)[1]).toContain('reviewer verdict fail without findings');
  });

  it('verdict "fail" with only minor findings passes when thresholds allow', async () => {
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL, review: { finalText: reviewJson('fail', [{ severity: 'minor', message: 'nit' }]) } } },
    });
    expect(await h.run()).toMatchObject({ state: 'PR_CREATED', iteration: 1 });
  });

  it('passes the stop signal to every collaborator and disposes the gate session (D-40)', async () => {
    const skills: Skill[] = [{ name: 's', description: 'd', implementPrompt: '', reviewCriteria: '', extraGates: [] }];
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: [failReview('x'), PASS] } }, skills });
    const task = await h.run();
    expect(task.state).toBe('PR_CREATED');
    expect(h.gates.inits[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(h.gates.calls.every((c) => c.input.signal instanceof AbortSignal)).toBe(true);
    expect(h.workspace.signals.map((s) => s.method)).toEqual(expect.arrayContaining(['create', 'commit', 'diff', 'createPullRequest']));
    expect(h.workspace.signals.every((s) => s.signal instanceof AbortSignal)).toBe(true);
    expect(h.decider.signals.length).toBe(2); // chooseSkill + one finding check
    expect(h.decider.signals.every((s) => s instanceof AbortSignal)).toBe(true);
    expect(h.gates.disposed).toBe(1);
  });

  it('disposes the gate session on FAILED and STOPPED too; worktree is kept', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: { error: 'x' } } } });
    const failed = await h.run();
    expect(failed.state).toBe('FAILED');
    expect(h.gates.disposed).toBe(1);
    h.orchestrator.subscribe((e) => {
      if (e.type === 'agent_prompt' && e.phase === 'plan') h.orchestrator.stop(e.taskId);
    });
    const stopped = await h.run();
    expect(stopped.state).toBe('STOPPED');
    expect(h.gates.disposed).toBe(2);
    expect(existsSync(stopped.worktreePath!)).toBe(true);
  });

  it('unstructured gate failures keep digits for stuck detection (D-37)', async () => {
    const summary = (n: number) => ({ gate: 'test', status: 'fail' as const, summary: `${n} tests failed`, findings: [] });
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } },
      gates: { stages: { g2: [[summary(5)], [summary(4)], [gatePass('test')]] } },
    });
    expect(await h.run()).toMatchObject({ state: 'PR_CREATED', iteration: 3 });
  });

  it('unstructured gate failure with an identical summary twice is still stuck', async () => {
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL } },
      gates: { stages: { g2: [[{ gate: 'test', status: 'fail', summary: '5 tests failed', findings: [] }]] } },
    });
    expect(await h.run()).toMatchObject({ state: 'FAILED', endReason: 'stuck', iteration: 2 });
  });

  it('a synchronous throw from provider.run() → FAILED agent_error', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN } } });
    (h.implementer as { run: unknown }).run = () => {
      throw new Error('cannot spawn agent');
    };
    expect(await h.run()).toMatchObject({ state: 'FAILED', endReason: 'agent_error', endDetail: 'cannot spawn agent' });
  });

  it('Decider errors fall back instead of failing the task (D-38)', async () => {
    const skills: Skill[] = [
      { name: 'first', description: 'a', implementPrompt: 'FIRST', reviewCriteria: '', extraGates: [] },
      { name: 'second', description: 'b', implementPrompt: 'SECOND', reviewCriteria: '', extraGates: [] },
    ];
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL, review: [failReview('x'), PASS] } },
      skills,
      decider: {
        chooseSkill: () => {
          throw new Error('jev down');
        },
        isResolved: () => {
          throw new Error('jev down');
        },
      },
    });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 2, skill: null, resolvedSkill: 'first' });
    const errors = ofType(h.events, 'decider_error');
    expect(errors.map((e) => e.call)).toEqual(['chooseSkill', 'isFindingResolved']);
    expect(h.audit.list({ taskId: task.id }).filter((e) => e.type === 'decider_error')).toHaveLength(2);
  });

  it('an unexpected orchestrator error still ends the task FAILED internal_error', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN } } });
    const update = h.tasks.update.bind(h.tasks);
    let failedWrites = 0;
    h.tasks.update = (id, patch) => {
      if (patch.state === 'G_PLAN') throw new Error('disk full');
      if (patch.state === 'FAILED' && failedWrites++ === 0) throw new Error('disk still full');
      return update(id, patch);
    };
    const task = await h.run();
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'internal_error' });
    expect(task.endDetail).toContain('disk still full');
    expect(ofType(h.events, 'task_finished')).toHaveLength(1);
  });

  it('caps the patch in audit and prompts and fences diffs containing backticks (D-42)', async () => {
    const patch = '+```js\n+' + 'x'.repeat(500);
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } },
      workspace: { diff: () => ({ patch, files: ['a.md'], linesChanged: 2 }) },
      config: { maxPatchChars: 100 },
    });
    const task = await h.run();
    expect(task.state).toBe('PR_CREATED');
    const diffEvent = ofType(h.events, 'diff')[0]!;
    expect(diffEvent.truncated).toBe(true);
    expect(diffEvent.diff.patch.length).toBeLessThan(160);
    const reviewPrompt = h.reviewer.calls.find((c) => c.phase === 'review')!.prompt;
    expect(reviewPrompt).toContain('[truncated');
    expect(reviewPrompt).toContain('````diff');
    expect(reviewPrompt).not.toContain('x'.repeat(200));
  });

  it('stop() is effective right before the PR step', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } } });
    h.orchestrator.subscribe((e) => {
      if (e.type === 'gate_results' && e.stage === 'g4') h.orchestrator.stop(e.taskId);
    });
    expect(await h.run()).toMatchObject({ state: 'STOPPED', endReason: 'user_stop' });
    expect(h.workspace.pullRequests).toHaveLength(0);
  });

  it('stop() returns false once PR creation has begun (D-41)', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } }, workspace: { prDelayMs: 20, prKind: 'pr' } });
    const original = h.workspace.createPullRequest.bind(h.workspace);
    let stopResult: boolean | undefined;
    h.workspace.createPullRequest = (handle, input, opts) => {
      stopResult = h.orchestrator.stop(handle.taskId);
      return original(handle, input, opts);
    };
    const task = await h.run();
    expect(stopResult).toBe(false);
    expect(task).toMatchObject({ state: 'PR_CREATED', prKind: 'pr' });
  });
});

describe('Orchestrator — integration review fixes', () => {
  it('no changes at all → failed round with "no changes were made"; never reviewed (D-84)', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: [{ finalText: 'nothing' }, IMPL], review: PASS } } });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
    expect(implementPrompts(h)[1]).toContain('no changes were made');
    expect(h.gates.calls.filter((c) => c.stage === 'g1')).toHaveLength(1); // gates skipped in round 1
    expect(h.reviewer.calls.filter((c) => c.phase === 'review')).toHaveLength(1);
  });

  it('an agent that never changes anything gets stuck, and no PR is created', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: { finalText: 'nothing' }, review: PASS } } });
    expect(await h.run()).toMatchObject({ state: 'FAILED', endReason: 'stuck', iteration: 2 });
    expect(h.workspace.pullRequests).toHaveLength(0);
  });

  it('files written by gates are restored away and audited (D-85)', async () => {
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } },
      gates: {
        stages: {
          g1: (input) => {
            writeFileSync(join(input.workspace.cwd, 'lcov.info'), 'x');
            writeFileSync(join(input.workspace.cwd, 'src/a.ts'), 'reformatted');
            return [gatePass('lint')];
          },
        },
      },
    });
    const task = await h.run();
    expect(task.state).toBe('PR_CREATED');
    const restored = ofType(h.events, 'workspace_restored');
    expect(restored).toHaveLength(1);
    // G1 passed, so the restore happens once after G2 (D-91).
    expect(restored[0]).toMatchObject({ stage: 'g2', iteration: 1 });
    expect(restored[0]!.discarded.sort()).toEqual(['lcov.info', 'src/a.ts']);
    expect(existsSync(join(task.worktreePath!, 'lcov.info'))).toBe(false);
    expect(readFileSync(join(task.worktreePath!, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect(h.gates.calls.find((c) => c.stage === 'g4')!.input.diff!.files).toEqual(['src/a.ts']);
  });

  it('restores right after G1 when G1 fails (G2 does not run) (D-91)', async () => {
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } },
      gates: {
        stages: {
          g1: (input, n) => {
            writeFileSync(join(input.workspace.cwd, 'out.txt'), 'x');
            return n === 0 ? [gateFail('lint', 'bad')] : [gatePass('lint')];
          },
        },
      },
    });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
    expect(ofType(h.events, 'workspace_restored').map((e) => [e.iteration, e.stage])).toEqual([
      [1, 'g1'],
      [2, 'g2'],
    ]);
  });

  it('shutdown() during the PR step waits for it and the task ends PR_CREATED (D-92)', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } }, workspace: { prDelayMs: 100 } });
    const original = h.workspace.createPullRequest.bind(h.workspace);
    let shutdown: Promise<void> | undefined;
    h.workspace.createPullRequest = (handle, input, opts) => {
      shutdown = h.orchestrator.shutdown();
      return original(handle, input, opts);
    };
    const t = h.orchestrator.createTask({ projectId: h.project.id, description: 'x' });
    await new Promise<void>((r) => {
      const off = h.orchestrator.subscribe((e) => {
        if (e.type === 'task_finished') {
          off();
          r();
        }
      });
    });
    await shutdown;
    expect(h.tasks.get(t.id)).toMatchObject({ state: 'PR_CREATED' });
    expect(h.workspace.signals.find((s) => s.method === 'createPullRequest')!.signal!.aborted).toBe(false);
  });

  it('collaborator failures get specific end reasons (D-87)', async () => {
    expect(END_REASONS).toEqual(expect.arrayContaining(['config_error', 'workspace_error', 'pr_error', 'internal_error']));
    const cases: [string, (hh: Harness) => void, string][] = [
      ['commit', (hh) => (hh.workspace.commit = async () => { throw new Error('index.lock exists'); }), 'workspace_error'],
      ['restore', (hh) => (hh.workspace.restore = async () => { throw new Error('reset failed'); }), 'workspace_error'],
      ['create', (hh) => (hh.workspace.create = async () => { throw new Error('worktree add failed'); }), 'workspace_error'],
      ['pr', (hh) => (hh.workspace.createPullRequest = async () => { throw new Error('push rejected'); }), 'pr_error'],
      ['gates config', (hh) => (hh.gates.init = async () => { throw new GatesConfigError('bad yaml'); }), 'config_error'],
      ['gates other', (hh) => (hh.gates.init = async () => { throw new Error('boom'); }), 'internal_error'],
    ];
    for (const [name, patch, reason] of cases) {
      h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } } });
      patch(h);
      const task = await h.run();
      expect(task, name).toMatchObject({ state: 'FAILED', endReason: reason });
      h.close();
    }
    h = createHarness();
  });

  it('shutdown(): aborts the running task without a terminal state and starts nothing new (D-86)', async () => {
    h = createHarness({ provider: { phases: { plan: { hang: true } } } });
    const a = h.orchestrator.createTask({ projectId: h.project.id, description: 'a' });
    const b = h.orchestrator.createTask({ projectId: h.project.id, description: 'b' });
    await new Promise<void>((res) => {
      const off = h.orchestrator.subscribe((e) => {
        if (e.type === 'agent_prompt') {
          off();
          res();
        }
      });
    });
    await h.orchestrator.shutdown();
    expect(h.tasks.get(a.id)!.state).toBe('PLANNING');
    expect(h.tasks.get(b.id)!.state).toBe('CREATED');
    expect(ofType(h.events, 'task_finished')).toHaveLength(0);
    expect(h.gates.disposed).toBe(1);
    const c = h.orchestrator.createTask({ projectId: h.project.id, description: 'c' });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.tasks.get(c.id)!.state).toBe('CREATED');
    await h.orchestrator.whenIdle();
  });
});

describe('Orchestrator — provider per task (B-006)', () => {
  const vendorFakes = () => ({
    claudeImpl: new FakeProvider({ id: 'claude', phases: { plan: PLAN, implement: IMPL } }),
    claudeRev: new FakeProvider({ id: 'claude', phases: { review: PASS } }),
    codexRev: new FakeProvider({ id: 'codex', phases: { review: PASS } }),
  });

  it('two tasks in a row with different reviewers use the right provider; audit actor = vendor (D-95)', async () => {
    const f = vendorFakes();
    const asked: [string, string | undefined][] = [];
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL } },
      reviewer: { phases: { review: PASS } },
      resolveProvider: (role, id) => {
        asked.push([role, id]);
        if (role === 'implementer') return f.claudeImpl;
        return id === 'claude' ? f.claudeRev : f.codexRev;
      },
    });
    const a = await h.run({ reviewerProvider: 'claude' });
    const b = await h.run({ reviewerProvider: 'codex' });
    const c = await h.run();
    expect([a.state, b.state, c.state]).toEqual(['PR_CREATED', 'PR_CREATED', 'PR_CREATED']);
    // Resolved once per role per run, with the task's own choice (undefined = default).
    expect(asked).toEqual([
      ['implementer', undefined], ['reviewer', 'claude'],
      ['implementer', undefined], ['reviewer', 'codex'],
      ['implementer', undefined], ['reviewer', undefined],
    ]);
    expect(f.claudeRev.calls.map((x) => x.phase)).toEqual(['review']);
    expect(f.codexRev.calls.map((x) => x.phase)).toEqual(['review', 'review']);
    expect(f.claudeImpl.calls.map((x) => x.phase)).toEqual(['plan', 'implement', 'plan', 'implement', 'plan', 'implement']);
    // The fixed deps are not used once a resolver is given.
    expect(h.implementer.calls).toHaveLength(0);
    expect(h.reviewer.calls).toHaveLength(0);

    const reviewActors = (taskId: string) =>
      h.audit.list({ taskId }).filter((e) => (e.payload as { role?: string }).role === 'reviewer').map((e) => [e.actor, (e.payload as { providerId?: string }).providerId]);
    expect(new Set(reviewActors(a.id).map((x) => x.join('/')))).toEqual(new Set(['claude/claude']));
    expect(new Set(reviewActors(b.id).map((x) => x.join('/')))).toEqual(new Set(['codex/codex']));
    // Claude implementer and Claude reviewer both record actor claude; role tells them apart.
    const implActors = h.audit.list({ taskId: a.id }).filter((e) => (e.payload as { role?: string }).role === 'implementer').map((e) => e.actor);
    expect(new Set(implActors)).toEqual(new Set(['claude']));
    const review = ofType(h.events, 'review').filter((e) => e.taskId === a.id)[0]!;
    expect(review.providerId).toBe('claude');
    expect(h.audit.verify().ok).toBe(true);
  });

  it('a review retry stays on the same resolved reviewer (resumes its own session)', async () => {
    const claudeImpl = new FakeProvider({ id: 'claude', phases: { plan: PLAN, implement: IMPL } });
    const rev = new FakeProvider({ id: 'claude', phases: { review: [{ finalText: 'not json', sessionId: 'rev-1' }, PASS] } });
    let n = 0;
    h = createHarness({ resolveProvider: (role) => (n++, role === 'implementer' ? claudeImpl : rev) });
    const task = await h.run({ reviewerProvider: 'claude' });
    expect(task.state).toBe('PR_CREATED');
    expect(n).toBe(2);
    expect(rev.calls.map((c) => c.sessionId)).toEqual([undefined, 'rev-1']);
  });

  it('implementer other than claude → FAILED agent_error with a clear message, before any prompt (Q15)', async () => {
    expect(implementerProviderError('claude')).toBeUndefined();
    expect(implementerProviderError(null)).toBeUndefined();
    expect(implementerProviderError(undefined)).toBeUndefined();
    expect(implementerProviderError('codex')).toMatch(/implementer provider "codex" is not supported: only claude can implement/);
    let resolved = 0;
    const p: AgentProvider = new FakeProvider({ id: 'claude', phases: { plan: PLAN, implement: IMPL } });
    for (const resolveProvider of [undefined, () => (resolved++, p)]) {
      h?.close();
      h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } }, ...(resolveProvider ? { resolveProvider } : {}) });
      const task = await h.run({ implementerProvider: 'codex' });
      expect(task).toMatchObject({ state: 'FAILED', endReason: 'agent_error', endDetail: implementerProviderError('codex') });
      expect(h.implementer.calls).toHaveLength(0);
      expect(h.audit.list({ taskId: task.id }).some((e) => e.type === 'agent_prompt')).toBe(false);
    }
    expect(resolved).toBe(0);
  });

  it('a resolver error (unknown provider) ends the task FAILED agent_error with its message', async () => {
    const claudeImpl = new FakeProvider({ id: 'claude', phases: { plan: PLAN, implement: IMPL } });
    h = createHarness({
      resolveProvider: (role, id) => {
        if (role === 'implementer') return claudeImpl;
        throw new UnsupportedProviderError(role, id ?? '', `unknown reviewer provider "${id}"`);
      },
    });
    const task = await h.run({ reviewerProvider: 'copilot' });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'agent_error', endDetail: 'unknown reviewer provider "copilot"' });
    expect(claudeImpl.calls.map((c) => c.phase)).toEqual(['plan', 'implement']);
  });
});

describe('Orchestrator — resume from REVIEWING (B-019)', () => {
  const UNAVAILABLE = 'model: codex: Project `proj_TEST` does not have access to model `gpt-5.4`';
  const G1_OK = [[gatePass('integrity'), gatePass('lint')]];

  /** Harness whose gate sessions export a baseline and whose G1 reports a passed integrity gate (like the real runner). */
  function resumable(opts: Parameters<typeof createHarness>[0] = {}): Harness {
    const harness = createHarness({ ...opts, gates: { ...opts.gates, stages: { g1: G1_OK, ...opts.gates?.stages } } });
    const init = harness.gates.init.bind(harness.gates);
    harness.gates.init = async (input) => ({ ...(await init(input)), exportBaseline: () => '{"v":"start"}' });
    return harness;
  }

  async function resumeAndWait(taskId: string, opts: Parameters<Harness['orchestrator']['resume']>[1] = { from: 'REVIEWING' }) {
    await h.orchestrator.resume(taskId, opts);
    await h.orchestrator.whenIdle();
    return h.tasks.get(taskId)!;
  }

  /** Audit entries from the task_resumed event of `taskId` on. */
  function afterResume(taskId: string) {
    const all = h.audit.list({ taskId });
    const i = all.findIndex((e) => e.type === 'task_resumed');
    expect(i).toBeGreaterThan(0);
    return all.slice(i);
  }

  async function expectCode(fn: () => unknown, code: string): Promise<void> {
    try {
      await fn();
    } catch (e) {
      expect(e).toBeInstanceOf(ResumeError);
      expect((e as ResumeError).code).toBe(code);
      return;
    }
    throw new Error(`expected ResumeError ${code}`);
  }

  it('review fails model_unavailable → resume with another reviewer → PR_CREATED without re-planning or re-implementing', async () => {
    const claudeImpl = new FakeProvider({ id: 'claude', phases: { plan: PLAN, implement: { ...IMPL, sessionId: 's-impl' } } });
    const codexRev = new FakeProvider({ id: 'codex', phases: { review: { error: UNAVAILABLE } } });
    const claudeRev = new FakeProvider({ id: 'claude', phases: { review: PASS } });
    h = resumable({ resolveProvider: (role, id) => (role === 'implementer' ? claudeImpl : id === 'claude' ? claudeRev : codexRev) });
    const failed = await h.run({ reviewerProvider: 'codex', reviewerModel: 'gpt-5.4' });
    expect(failed).toMatchObject({ state: 'FAILED', endReason: 'model_unavailable', iteration: 1 });
    expect(h.orchestrator.resumeCheck(failed.id, 'REVIEWING')).toBeNull();

    const task = await resumeAndWait(failed.id, { from: 'REVIEWING', reviewer: { provider: 'claude' } });
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 1, endReason: null, endDetail: null });
    // The override is stored; a new provider does not inherit the old provider's model.
    expect(task).toMatchObject({ reviewerProvider: 'claude', reviewerModel: null, reviewerEffort: null });
    expect(claudeRev.calls.map((c) => [c.phase, c.model, c.sessionId])).toEqual([['review', undefined, undefined]]);
    expect(claudeImpl.calls.map((c) => c.phase)).toEqual(['plan', 'implement']);
    expect(h.workspace.commits).toHaveLength(1);
    expect(h.workspace.pullRequests).toHaveLength(1);

    const after = afterResume(task.id);
    expect(after[0]).toMatchObject({
      actor: 'user',
      payload: { from: 'FAILED', to: 'REVIEWING', by: 'user', iteration: 1, previousEnd: { reason: 'model_unavailable', detail: UNAVAILABLE }, reviewer: { provider: 'claude' } },
    });
    expect(after.filter((e) => e.type === 'agent_prompt').map((e) => (e.payload as { phase: string }).phase)).toEqual(['review']);
    expect(after.some((e) => e.type === 'commit')).toBe(false);
    const states = after.filter((e) => e.type === 'task_state').map((e) => (e.payload as { to: string }).to);
    expect(states).toEqual(['REVIEWING', 'G3', 'G4', 'PR_CREATED']);
    expect(after.filter((e) => e.type === 'gate_results').map((e) => (e.payload as { stage: string }).stage)).toEqual(['g3', 'g4']);
    expect(after.at(-1)).toMatchObject({ type: 'task_finished', payload: { state: 'PR_CREATED', iterations: 1 } });
    // Gates were re-initialised with the task-start baseline, which was not replaced.
    expect(h.gates.inits.map((i) => i.baseline)).toEqual([undefined, '{"v":"start"}']);
    expect(h.tasks.getGateBaseline(task.id)).toBe('{"v":"start"}');
    expect(h.workspace.signals.filter((s) => s.method === 'open')).toHaveLength(1);
    expect(h.audit.verify().ok).toBe(true);
  });

  it('a resumed review that fails continues the loop: iteration counts on, the implementer gets a new session', async () => {
    h = resumable({
      provider: { phases: { plan: PLAN, implement: [{ ...IMPL, sessionId: 's-old' }, { files: { 'src/a.ts': 'export const a = 2;\n' }, finalText: 'fixed' }] } },
      reviewer: { phases: { review: [{ error: UNAVAILABLE }, failReview('a must be 2'), PASS] } },
    });
    const failed = await h.run();
    expect(failed).toMatchObject({ state: 'FAILED', endReason: 'model_unavailable', implementerSessionId: 's-old' });
    const task = await resumeAndWait(failed.id);
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
    const implCalls = h.implementer.calls.filter((c) => c.phase === 'implement');
    expect(implCalls.map((c) => c.iteration)).toEqual([1, 2]);
    expect(implCalls[1]!.sessionId).toBeUndefined();
    expect(implCalls[1]!.prompt).toContain('a must be 2');
    // Round 2 runs the full gate sequence again.
    const stages = afterResume(task.id).filter((e) => e.type === 'gate_results').map((e) => (e.payload as { stage: string }).stage);
    expect(stages).toEqual(['g3', 'g1', 'g2', 'g3', 'g4']);
  });

  it('max_iterations keeps counting across a resume', async () => {
    h = resumable({
      provider: { phases: { plan: PLAN, implement: IMPL } },
      reviewer: { phases: { review: [{ error: UNAVAILABLE }, failReview('nope')] } },
    });
    const failed = await h.run({ maxIterations: 1 });
    const task = await resumeAndWait(failed.id);
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 1 });
    expect(h.implementer.calls.filter((c) => c.phase === 'implement')).toHaveLength(1);
  });

  it('a reviewer left to the default keeps the vendor that ran, even if the default changed (B-006 note)', async () => {
    const claudeImpl = new FakeProvider({ id: 'claude', phases: { plan: PLAN, implement: IMPL } });
    const codexRev = new FakeProvider({ id: 'codex', phases: { review: [{ error: UNAVAILABLE }, PASS] } });
    const claudeRev = new FakeProvider({ id: 'claude', phases: { review: PASS } });
    let defaultReviewer = 'codex';
    const asked: (string | undefined)[] = [];
    h = resumable({
      resolveProvider: (role, id) => {
        if (role === 'implementer') return claudeImpl;
        asked.push(id);
        return (id ?? defaultReviewer) === 'claude' ? claudeRev : codexRev;
      },
    });
    const failed = await h.run();
    defaultReviewer = 'claude';
    const task = await resumeAndWait(failed.id);
    expect(task.state).toBe('PR_CREATED');
    expect(asked).toEqual([undefined, 'codex']);
    expect(claudeRev.calls).toHaveLength(0);
    expect(codexRev.calls).toHaveLength(2);
    // Pinned in memory only: the task still has no reviewer of its own.
    expect(task.reviewerProvider).toBeNull();
  });

  it('refuses with a ResumeError code for every blocker, without touching the task', async () => {
    h = resumable({ provider: fakeScenario('pass') });
    const done = await h.run();
    await expectCode(() => h.orchestrator.resume(done.id, { from: 'REVIEWING' }), 'not_resumable_state');
    await expectCode(() => h.orchestrator.resume('nope', { from: 'REVIEWING' }), 'not_found');
    h.close();

    // No stored baseline (gate session without exportBaseline).
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: { error: UNAVAILABLE } } }, gates: { stages: { g1: G1_OK } } });
    const noBaseline = await h.run();
    expect(noBaseline.endReason).toBe('model_unavailable');
    await expectCode(() => h.orchestrator.resume(noBaseline.id, { from: 'REVIEWING' }), 'no_baseline');
    h.close();

    h = resumable({ provider: { phases: { plan: PLAN, implement: IMPL, review: { error: UNAVAILABLE } } } });
    const t = await h.run();
    await expectCode(() => h.orchestrator.resume(t.id, { from: 'G1' as never }), 'unsupported');
    rmSync(t.worktreePath!, { recursive: true, force: true });
    expect(h.orchestrator.resumeCheck(t.id, 'REVIEWING')).toBe('no_worktree');
    await expectCode(() => h.orchestrator.resume(t.id, { from: 'REVIEWING' }), 'no_worktree');
    expect(h.tasks.get(t.id)).toMatchObject({ state: 'FAILED', endReason: 'model_unavailable' });
    expect(h.audit.list({ taskId: t.id }).some((e) => e.type === 'task_resumed')).toBe(false);
    h.close();

    // Integrity env_error in the last G1 → unverified (IMPLEMENTING only); integrity fail → refused.
    h = resumable({ provider: fakeScenario('pass'), gates: { stages: { g1: [[gateEnvError('integrity')]] } } });
    const env = await h.run();
    expect(env.endReason).toBe('gate_env_error');
    await expectCode(() => h.orchestrator.resume(env.id, { from: 'REVIEWING' }), 'integrity_unverified');
    h.close();
    h = resumable({ provider: fakeScenario('pass'), gates: { stages: { g1: [[gateFail('integrity', 'test deleted')]] } } });
    const integ = await h.run({ maxIterations: 1 });
    expect(integ.endReason).toBe('max_iterations');
    await expectCode(() => h.orchestrator.resume(integ.id, { from: 'REVIEWING' }), 'integrity_failed');
    h.close();

    // G2 failed in the last round → the review would follow gates that did not pass.
    h = resumable({ provider: fakeScenario('pass'), gates: { stages: { g2: [[gateFail('test', 'red')]] } } });
    const g2 = await h.run({ maxIterations: 1 });
    await expectCode(() => h.orchestrator.resume(g2.id, { from: 'REVIEWING' }), 'gates_not_passed');
    h.close();

    // An unknown reviewer override is refused up front.
    const claudeImpl = new FakeProvider({ id: 'claude', phases: { plan: PLAN, implement: IMPL } });
    const codexRev = new FakeProvider({ id: 'codex', phases: { review: { error: UNAVAILABLE } } });
    h = resumable({
      resolveProvider: (role, id) => {
        if (role === 'implementer') return claudeImpl;
        if (id && id !== 'codex') throw new UnsupportedProviderError(role, id);
        return codexRev;
      },
    });
    const bad = await h.run();
    await expectCode(() => h.orchestrator.resume(bad.id, { from: 'REVIEWING', reviewer: { provider: 'copilot' } }), 'invalid_reviewer');
    expect(h.tasks.get(bad.id)!.reviewerProvider).toBeNull();
  });

  it('review fixes: HEAD moved off the gated commit → head_changed; an empty branch → empty_diff', async () => {
    let empty = false;
    h = resumable({
      provider: { phases: { plan: PLAN, implement: IMPL, review: { error: UNAVAILABLE } } },
      workspace: { diff: () => (empty ? { patch: '', files: [], linesChanged: 0 } : { patch: '+x', files: ['src/a.ts'], linesChanged: 1 }) },
    });
    const t = await h.run();
    h.workspace.headOverride.set(t.id, 'sha-made-outside-aidev');
    await expectCode(() => h.orchestrator.resume(t.id, { from: 'REVIEWING' }), 'head_changed');
    h.workspace.headOverride.delete(t.id);
    empty = true;
    await expectCode(() => h.orchestrator.resume(t.id, { from: 'REVIEWING' }), 'empty_diff');
    expect(h.tasks.get(t.id)).toMatchObject({ state: 'FAILED', endReason: 'model_unavailable' });
    expect(h.audit.list({ taskId: t.id }).some((e) => e.type === 'task_resumed')).toBe(false);
  });

  it('review fixes: the task ended in VERIFYING_FINDINGS → REVIEWING refused (verifying_findings)', async () => {
    h = resumable({
      provider: { phases: { plan: PLAN, implement: [IMPL, { files: { 'src/a.ts': 'export const a = 2;\n' } }] } },
      reviewer: { phases: { review: failReview('a must be 2') } },
      // The user stops the task while the open review finding is being checked.
      decider: { isResolved: () => (h.orchestrator.stop(h.orchestrator.runningTaskId()!), false) },
    });
    const t = await h.run();
    expect(h.tasks.get(t.id)).toMatchObject({ state: 'STOPPED', iteration: 2 });
    expect(h.orchestrator.resumeCheck(t.id, 'REVIEWING')).toBe('verifying_findings');
    expect(h.orchestrator.resumeCheck(t.id, 'IMPLEMENTING')).toBeNull();
  });

  it('review fixes: a reviewer override with the same provider keeps the model unless given', async () => {
    const claudeImpl = new FakeProvider({ id: 'claude', phases: { plan: PLAN, implement: IMPL } });
    const codexRev = new FakeProvider({ id: 'codex', phases: { review: [{ error: 'agent hiccup' }, PASS] } });
    h = resumable({ resolveProvider: (role) => (role === 'implementer' ? claudeImpl : codexRev) });
    const failed = await h.run({ reviewerProvider: 'codex', reviewerModel: 'gpt-x', reviewerEffort: 'high' });
    expect(failed.endReason).toBe('agent_error');
    const task = await resumeAndWait(failed.id, { from: 'REVIEWING', reviewer: { provider: 'codex' } });
    expect(task).toMatchObject({ state: 'PR_CREATED', reviewerProvider: 'codex', reviewerModel: 'gpt-x', reviewerEffort: 'high' });
    expect(codexRev.calls.map((c) => c.model)).toEqual(['gpt-x', 'gpt-x']);
  });

  it('a queued resume waits for the running task; stopping it leaves the task as it was', async () => {
    h = resumable({ provider: { phases: { plan: [PLAN, { hang: true }], implement: IMPL, review: { error: UNAVAILABLE } } } });
    const failed = await h.run();
    const other = h.orchestrator.createTask({ projectId: h.project.id, description: 'other' });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.orchestrator.runningTaskId()).toBe(other.id);
    await h.orchestrator.resume(failed.id, { from: 'REVIEWING' });
    expect(h.orchestrator.queuedTaskIds()).toEqual([failed.id]);
    expect(h.orchestrator.resumeCheck(failed.id, 'REVIEWING')).toBe('not_resumable_state');
    await expectCode(() => h.orchestrator.resume(failed.id, { from: 'REVIEWING' }), 'not_resumable_state');
    expect(h.orchestrator.stop(failed.id)).toBe(true);
    expect(h.tasks.get(failed.id)).toMatchObject({ state: 'FAILED', endReason: 'model_unavailable' });
    h.orchestrator.stop(other.id);
    await h.orchestrator.whenIdle();
    expect(h.audit.list({ taskId: failed.id }).some((e) => e.type === 'task_resumed')).toBe(false);
    expect(h.tasks.get(other.id)!.state).toBe('STOPPED');
  });

  it('a task STOPPED at PR approval can be resumed; recover() never resumes anything (D-07)', async () => {
    h = resumable({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } } });
    const t = h.orchestrator.createTask({ projectId: h.project.id, description: 'x', approvePR: true });
    await new Promise((r) => setTimeout(r, 30));
    h.orchestrator.rejectPR(t.id, 'not yet');
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(t.id)).toMatchObject({ state: 'STOPPED', endReason: 'pr_rejected' });
    expect(h.orchestrator.recover()).toEqual({ interrupted: [], queued: [] });
    const resumed = await h.orchestrator.resume(t.id, { from: 'REVIEWING' });
    expect(resumed.state).toBe('STOPPED'); // queued; the state changes when the run starts
    await new Promise((r) => setTimeout(r, 30));
    expect(h.orchestrator.pendingApproval()).toEqual({ taskId: t.id, kind: 'pr' });
    h.orchestrator.approvePR(t.id);
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(t.id)).toMatchObject({ state: 'PR_CREATED', iteration: 1 });
  });

  // ---------------------------------------------------------------- resume from IMPLEMENTING (B-020)

  const implCalls = () => h.implementer.calls.filter((c) => c.phase === 'implement');
  const impl = (n: number) => ({ files: { 'src/a.ts': `export const a = ${n};\n` }, finalText: `round ${n}` });

  it('B-020: a stuck task resumes into IMPLEMENTING with a note: prompt has the note and the old findings, no double IMPLEMENTING move', async () => {
    h = resumable({
      provider: { phases: { plan: PLAN, implement: [IMPL, impl(2), impl(3), impl(4)] } },
      // Round 3 repeats the findings of rounds 1-2: it is not compared with the round before the resume.
      reviewer: { phases: { review: [failReview('a must be 2'), failReview('a must be 2'), failReview('a must be 2'), PASS] } },
    });
    const stuck = await h.run();
    expect(stuck).toMatchObject({ state: 'FAILED', endReason: 'stuck', iteration: 2 });
    expect(h.orchestrator.resumeCheck(stuck.id, 'IMPLEMENTING')).toBeNull();

    const note = 'Use the helper in src/util.ts. api_key=sk-verysecretvalue123';
    const task = await resumeAndWait(stuck.id, { from: 'IMPLEMENTING', note });
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 4, endReason: null });
    const calls = implCalls();
    expect(calls.map((c) => c.iteration)).toEqual([1, 2, 3, 4]);
    expect(calls[2]!.prompt).toContain('## User guidance');
    expect(calls[2]!.prompt).toContain('Use the helper in src/util.ts.');
    expect(calls[2]!.prompt).not.toContain('sk-verysecretvalue123');
    expect(calls[2]!.prompt).toContain('a must be 2');
    expect(calls[2]!.sessionId).toBeUndefined();
    // Only the first round after the resume gets the note.
    expect(calls[3]!.prompt).not.toContain('User guidance');
    expect(calls[1]!.prompt).not.toContain('User guidance');

    const after = afterResume(task.id);
    expect(after[0]).toMatchObject({
      type: 'task_resumed',
      payload: { from: 'FAILED', to: 'IMPLEMENTING', iteration: 2, previousEnd: { reason: 'stuck' }, note: expect.stringContaining('[REDACTED]') },
    });
    const moves = after.filter((e) => e.type === 'task_state').map((e) => e.payload as { from: string; to: string });
    expect(moves[0]).toMatchObject({ from: 'FAILED', to: 'IMPLEMENTING' });
    expect(moves.filter((m) => m.from === 'IMPLEMENTING' && m.to === 'IMPLEMENTING')).toEqual([]);
    expect(moves.slice(0, 3).map((m) => m.to)).toEqual(['IMPLEMENTING', 'G1', 'G2']);
    expect(h.workspace.pullRequests).toHaveLength(1);
    expect(h.audit.verify().ok).toBe(true);
  });

  it('B-080: a task that failed in planning (no plan) cannot be resumed into IMPLEMENTING', async () => {
    h = resumable({ provider: { phases: { plan: { error: UNAVAILABLE }, implement: IMPL } } });
    const failed = await h.run();
    expect(failed).toMatchObject({ state: 'FAILED', plan: null, iteration: 0 });
    expect(h.orchestrator.resumeCheck(failed.id, 'IMPLEMENTING')).toBe('no_plan');
    await expectCode(() => h.orchestrator.resume(failed.id, { from: 'IMPLEMENTING' }), 'no_plan');
  });

  it('B-020: gate findings of the last round are restored (and a G2 failure does not block IMPLEMENTING)', async () => {
    h = resumable({
      provider: { phases: { plan: PLAN, implement: [IMPL, impl(2)] } },
      reviewer: { phases: { review: PASS } },
      gates: { stages: { g2: [[gateFail('test', 'red bar in a.test')], [gatePass('test')]] } },
    });
    const failed = await h.run({ maxIterations: 1 });
    expect(failed).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 1 });
    // REVIEWING-only blocker (gates_not_passed) does not apply to IMPLEMENTING.
    expect(h.orchestrator.resumeCheck(failed.id, 'REVIEWING')).toBe('gates_not_passed');
    expect(h.orchestrator.resumeCheck(failed.id, 'IMPLEMENTING')).toBeNull();
    const task = await resumeAndWait(failed.id, { from: 'IMPLEMENTING' });
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
    expect(implCalls()[1]!.prompt).toContain('red bar in a.test');
    expect(implCalls()[1]!.prompt).not.toContain('User guidance');
  });

  it('B-020: review findings of the last failed round are restored, and checked again before the next review', async () => {
    h = resumable({
      provider: { phases: { plan: PLAN, implement: [IMPL, impl(2)] } },
      reviewer: { phases: { review: [failReview('a must be 2'), PASS] } },
    });
    const failed = await h.run({ maxIterations: 1 });
    expect(failed.endReason).toBe('max_iterations');
    const task = await resumeAndWait(failed.id, { from: 'IMPLEMENTING' });
    expect(task.state).toBe('PR_CREATED');
    expect(implCalls()[1]!.prompt).toContain('a must be 2');
    expect(afterResume(task.id).some((e) => e.type === 'finding_check')).toBe(true);
  });

  it('B-020: max_iterations keeps counting; an exhausted cap grants one more round, or a new cap can be given', async () => {
    const failing = () =>
      resumable({
        provider: { phases: { plan: PLAN, implement: [IMPL, impl(2), impl(3), impl(4)] } },
        reviewer: { phases: { review: [failReview('first'), failReview('second'), failReview('third'), failReview('fourth')] } },
      });
    h = failing();
    const failed = await h.run({ maxIterations: 1 });
    expect(failed).toMatchObject({ endReason: 'max_iterations', iteration: 1 });
    const one = await resumeAndWait(failed.id, { from: 'IMPLEMENTING' });
    expect(one).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 2, maxIterations: 1 });
    h.close();

    h = failing();
    const f2 = await h.run({ maxIterations: 1 });
    await expectCode(() => h.orchestrator.resume(f2.id, { from: 'IMPLEMENTING', maxIterations: 1 }), 'invalid_max_iterations');
    const three = await resumeAndWait(f2.id, { from: 'IMPLEMENTING', maxIterations: 3 });
    expect(three).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 3, maxIterations: 3 });
    expect(implCalls().map((c) => c.iteration)).toEqual([1, 2, 3]);
    expect(afterResume(f2.id)[0]!.payload).toMatchObject({ maxIterations: 3 });
  });

  it('B-082: the granted round is the cap of the resumed run: the end reason names it and task_resumed gives it back', async () => {
    h = resumable({
      provider: { phases: { plan: PLAN, implement: [IMPL, impl(2), impl(3)] } },
      reviewer: { phases: { review: [failReview('first'), failReview('second'), failReview('third')] } },
    });
    const failed = await h.run({ maxIterations: 2 });
    expect(failed).toMatchObject({ endReason: 'max_iterations', endDetail: 'max_iterations=2 reached', iteration: 2 });
    const done = await resumeAndWait(failed.id, { from: 'IMPLEMENTING' });
    // D-116: the stored cap is unchanged; the run's cap (3) follows from its task_resumed, the same rule the task view uses.
    expect(done).toMatchObject({ state: 'FAILED', iteration: 3, maxIterations: 2, endDetail: 'max_iterations=3 reached' });
    const resumed = afterResume(done.id)[0]!.payload as { to: string; iteration: number };
    expect(resumedRunMaxIterations(done.maxIterations!, resumed)).toBe(3);
  });

  it('B-020: common blockers still apply to IMPLEMENTING (not a failed integrity check, B-116); note is validated', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: { error: UNAVAILABLE } } }, gates: { stages: { g1: G1_OK } } });
    const noBaseline = await h.run();
    await expectCode(() => h.orchestrator.resume(noBaseline.id, { from: 'IMPLEMENTING' }), 'no_baseline');
    h.close();

    // B-116 (D-187): a failed integrity check is not a blocker here any more. The implementer gets its findings and G1
    // checks integrity again; the review still cannot start on that commit.
    h = resumable({ provider: fakeScenario('pass'), gates: { stages: { g1: [[gateFail('integrity', 'test deleted')], [gatePass('integrity')]] } } });
    const integ = await h.run({ maxIterations: 1 });
    expect(integ).toMatchObject({ state: 'FAILED', endReason: 'max_iterations' });
    expect(h.orchestrator.resumeCheck(integ.id, 'REVIEWING')).toBe('integrity_failed');
    expect(h.orchestrator.resumeStep(integ.id)).toBeUndefined(); // `standard` has one writing step
    const fixed = await resumeAndWait(integ.id, { from: 'IMPLEMENTING' });
    expect(fixed).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
    expect((afterResume(integ.id).find((e) => e.type === 'agent_prompt')!.payload as { phase: string; prompt: string })).toMatchObject({ phase: 'implement', prompt: expect.stringContaining('test deleted') });
    h.close();

    h = resumable({ provider: { phases: { plan: PLAN, implement: IMPL, review: { error: UNAVAILABLE } } } });
    const t = await h.run();
    await expectCode(() => h.orchestrator.resume(t.id, { from: 'IMPLEMENTING', note: 'x'.repeat(MAX_RESUME_NOTE_CHARS + 1) }), 'invalid_note');
    rmSync(t.worktreePath!, { recursive: true, force: true });
    await expectCode(() => h.orchestrator.resume(t.id, { from: 'IMPLEMENTING' }), 'no_worktree');
    expect(h.audit.list({ taskId: t.id }).some((e) => e.type === 'task_resumed')).toBe(false);
  });

  it('B-020: integrity env_error (unverified) only allows IMPLEMENTING; a blank note is ignored', async () => {
    h = resumable({ provider: fakeScenario('pass'), gates: { stages: { g1: [[gateEnvError('integrity')], [gateEnvError('integrity')], [gateEnvError('integrity')], [gatePass('integrity')]] } } });
    const env = await h.run();
    expect(env.endReason).toBe('gate_env_error');
    expect(h.orchestrator.resumeCheck(env.id, 'REVIEWING')).toBe('integrity_unverified');
    const task = await resumeAndWait(env.id, { from: 'IMPLEMENTING', note: '   ' });
    expect(task.state).toBe('PR_CREATED');
    expect(afterResume(env.id)[0]!.payload).not.toHaveProperty('note');
    expect(implCalls().at(-1)!.prompt).not.toContain('User guidance');
  });
});

describe('Orchestrator — model_unavailable from the fake (B-009)', () => {
  it('reviewer model the provider has no access to → FAILED/model_unavailable after plan, implement, G1, G2', async () => {
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL } },
      reviewer: { phases: { review: PASS }, unavailableModels: ['rm'] },
    });
    const task = await h.run({ reviewerModel: 'rm' });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'model_unavailable' });
    expect(task.endDetail).toMatch(/^model: .*does not have access to model `rm`/);
    expect(h.states(task.id)).toEqual(['CREATED', 'PLANNING', 'G_PLAN', 'IMPLEMENTING', 'G1', 'G2', 'REVIEWING', 'FAILED']);
    expect(h.gates.calls.map((c) => c.stage)).toEqual(['plan', 'g1', 'g2']);
  });

  it('a different reviewer model passes through to PR_CREATED', async () => {
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL } },
      reviewer: { phases: { review: PASS }, unavailableModels: ['rm'] },
    });
    const task = await h.run({ reviewerModel: 'other' });
    expect(task.state).toBe('PR_CREATED');
  });
});

describe('Orchestrator — fork (B-023)', () => {
  it('copies description, resolved skill, approvals, cap and raw agents; overrides replace them; fake workspace starts from the commit', async () => {
    h = createHarness({ provider: fakeScenario('pass') });
    const src = await h.run({ skill: null, approvePR: false, maxIterations: 4, implementerModel: 'opus', reviewerProvider: 'codex', reviewerModel: 'gpt-5-codex' });
    h.tasks.update(src.id, { resolvedSkill: 'review-only' });
    const f = h.orchestrator.forkTask(src.id);
    expect(f).toMatchObject({
      description: src.description,
      skill: 'review-only',
      maxIterations: 4,
      implementerModel: 'opus',
      reviewerProvider: 'codex',
      reviewerModel: 'gpt-5-codex',
      forkedFrom: src.id,
      forkPoint: h.workspace.commits[0]!.sha,
    });
    await h.orchestrator.whenIdle();
    // The fork's worktree started with the source's files; the fake diff only lists what is new.
    const done = h.tasks.get(f.id)!;
    expect(readFileSync(join(done.worktreePath!, 'src/hello.txt'), 'utf8')).toBe('hello\n');
    expect(done.baseRef).toBe(h.workspace.commits[0]!.sha);

    const g = h.orchestrator.forkTask(src.id, { description: 'other', implementer: { provider: null, model: null, effort: null }, maxIterations: null, approvePlan: true });
    expect(g).toMatchObject({ description: 'other', implementerModel: null, maxIterations: null, approvePlan: true, reviewerModel: 'gpt-5-codex' });
    h.orchestrator.stop(g.id);
    await h.orchestrator.whenIdle();
    expect(() => h.orchestrator.forkTask('missing')).toThrowError(expect.objectContaining({ code: 'not_found' }));
  });
});

describe('Orchestrator — parallel (B-025)', () => {
  type Phase = 'plan' | 'implement' | 'review';
  /**
   * FakeProvider script whose turns depend on the task (found from the worktree cwd = <root>/<taskId>):
   * `per.get(taskId)?.[phase]` (array consumed per call, last repeats), else PLAN / IMPL / PASS.
   */
  function perTask(per: Map<string, Partial<Record<Phase, FakeTurn[]>>>, delayMs = 2) {
    const counts = new Map<string, number>();
    return {
      delayMs,
      script: (c: { cwd: string; phase?: string }): FakeTurn => {
        const phase = (c.phase ?? 'plan') as Phase;
        const id = [...per.keys()].find((k) => c.cwd.endsWith(k));
        const list = id ? per.get(id)?.[phase] : undefined;
        if (!list?.length) return { plan: PLAN, implement: IMPL, review: PASS }[phase];
        const key = `${id}:${phase}`;
        const n = counts.get(key) ?? 0;
        counts.set(key, n + 1);
        return list[Math.min(n, list.length - 1)]!;
      },
    };
  }
  const waitFor = (pred: (e: OrchestratorEvent) => boolean, count = 1) =>
    new Promise<void>((res) => {
      let seen = 0;
      const off = h.orchestrator.subscribe((e) => {
        if (pred(e) && ++seen >= count) {
          off();
          res();
        }
      });
    });
  const idx = (pred: (e: OrchestratorEvent) => boolean) => h.events.findIndex(pred);
  const second = () => h.projects.create({ name: 'other', path: join(h.home, 'repo2') });

  it('maxParallel 2: two tasks run at the same time, a third waits for a free slot; the audit chain verifies', async () => {
    h = createHarness({ provider: { delayMs: 3, phases: { plan: PLAN, implement: IMPL, review: PASS } }, config: { maxParallel: 2 } });
    const p2 = second();
    const a = h.orchestrator.createTask({ projectId: h.project.id, description: 'a' });
    const b = h.orchestrator.createTask({ projectId: p2.id, description: 'b' });
    const c = h.orchestrator.createTask({ projectId: h.project.id, description: 'c' });
    expect(h.orchestrator.runningTaskIds()).toEqual([a.id, b.id]);
    expect(h.orchestrator.runningTaskId()).toBe(a.id);
    expect(h.orchestrator.queuedTaskIds()).toEqual([c.id]);
    await h.orchestrator.whenIdle();
    for (const t of [a, b, c]) expect(h.tasks.get(t.id)!.state).toBe('PR_CREATED');
    const start = (id: string) => idx((e) => e.type === 'task_state' && e.taskId === id && e.to === 'PLANNING');
    const end = (id: string) => idx((e) => e.type === 'task_finished' && e.taskId === id);
    // a and b overlap; c starts only after one of them finished.
    expect(start(b.id)).toBeLessThan(end(a.id));
    expect(start(a.id)).toBeLessThan(end(b.id));
    expect(start(c.id)).toBeGreaterThan(Math.min(end(a.id), end(b.id)));
    expect(h.audit.verify().ok).toBe(true);
    expect(h.orchestrator.runningTaskIds()).toEqual([]);
  });

  it('stop one running task: it ends STOPPED, the other runs on to PR_CREATED', async () => {
    const per = new Map<string, Partial<Record<Phase, FakeTurn[]>>>();
    h = createHarness({ provider: perTask(per), config: { maxParallel: 2 } });
    const a = h.orchestrator.createTask({ projectId: h.project.id, description: 'a' });
    const b = h.orchestrator.createTask({ projectId: second().id, description: 'b' });
    per.set(a.id, { implement: [{ hang: true }] });
    await waitFor((e) => e.type === 'agent_prompt' && e.taskId === a.id && e.phase === 'implement');
    expect(h.orchestrator.runningTaskIds()).toContain(b.id);
    expect(h.orchestrator.stop(a.id)).toBe(true);
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(a.id)).toMatchObject({ state: 'STOPPED', endReason: 'user_stop' });
    expect(h.tasks.get(b.id)).toMatchObject({ state: 'PR_CREATED', endReason: null });
    expect(ofType(h.events, 'task_finished').map((e) => [e.taskId, e.state]).sort()).toEqual([[a.id, 'STOPPED'], [b.id, 'PR_CREATED']].sort());
  });

  it('two tasks waiting for approval at the same time: both are listed and both can be approved', async () => {
    h = createHarness({ provider: { delayMs: 1, phases: { plan: PLAN, implement: IMPL, review: PASS } }, config: { maxParallel: 2 } });
    const a = h.orchestrator.createTask({ projectId: h.project.id, description: 'a', approvePlan: true });
    const b = h.orchestrator.createTask({ projectId: second().id, description: 'b', approvePR: true });
    await Promise.all([waitFor((e) => e.type === 'awaiting_approval' && e.taskId === a.id), waitFor((e) => e.type === 'awaiting_approval' && e.taskId === b.id)]);
    const pending = h.orchestrator.pendingApprovals();
    expect([...pending].sort((x, y) => x.kind.localeCompare(y.kind))).toEqual([
      { taskId: a.id, kind: 'plan' },
      { taskId: b.id, kind: 'pr' },
    ]);
    expect(h.orchestrator.pendingApproval()).toEqual(pending[0]);
    expect(() => h.orchestrator.approvePR(a.id)).toThrow(/not waiting/);
    h.orchestrator.approvePR(b.id);
    h.orchestrator.approvePlan(a.id);
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(a.id)!.state).toBe('PR_CREATED');
    expect(h.tasks.get(b.id)!.state).toBe('PR_CREATED');
    expect(h.orchestrator.pendingApprovals()).toEqual([]);
  });

  it('shutdown(): aborts every running task without a terminal state; a new orchestrator recovers them (D-86, D-07)', async () => {
    h = createHarness({ provider: { phases: { plan: { hang: true } } }, config: { maxParallel: 2 } });
    const a = h.orchestrator.createTask({ projectId: h.project.id, description: 'a' });
    const b = h.orchestrator.createTask({ projectId: second().id, description: 'b' });
    const c = h.orchestrator.createTask({ projectId: h.project.id, description: 'c' });
    await waitFor((e) => e.type === 'agent_prompt', 2);
    await h.orchestrator.shutdown();
    expect(h.tasks.get(a.id)!.state).toBe('PLANNING');
    expect(h.tasks.get(b.id)!.state).toBe('PLANNING');
    expect(h.tasks.get(c.id)!.state).toBe('CREATED');
    expect(ofType(h.events, 'task_finished')).toHaveLength(0);
    expect(h.gates.disposed).toBe(2);
    expect(h.orchestrator.runningTaskIds()).toEqual([]);

    const next = new Orchestrator(
      {
        tasks: h.tasks,
        projects: h.projects,
        audit: h.audit,
        implementer: new FakeProvider({ phases: { plan: PLAN, implement: IMPL, review: PASS } }),
        reviewer: new FakeProvider({ phases: { review: PASS } }),
        gates: h.gates,
        workspace: h.workspace,
        decider: h.decider,
        skills: new InMemorySkillRegistry([]),
      },
      { maxParallel: 2 },
    );
    expect(next.recover()).toEqual({ interrupted: [a.id, b.id], queued: [c.id] });
    await next.whenIdle();
    expect(h.tasks.get(a.id)).toMatchObject({ state: 'FAILED', endReason: 'interrupted' });
    expect(h.tasks.get(b.id)).toMatchObject({ state: 'FAILED', endReason: 'interrupted' });
    expect(h.tasks.get(c.id)!.state).toBe('PR_CREATED');
    expect(h.audit.verify().ok).toBe(true);
  });

  it('shutdown() waits for the task in its PR step (D-92) while aborting the other one', async () => {
    const per = new Map<string, Partial<Record<Phase, FakeTurn[]>>>();
    h = createHarness({ provider: perTask(per, 0), workspace: { prDelayMs: 50 }, config: { maxParallel: 2 } });
    const original = h.workspace.createPullRequest.bind(h.workspace);
    let shutdown: Promise<void> | undefined;
    h.workspace.createPullRequest = (handle, input, opts) => {
      shutdown = h.orchestrator.shutdown();
      return original(handle, input, opts);
    };
    const a = h.orchestrator.createTask({ projectId: h.project.id, description: 'a' });
    const b = h.orchestrator.createTask({ projectId: second().id, description: 'b' });
    per.set(b.id, { plan: [{ hang: true }] });
    await waitFor((e) => e.type === 'task_finished' && e.taskId === a.id);
    await shutdown;
    expect(h.tasks.get(a.id)!.state).toBe('PR_CREATED');
    expect(h.tasks.get(b.id)!.state).toBe('PLANNING');
    expect(ofType(h.events, 'task_finished').map((e) => e.taskId)).toEqual([a.id]);
    expect(h.orchestrator.runningTaskIds()).toEqual([]);
  });

  it('resume while another task is running: the resumed run takes the free slot and finishes', async () => {
    const per = new Map<string, Partial<Record<Phase, FakeTurn[]>>>();
    h = createHarness({ provider: perTask(per), gates: { stages: { g1: [[gatePass('integrity'), gatePass('lint')]] } }, config: { maxParallel: 2 } });
    const init = h.gates.init.bind(h.gates);
    h.gates.init = async (input) => ({ ...(await init(input)), exportBaseline: () => '{"v":"start"}' });
    const t1 = h.orchestrator.createTask({ projectId: h.project.id, description: 'first' });
    per.set(t1.id, { review: [{ error: 'model: codex: no access to model `x`' }, PASS] });
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(t1.id)).toMatchObject({ state: 'FAILED', endReason: 'model_unavailable' });

    const t2 = h.orchestrator.createTask({ projectId: second().id, description: 'second' });
    per.set(t2.id, { implement: [{ hang: true }] });
    await waitFor((e) => e.type === 'agent_prompt' && e.taskId === t2.id && e.phase === 'implement');
    await h.orchestrator.resume(t1.id, { from: 'REVIEWING' });
    expect(h.orchestrator.runningTaskIds()).toEqual([t2.id, t1.id]);
    expect(h.orchestrator.resumeCheck(t1.id, 'REVIEWING')).toBe('not_resumable_state');
    await waitFor((e) => e.type === 'task_finished' && e.taskId === t1.id);
    expect(h.tasks.get(t1.id)).toMatchObject({ state: 'PR_CREATED', iteration: 1 });
    await new Promise((r) => setTimeout(r, 5)); // the runner leaves the map right after task_finished
    expect(h.orchestrator.runningTaskIds()).toEqual([t2.id]);
    expect(h.tasks.get(t2.id)!.state).toBe('IMPLEMENTING');
    h.orchestrator.stop(t2.id);
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(t2.id)!.state).toBe('STOPPED');
    expect(h.audit.verify().ok).toBe(true);
  });
});

describe('Orchestrator — scheduler limits (B-026)', () => {
  const finished = (id: string) =>
    new Promise<void>((res) => {
      const off = h.orchestrator.subscribe((e) => {
        if (e.type === 'task_finished' && e.taskId === id) {
          off();
          res();
        }
      });
    });
  const project = (name: string) => h.projects.create({ name, path: join(h.home, name) });
  /** Highest number of agent turns open at once (agent_prompt … done/error), from the emitted events. */
  function peakTurns(): number {
    let open = 0;
    let peak = 0;
    for (const e of h.events) {
      if (e.type === 'agent_prompt') peak = Math.max(peak, ++open);
      if (e.type === 'agent_event' && (e.event.type === 'done' || e.event.type === 'error')) open--;
    }
    return peak;
  }

  it('maxPerProject 1: with A1, A2 (project A) and B1 queued and maxParallel 2, A1 and B1 run, A2 waits; slots_changed follows', async () => {
    h = createHarness({ provider: { delayMs: 2, phases: { plan: PLAN, implement: IMPL, review: PASS } }, config: { maxParallel: 2 } });
    const slots: unknown[] = [];
    h.orchestrator.subscribeSlots((e) => slots.push(e));
    const pb = project('b');
    const a1 = h.orchestrator.createTask({ projectId: h.project.id, description: 'a1' });
    const a2 = h.orchestrator.createTask({ projectId: h.project.id, description: 'a2' });
    const b1 = h.orchestrator.createTask({ projectId: pb.id, description: 'b1' });
    expect(h.orchestrator.runningTaskIds()).toEqual([a1.id, b1.id]);
    expect(h.orchestrator.queuedTaskIds()).toEqual([a2.id]);
    expect(h.orchestrator.slots()).toEqual({ running: 2, max: 2, queued: 1, waiting: 0 });
    await h.orchestrator.whenIdle();
    for (const t of [a1, a2, b1]) expect(h.tasks.get(t.id)!.state).toBe('PR_CREATED');
    const i = (pred: (e: OrchestratorEvent) => boolean) => h.events.findIndex(pred);
    expect(i((e) => e.type === 'task_state' && e.taskId === a2.id && e.to === 'PLANNING')).toBeGreaterThan(i((e) => e.type === 'task_finished' && e.taskId === a1.id));
    expect(slots[0]).toEqual({ type: 'slots_changed', running: 1, max: 2, queued: 0, waiting: 0 });
    expect(slots).toContainEqual({ type: 'slots_changed', running: 2, max: 2, queued: 1, waiting: 0 });
    expect(slots.at(-1)).toEqual({ type: 'slots_changed', running: 0, max: 2, queued: 0, waiting: 0 });
    // Consecutive duplicates are not emitted; slots_changed never reaches the audit or `subscribe`.
    expect(slots.every((s, n) => n === 0 || JSON.stringify(s) !== JSON.stringify(slots[n - 1]))).toBe(true);
    expect(h.events.some((e) => (e.type as string) === 'slots_changed')).toBe(false);
    expect(h.audit.verify().ok).toBe(true);
  });

  it('a queued task of a free project starts before an older task of a busy project; setLimits raises the limits at runtime', async () => {
    h = createHarness({ provider: { phases: { plan: { hang: true } } }, config: { maxParallel: 3 } });
    const pb = project('b');
    const a1 = h.orchestrator.createTask({ projectId: h.project.id, description: 'a1' });
    const a2 = h.orchestrator.createTask({ projectId: h.project.id, description: 'a2' });
    const b1 = h.orchestrator.createTask({ projectId: pb.id, description: 'b1' });
    expect(h.orchestrator.runningTaskIds()).toEqual([a1.id, b1.id]);
    h.orchestrator.setLimits({ maxPerProject: 2 });
    expect(h.orchestrator.runningTaskIds()).toEqual([a1.id, b1.id, a2.id]);
    const a3 = h.orchestrator.createTask({ projectId: h.project.id, description: 'a3' });
    expect(h.orchestrator.queuedTaskIds()).toEqual([a3.id]);
    h.orchestrator.setLimits({ maxParallel: 4, maxPerProject: 3 });
    expect(h.orchestrator.slots()).toEqual({ running: 4, max: 4, queued: 0, waiting: 0 });
    expect(() => h.orchestrator.setLimits({ maxParallel: 0 })).toThrow(/maxParallel/);
    await h.orchestrator.shutdown();
  });

  it('providerConcurrency {claude: 1}: two tasks never have two Claude turns open at once (control: unlimited overlaps)', async () => {
    const run = async (config: object) => {
      h = createHarness({ provider: { id: 'claude', delayMs: 3, phases: { plan: PLAN, implement: IMPL, review: PASS } }, config: { maxParallel: 2, ...config } });
      const pb = project('b');
      const a = h.orchestrator.createTask({ projectId: h.project.id, description: 'a' });
      const b = h.orchestrator.createTask({ projectId: pb.id, description: 'b' });
      await h.orchestrator.whenIdle();
      expect(h.tasks.get(a.id)!.state).toBe('PR_CREATED');
      expect(h.tasks.get(b.id)!.state).toBe('PR_CREATED');
      const peak = peakTurns();
      h.close();
      return peak;
    };
    expect(await run({})).toBe(2);
    expect(await run({ providerConcurrency: { claude: 1 } })).toBe(1);
    // Another vendor is not limited by the claude entry.
    expect(await run({ providerConcurrency: { codex: 1 } })).toBe(2);
    h = createHarness();
  });

  it('time spent waiting for a provider slot does not count toward the agent turn timeout (D-18)', async () => {
    // Every turn takes ~100 ms (< 190 ms timeout, ~90 ms margin for a loaded test machine); the second task waits ~100 ms
    // for the slot before each turn, so wait + turn (~200 ms) would exceed the timeout if the wait were counted.
    h = createHarness({
      provider: {
        id: 'claude',
        phases: {
          plan: { finalText: '1. do it', delayMs: 100 },
          implement: { files: { 'src/a.ts': 'export const a = 1;\n' }, finalText: 'done', delayMs: 50 },
          review: { finalText: reviewJson('pass'), delayMs: 100 },
        },
      },
      config: { maxParallel: 2, agentTimeoutMs: 190, providerConcurrency: { claude: 1 } },
    });
    const a = h.orchestrator.createTask({ projectId: h.project.id, description: 'a' });
    const b = h.orchestrator.createTask({ projectId: project('b').id, description: 'b' });
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(a.id)).toMatchObject({ state: 'PR_CREATED', endReason: null });
    expect(h.tasks.get(b.id)).toMatchObject({ state: 'PR_CREATED', endReason: null });
    expect(peakTurns()).toBe(1);
  });

  it('stop() while waiting for a provider slot ends the task STOPPED at once; shutdown() leaves a waiting task as it is', async () => {
    h = createHarness({ provider: { id: 'claude', phases: { plan: { hang: true } } }, config: { maxParallel: 3, providerConcurrency: { claude: 1 } } });
    const a = h.orchestrator.createTask({ projectId: h.project.id, description: 'a' });
    const b = h.orchestrator.createTask({ projectId: project('b').id, description: 'b' });
    const c = h.orchestrator.createTask({ projectId: project('c').id, description: 'c' });
    // Wait until a holds the slot and b/c are queued on it (a fixed 20ms wait was flaky once task start does more I/O).
    for (let i = 0; i < 200 && !(ofType(h.events, 'agent_prompt').length && [a, b, c].every((t) => h.tasks.get(t.id)!.state === 'PLANNING')); i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 20));
    // Exactly one task holds the Claude slot (whichever reached runAgent first); the other two wait without a prompt.
    const prompts = ofType(h.events, 'agent_prompt').map((e) => e.taskId);
    expect(prompts).toHaveLength(1);
    const holder = prompts[0]!;
    const [waiter, other] = [a.id, b.id, c.id].filter((id) => id !== holder) as [string, string];
    expect(h.tasks.get(waiter)!.state).toBe('PLANNING');
    const done = finished(waiter);
    expect(h.orchestrator.stop(waiter)).toBe(true);
    await done;
    expect(h.tasks.get(waiter)).toMatchObject({ state: 'STOPPED', endReason: 'user_stop' });
    await new Promise((r) => setTimeout(r, 5)); // the runner leaves the map right after task_finished
    expect([...h.orchestrator.runningTaskIds()].sort()).toEqual([holder, other].sort());
    await h.orchestrator.shutdown();
    expect(h.tasks.get(holder)!.state).toBe('PLANNING');
    expect(h.tasks.get(other)!.state).toBe('PLANNING');
    expect(ofType(h.events, 'task_finished').map((e) => e.taskId)).toEqual([waiter]);
    expect(ofType(h.events, 'agent_prompt').map((e) => e.taskId)).toEqual([holder]);
  });
});

describe('Orchestrator — skill defaults (B-031)', () => {
  const base = { description: 'd', implementPrompt: '', reviewCriteria: '', extraGates: [] };

  it('skill agents.<role> model/effort are used; a task value wins field by field', async () => {
    const skills: Skill[] = [{ name: 's', ...base, agents: { implementer: { model: 'sk-im', effort: 'high' }, reviewer: { model: 'sk-rm', effort: 'low' } } } as Skill];
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL } }, reviewer: { phases: { review: PASS } }, skills });
    const first = await h.run({ skill: 's' });
    expect(h.implementer.calls.map((c) => [c.model, c.effort])).toEqual([['sk-im', 'high'], ['sk-im', 'high']]);
    expect(h.reviewer.calls.map((c) => [c.model, c.effort])).toEqual([['sk-rm', 'low']]);
    const prompts = h.audit.list({ taskId: first.id }).filter((e) => e.type === 'agent_prompt');
    expect(prompts.map((e) => (e.payload as { model?: string }).model)).toEqual(['sk-im', 'sk-im', 'sk-rm']);
    // The task's own model wins; the effort it leaves unset still comes from the skill.
    await h.run({ skill: 's', reviewerModel: 'task-rm' });
    expect(h.reviewer.calls.at(-1)).toMatchObject({ model: 'task-rm', effort: 'low' });
  });

  it('a skill model written for another provider is not passed to the one that runs', async () => {
    const skills: Skill[] = [{ name: 's', ...base, agents: { reviewer: { provider: 'claude', model: 'claude-only' } } } as Skill];
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL } }, reviewer: { phases: { review: PASS } }, skills });
    await h.run({ skill: 's' }); // the harness reviewer is codex: skill.provider != provider.id
    expect(h.reviewer.calls.map((c) => c.model)).toEqual([undefined]);
  });

  it('skill maxIterations sits between the task and gates.yaml loop.max_iterations', async () => {
    let n = 0;
    const skills: Skill[] = [{ name: 's', ...base, maxIterations: 3 } as Skill];
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL } },
      skills,
      gates: { stages: { g1: () => [gateFail('lint', [{ message: `kind ${String.fromCharCode(97 + n++)}` }])] }, loop: { maxIterations: 2 } },
    });
    expect(await h.run({ skill: 's' })).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 3 });
    expect(await h.run({ skill: 's', maxIterations: 4 })).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 4 });
  });

  it('Decider options use whenToUse when the skill has it', async () => {
    const seen: string[] = [];
    const skills: Skill[] = [
      { name: 'a', ...base, description: 'plain', whenToUse: 'use for docs' } as Skill,
      { name: 'b', ...base, description: 'plain b' } as Skill,
    ];
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } },
      skills,
      decider: { chooseSkill: (options: { name: string; description: string }[]) => (seen.push(...options.map((o) => o.description)), 'a') },
    });
    await h.run();
    expect(seen).toEqual(['use for docs', 'plain b']);
  });

  it('Auto never offers a draft skill to the Decider, but a draft can still be chosen explicitly (B-037)', async () => {
    const seen: string[] = [];
    const skills: Skill[] = [
      { name: 'wip', ...base, kind: 'draft' } as Skill,
      { name: 'ready', ...base } as Skill,
    ];
    h = createHarness({
      provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } },
      skills,
      decider: { chooseSkill: (options: { name: string; description: string }[]) => (seen.push(...options.map((o) => o.name)), 'wip') },
    });
    // The Decider answers a draft anyway: it is not an option, so the first non-draft skill is used.
    expect(await h.run()).toMatchObject({ state: 'PR_CREATED', resolvedSkill: 'ready' });
    expect(seen).toEqual(['ready']);
    expect(await h.run({ skill: 'wip' })).toMatchObject({ state: 'PR_CREATED', resolvedSkill: 'wip' });
  });

  it('Auto with only draft skills runs without a skill (B-037)', async () => {
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } }, skills: [{ name: 'wip', ...base, kind: 'draft' } as Skill] });
    expect(await h.run()).toMatchObject({ state: 'PR_CREATED', resolvedSkill: null });
  });

  it('asks the registry for project skills in the task worktree (committed copy), not the repo path (B-032)', async () => {
    const skills: Skill[] = [{ name: 's', ...base } as Skill];
    h = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } }, skills });
    const get = vi.spyOn(InMemorySkillRegistry.prototype, 'get');
    const list = vi.spyOn(InMemorySkillRegistry.prototype, 'list');
    try {
      const t = await h.run({ skill: 's' });
      expect(get.mock.calls[0]).toEqual(['s', t.worktreePath]);
      await h.run();
      expect(list.mock.calls[0]![0]).toBe(h.tasks.list()[1]!.worktreePath);
    } finally {
      get.mockRestore();
      list.mockRestore();
    }
  });
});
