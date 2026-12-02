/**
 * B-057: overlap detection between sessions of one project (maxPerProject >= 2, Q8).
 * The second session is created once the first waits for PR approval, so the order of commits is fixed.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { reviewJson, type FakeCall, type FakeTurn, type OrchestratorEvent } from '../src/index.js';
import { createHarness, type Harness } from './helpers.js';

let h: Harness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
});

type Overlap = Extract<OrchestratorEvent, { type: 'overlap_detected' }>;

/** Files each implement round writes, by a marker in the task description (`[a]`, `[b]` …), per iteration (last repeats). */
function harness(rounds: Record<string, Record<string, string>[]>, reviews: Record<string, string[]> = {}) {
  const pick = <T>(list: T[], i: number) => list[Math.min(i, list.length - 1)]!;
  const marker = (call: FakeCall) => Object.keys(rounds).find((k) => call.prompt.includes(`[${k}]`))!;
  const script = (call: FakeCall): FakeTurn => {
    const k = marker(call);
    if (call.phase === 'plan') return { finalText: '1. do it' };
    if (call.phase === 'implement') return { files: pick(rounds[k]!, (call.iteration ?? 1) - 1) };
    return { finalText: pick(reviews[k] ?? [reviewJson('pass')], (call.iteration ?? 1) - 1) };
  };
  return createHarness({ provider: { script }, config: { maxParallel: 2, maxPerProject: 2 } });
}

function overlaps(x: Harness): Overlap[] {
  return x.events.filter((e): e is Overlap => e.type === 'overlap_detected');
}

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const awaitingPr = (x: Harness, taskId: string) => () => x.events.some((e) => e.type === 'awaiting_approval' && e.kind === 'pr' && e.taskId === taskId);

