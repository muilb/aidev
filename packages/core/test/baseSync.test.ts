/**
 * B-059: base sync on FakeWorkspace — where the rebase lands (step boundary), what re-runs, how a conflict and a
 * failing re-run come back to the implementer. The real-git cases are in integration.test.ts and gitWorkspace.test.ts.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { BaseSyncError, reviewJson, type FakeCall, type FakeTurn, type OrchestratorEvent } from '../src/index.js';
import { createHarness, type Harness } from './helpers.js';

let h: Harness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
});

const ofType = <T extends OrchestratorEvent['type']>(x: Harness, type: T) => x.events.filter((e) => e.type === type) as Extract<OrchestratorEvent, { type: T }>[];

/** The implementer writes `api.ts`; during the first review the base moves by `change` and a sync is requested. */
function harness(change: Record<string, string | null>, gateFails = false) {
  let x!: Harness;
  let fired = false;
  const script = async (call: FakeCall): Promise<FakeTurn> => {
    if (call.phase === 'plan') return { finalText: '1. do it' };
    if (call.phase === 'implement') return { files: { 'api.ts': `round ${call.phaseIndex + 1}\n` } };
    if (!fired) {
      fired = true;
      const taskId = x.orchestrator.runningTaskIds()[0]!;
      x.workspace.advanceBase(taskId, change);
      await x.orchestrator.requestBaseSync(taskId);
    }
    return { finalText: reviewJson('pass') };
  };
  // g1 fails only on its second call (the re-run after the rebase) when `gateFails`.
  const g1 = gateFails
    ? (_: unknown, n: number) => [n === 1 ? { gate: 'quick', status: 'fail' as const, summary: 'broken', findings: [{ file: 'api.ts', line: 1, severity: 'major' as const, message: 'breaks on new base' }] } : { gate: 'quick', status: 'pass' as const, summary: 'ok', findings: [] }]
    : undefined;
  x = createHarness({ provider: { script }, ...(g1 ? { gates: { stages: { g1 } } } : {}) });
  return x;
}

describe('base sync on FakeWorkspace (B-059)', () => {
  it('clean: rebased before the verdict step, g1/g2 re-run in the same round, then PR', async () => {
    h = harness({ 'other.ts': 'upstream\n' });
    const t = await h.run();
    expect(t).toMatchObject({ state: 'PR_CREATED', iteration: 1, baseRef: 'fakebase1' });
    expect(ofType(h, 'base_rebased')).toEqual([expect.objectContaining({ from: 'fake-base', to: 'fakebase1', iteration: 1 })]);
    expect(h.gates.calls.map((c) => c.stage)).toEqual(['plan', 'g1', 'g2', 'g1', 'g2', 'g3', 'g4']);
    expect(h.gates.calls.at(-1)!.input.workspace.baseRef).toBe('fakebase1');
    expect(h.workspace.rebases).toEqual([{ taskId: t.id, onto: 'fakebase1' }]);
  });

  it('conflict: no rebase, the round fails back to implement with the file as finding (round counted)', async () => {
    h = harness({ 'api.ts': 'upstream api\n' });
    const t = await h.run();
    expect(t).toMatchObject({ state: 'PR_CREATED', iteration: 2, baseRef: 'fake-base' });
    expect(ofType(h, 'base_rebase_conflict')).toEqual([expect.objectContaining({ files: ['api.ts'], to: 'fakebase1', iteration: 1 })]);
    expect(ofType(h, 'base_rebased')).toEqual([]);
    expect(h.implementer.calls.filter((c) => c.phase === 'implement')[1]!.prompt).toContain('conflicts in api.ts');
  });

  it('a gate failing on the new base fails the round with its findings', async () => {
    h = harness({ 'other.ts': 'upstream\n' }, true);
    const t = await h.run();
    expect(t).toMatchObject({ state: 'PR_CREATED', iteration: 2, baseRef: 'fakebase1' });
    expect(h.implementer.calls.filter((c) => c.phase === 'implement')[1]!.prompt).toContain('breaks on new base');
  });

  it('not running / unknown → BaseSyncError; base not moved → advanced:false', async () => {
    h = createHarness({ provider: { phases: { plan: { finalText: '1. x' }, implement: { files: { 'a.ts': 'a\n' } }, review: { finalText: reviewJson('pass') } } } });
    const t = h.orchestrator.createTask({ projectId: h.project.id, description: 'x', approvePlan: true });
    const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof BaseSyncError ? e.code : String(e)));
    expect(await code(h.orchestrator.requestBaseSync('nope'))).toBe('not_found');
    const end = Date.now() + 5_000;
    while (!h.orchestrator.pendingApprovals().length && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
    expect(await h.orchestrator.requestBaseSync(t.id)).toEqual({ advanced: false, reason: 'up_to_date' });
    h.workspace.advanceBase(t.id, { 'x.ts': 'x\n' });
    expect(await h.orchestrator.requestBaseSync(t.id)).toMatchObject({ advanced: true, to: 'fakebase1' });
    h.orchestrator.approvePlan(t.id);
    await h.orchestrator.whenIdle();
    // Applied before the first implement step (no round yet → nothing re-run).
    expect(h.tasks.get(t.id)).toMatchObject({ state: 'PR_CREATED', baseRef: 'fakebase1', iteration: 1 });
    expect(h.gates.calls.map((c) => c.stage)).toEqual(['plan', 'g1', 'g2', 'g3', 'g4']);
    expect(await code(h.orchestrator.requestBaseSync(t.id))).toBe('terminal');
  });
});