describe('cross-session overlap (B-057)', () => {
  it('two sessions of one project both change api.ts → exactly one overlap_detected + one open cross_event', async () => {
    h = harness({ a: [{ 'api.ts': 'a\n', 'a.ts': 'a\n' }], b: [{ 'api.ts': 'b\n', 'b.ts': 'b\n' }] });
    const a = h.orchestrator.createTask({ projectId: h.project.id, description: 'task [a]', approvePR: true });
    await until(awaitingPr(h, a.id));
    const b = h.orchestrator.createTask({ projectId: h.project.id, description: 'task [b]', approvePR: true });
    await until(awaitingPr(h, b.id));
    h.orchestrator.approvePR(a.id);
    h.orchestrator.approvePR(b.id);
    await h.orchestrator.whenIdle();

    const ids = [a.id, b.id].sort();
    const ev = overlaps(h);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ taskId: b.id, taskIds: ids, files: ['api.ts'] });
    const rows = h.crossEvents.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: ev[0]!.crossEventId, kind: 'overlap', taskIds: ids, status: 'open', decision: null, payload: { projectId: h.project.id, files: ['api.ts'] } });
    // Audited on the task that committed, right after its diff; the other task's log is untouched.
    const bLog = h.audit.list({ taskId: b.id }).map((e) => e.type);
    expect(bLog[bLog.indexOf('overlap_detected') - 1]).toBe('diff');
    expect(h.audit.list({ taskId: a.id }).some((e) => e.type === 'overlap_detected')).toBe(false);
    expect(h.audit.list({ taskId: b.id }).find((e) => e.type === 'overlap_detected')).toMatchObject({ actor: 'system', payload: { taskIds: ids, files: ['api.ts'], crossEventId: rows[0]!.id } });
    expect(h.tasks.get(b.id)!.state).toBe('PR_CREATED');
  });

  it('different files, or the same file in another project → nothing', async () => {
    h = harness({ a: [{ 'a.ts': 'a\n' }], b: [{ 'b.ts': 'b\n' }], c: [{ 'a.ts': 'c\n' }] });
    const other = h.projects.create({ name: 'other', path: `${h.home}/other` });
    const a = h.orchestrator.createTask({ projectId: h.project.id, description: 'task [a]', approvePR: true });
    await until(awaitingPr(h, a.id));
    const b = h.orchestrator.createTask({ projectId: h.project.id, description: 'task [b]' });
    const c = h.orchestrator.createTask({ projectId: other.id, description: 'task [c]' });
    await until(() => h!.tasks.get(b.id)!.state === 'PR_CREATED' && h!.tasks.get(c.id)!.state === 'PR_CREATED');
    h.orchestrator.approvePR(a.id);
    await h.orchestrator.whenIdle();
    expect(overlaps(h)).toEqual([]);
    expect(h.crossEvents.list()).toEqual([]);
  });

  it('a session that has already finished does not count', async () => {
    h = harness({ a: [{ 'api.ts': 'a\n' }], b: [{ 'api.ts': 'b\n' }] });
    expect((await h.run({ description: 'task [a]' })).state).toBe('PR_CREATED');
    expect((await h.run({ description: 'task [b]' })).state).toBe('PR_CREATED');
    expect(overlaps(h)).toEqual([]);
    expect(h.crossEvents.list()).toEqual([]);
  });

  it('the overlap grows → one more event on the same open row; the same files again → nothing', async () => {
    const fail = (m: string) => reviewJson('fail', [{ file: 'api.ts', line: 1, severity: 'major', message: m }]);
    h = harness(
      {
        a: [{ 'api.ts': 'a\n', 'util.ts': 'a\n' }],
        // Round 1: api.ts; round 2: + util.ts; round 3: api.ts again (same set of files).
        b: [{ 'api.ts': 'b1\n' }, { 'util.ts': 'b2\n' }, { 'api.ts': 'b3\n' }],
      },
      { b: [fail('first'), fail('second'), reviewJson('pass')] },
    );
    const a = h.orchestrator.createTask({ projectId: h.project.id, description: 'task [a]', approvePR: true });
    await until(awaitingPr(h, a.id));
    const b = h.orchestrator.createTask({ projectId: h.project.id, description: 'task [b]', maxIterations: 5 });
    await until(() => h!.tasks.get(b.id)!.state === 'PR_CREATED');
    h.orchestrator.approvePR(a.id);
    await h.orchestrator.whenIdle();

    expect(h.events.filter((e) => e.type === 'commit' && e.taskId === b.id)).toHaveLength(3);
    const ev = overlaps(h);
    expect(ev.map((e) => e.files)).toEqual([['api.ts'], ['api.ts', 'util.ts']]);
    expect(ev[0]!.crossEventId).toBe(ev[1]!.crossEventId);
    const rows = h.crossEvents.list({ kind: 'overlap' });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toEqual({ projectId: h.project.id, files: ['api.ts', 'util.ts'] });
  });

  it('after the row was dismissed, only files not reported before open a new row', async () => {
    const fail = (m: string) => reviewJson('fail', [{ file: 'x.ts', line: 1, severity: 'major', message: m }]);
    h = harness(
      { a: [{ 'api.ts': 'a\n', 'util.ts': 'a\n' }], b: [{ 'api.ts': 'b1\n' }, { 'api.ts': 'b2\n' }, { 'util.ts': 'b3\n' }] },
      { b: [fail('first'), fail('second'), reviewJson('pass')] },
    );
    h.events.length = 0;
    // Dismiss the row as soon as it appears (B-058 will do this through its decision API).
    h.orchestrator.subscribe((e) => {
      if (e.type === 'overlap_detected' && h!.crossEvents.get(e.crossEventId)!.status === 'open') h!.crossEvents.update(e.crossEventId, { status: 'dismissed', decision: { action: 'ignore' } });
    });
    const a = h.orchestrator.createTask({ projectId: h.project.id, description: 'task [a]', approvePR: true });
    await until(awaitingPr(h, a.id));
    const b = h.orchestrator.createTask({ projectId: h.project.id, description: 'task [b]', maxIterations: 5 });
    await until(() => h!.tasks.get(b.id)!.state === 'PR_CREATED');
    h.orchestrator.approvePR(a.id);
    await h.orchestrator.whenIdle();

    expect(overlaps(h).map((e) => e.files)).toEqual([['api.ts'], ['api.ts', 'util.ts']]);
    const rows = h.crossEvents.list({ taskId: b.id });
    expect(rows.map((r) => [r.status, r.payload])).toEqual([
      ['dismissed', { projectId: h.project.id, files: ['api.ts'] }],
      ['dismissed', { projectId: h.project.id, files: ['api.ts', 'util.ts'] }],
    ]);
    expect(rows[0]!.decision).toEqual({ action: 'ignore' });
  });
});