describe('base sync review fixes (B-059a)', () => {
  /** Kinds of what ran after the first `base_rebased`: gate stages, review turns and finding checks. */
  const after = (x: Harness) => {
    const i = x.events.findIndex((e) => e.type === 'base_rebased');
    return x.events
      .slice(i)
      .filter((e) => e.type === 'gate_results' || e.type === 'finding_check' || (e.type === 'agent_prompt' && e.phase === 'review'))
      .map((e) => (e.type === 'gate_results' ? e.stage : e.type === 'finding_check' ? 'check' : 'review'));
  };

  it('applied before the verdict, after the review ran: the review runs again on the rebased branch before the verdict', async () => {
    h = harness({ 'other.ts': 'upstream\n' });
    const t = await h.run();
    expect(t).toMatchObject({ state: 'PR_CREATED', iteration: 1, baseRef: 'fakebase1' });
    expect(after(h)).toEqual(['g1', 'g2', 'review', 'g3', 'g4']);
    expect(h.implementer.calls.filter((c) => c.phase === 'review')).toHaveLength(2);
  });

  it('the re-run review verifies the open findings again (VERIFYING_FINDINGS) before the verdict', async () => {
    let x!: Harness;
    let reviews = 0;
    const script = async (call: FakeCall): Promise<FakeTurn> => {
      if (call.phase === 'plan') return { finalText: '1. do it' };
      if (call.phase === 'implement') return { files: { 'api.ts': `round ${call.phaseIndex + 1}\n` } };
      reviews++;
      if (reviews === 1) return { finalText: reviewJson('fail', [{ file: 'api.ts', line: 1, severity: 'major', message: 'handle the error' }]) };
      if (reviews === 2) {
        const taskId = x.orchestrator.runningTaskIds()[0]!;
        x.workspace.advanceBase(taskId, { 'other.ts': 'upstream\n' });
        await x.orchestrator.requestBaseSync(taskId);
      }
      return { finalText: reviewJson('pass') };
    };
    x = h = createHarness({ provider: { script } });
    const t = await h.run();
    expect(t).toMatchObject({ state: 'PR_CREATED', iteration: 2, baseRef: 'fakebase1' });
    expect(after(h)).toEqual(['g1', 'g2', 'check', 'review', 'g3', 'g4']);
    expect(ofType(h, 'finding_check').filter((e) => e.iteration === 2)).toHaveLength(2);
  });

  it('a new base that changes test files or .aidev/** needs confirmation; confirmed files are recorded', async () => {
    h = createHarness({ provider: { phases: { plan: { finalText: '1. x' }, implement: { files: { 'a.ts': 'a\n' } }, review: { finalText: reviewJson('pass') } } } });
    const t = h.orchestrator.createTask({ projectId: h.project.id, description: 'x', approvePlan: true });
    const end = Date.now() + 5_000;
    while (!h.orchestrator.pendingApprovals().length && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
    const tip = h.workspace.advanceBase(t.id, { 'src/a.test.ts': "it('x', () => {});\n", '.aidev/gates.yaml': 'gates: {}\n', 'lib.ts': 'lib\n' });
    const files = ['.aidev/gates.yaml', 'src/a.test.ts'];
    await expect(h.orchestrator.requestBaseSync(t.id)).rejects.toMatchObject({ code: 'needs_confirmation', sync: { from: 'fake-base', to: tip, files } });
    expect(ofType(h, 'base_sync_requested')).toEqual([]);
    expect(await h.orchestrator.requestBaseSync(t.id, { confirm: true })).toEqual({ advanced: true, from: 'fake-base', to: tip, branch: 'main', confirmedFiles: files });
    h.orchestrator.approvePlan(t.id);
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(t.id)).toMatchObject({ state: 'PR_CREATED', baseRef: tip });
    expect(ofType(h, 'base_sync_requested')).toEqual([expect.objectContaining({ to: tip, confirmedFiles: files })]);
    expect(ofType(h, 'base_rebased')).toEqual([expect.objectContaining({ to: tip, confirmedFiles: files })]);
  });

  it('no remote (or a failed fetch): nothing is queued, whatever the local refs say', async () => {
    h = createHarness({ provider: { phases: { plan: { finalText: '1. x' }, implement: { files: { 'a.ts': 'a\n' } }, review: { finalText: reviewJson('pass') } } } });
    const t = h.orchestrator.createTask({ projectId: h.project.id, description: 'x', approvePlan: true });
    const end = Date.now() + 5_000;
    while (!h.orchestrator.pendingApprovals().length && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
    h.workspace.advanceBase(t.id, { 'x.ts': 'x\n' });
    h.workspace.probeOverride = { reason: 'no_remote', detail: 'no remote' };
    expect(await h.orchestrator.requestBaseSync(t.id)).toEqual({ advanced: false, reason: 'no_remote', detail: 'no remote' });
    h.workspace.probeOverride = undefined;
    expect(await h.orchestrator.requestBaseSync(t.id, { fetch: false })).toMatchObject({ advanced: false, reason: 'fetch_disabled' });
    h.orchestrator.approvePlan(t.id);
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(t.id)).toMatchObject({ state: 'PR_CREATED', baseRef: 'fake-base' });
    expect(ofType(h, 'base_sync_requested')).toEqual([]);
    expect(h.workspace.rebases).toEqual([]);
  });

  it('a rebase git refuses without conflicts fails the round with git\'s message as finding (not workspace_error)', async () => {
    h = harness({ 'other.ts': 'upstream\n' });
    h.workspace.nextRebaseError = "error: Unable to create '.git/index.lock': File exists.";
    const t = await h.run();
    expect(t).toMatchObject({ state: 'PR_CREATED', iteration: 2, baseRef: 'fake-base' });
    expect(ofType(h, 'base_rebase_failed')).toEqual([expect.objectContaining({ to: 'fakebase1', iteration: 1, error: expect.stringContaining('index.lock') })]);
    expect(ofType(h, 'base_rebased')).toEqual([]);
    expect(h.implementer.calls.filter((c) => c.phase === 'implement')[1]!.prompt).toContain('index.lock');
  });
});
