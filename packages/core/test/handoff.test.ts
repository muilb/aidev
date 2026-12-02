/**
 * B-060: handoff of review findings between sessions of one project (maxPerProject 2).
 * B waits (its first review turn is held) while A's review fails on a file B also changed.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { reviewJson, type FakeCall, type FakeTurn, type OrchestratorEvent } from '../src/index.js';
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

const FINDING = { file: 'api.ts', line: 3, severity: 'major' as const, message: 'api.ts: missing null check' };

function scenario(findingFile = 'api.ts') {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const script = async (call: FakeCall): Promise<FakeTurn> => {
    const isA = call.prompt.includes('[a]');
    if (call.phase === 'plan') return { finalText: '1. do it' };
    if (call.phase === 'implement') return { files: isA ? { 'api.ts': 'a\n' } : { 'api.ts': `b${call.iteration}\n`, 'b.ts': 'b\n' } };
    if (isA) return { finalText: (call.iteration ?? 1) === 1 ? reviewJson('fail', [{ ...FINDING, file: findingFile }]) : reviewJson('pass') };
    if ((call.iteration ?? 1) === 1) {
      await held;
      return { finalText: reviewJson('fail', [{ file: 'b.ts', line: 1, severity: 'major', message: 'b.ts: own problem' }]) };
    }
    return { finalText: reviewJson('pass') };
  };
  h = createHarness({ provider: { script }, config: { maxParallel: 2, maxPerProject: 2 } });
  return { release };
}

type Of<T extends OrchestratorEvent['type']> = Extract<OrchestratorEvent, { type: T }>;
const ofType = <T extends OrchestratorEvent['type']>(x: Harness, t: T) => x.events.filter((e): e is Of<T> => e.type === t);

/** B is running (its review held) and A's first review is done. */
async function start(findingFile?: string) {
  const { release } = scenario(findingFile);
  const x = h!;
  const b = x.orchestrator.createTask({ projectId: x.project.id, description: 'task [b]' });
  await until(() => x.events.some((e) => e.type === 'diff' && e.taskId === b.id));
  const a = x.orchestrator.createTask({ projectId: x.project.id, description: 'task [a]' });
  await until(() => x.events.some((e) => e.type === 'review' && e.taskId === a.id));
  return { a, b, release };
}

const implementCalls = (x: Harness) => x.implementer.calls.filter((c) => c.phase === 'implement' && c.prompt.includes('[b]'));

describe('handoff (B-060)', () => {
  it('review finding in a file the other running task changed → one open handoff row + handoff_proposed on B', async () => {
    const { a, b, release } = await start();
    const rows = h!.crossEvents.list({ kind: 'handoff' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'open', taskIds: [a.id, b.id].sort() });
    expect(rows[0]!.payload).toMatchObject({ from: a.id, to: b.id, files: ['api.ts'], findings: [{ file: 'api.ts', message: FINDING.message }] });
    const ev = ofType(h!, 'handoff_proposed');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ taskId: b.id, from: a.id, crossEventId: rows[0]!.id, files: ['api.ts'], findingCount: 1 });
    release();
    await h!.orchestrator.whenIdle();
    expect(h!.crossEvents.list({ kind: 'handoff' })).toHaveLength(1);
  });

  it('a finding in a file B did not change → nothing', async () => {
    const { release } = await start('other.ts');
    expect(h!.crossEvents.list({ kind: 'handoff' })).toHaveLength(0);
    expect(ofType(h!, 'handoff_proposed')).toHaveLength(0);
    release();
    await h!.orchestrator.whenIdle();
  });

  it('not decided → the next implement prompt of B is unchanged', async () => {
    const { release } = await start();
    release();
    await h!.orchestrator.whenIdle();
    const prompts = implementCalls(h!);
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    for (const p of prompts) expect(p.prompt).not.toContain('Findings from session');
    expect(ofType(h!, 'handoff_applied')).toHaveLength(0);
    expect(h!.crossEvents.list({ kind: 'handoff' })[0]!.status).toBe('open');
  });

  it('approve → the next implement prompt of B carries the finding "from session #A", once; handoff_applied', async () => {
    const { a, b, release } = await start();
    const row = h!.crossEvents.list({ kind: 'handoff' })[0]!;
    const done = h!.orchestrator.decideCrossEvent(row.id, { action: 'approve' });
    expect(done).toMatchObject({ status: 'resolved', decision: { action: 'approve' } });
    release();
    await h!.orchestrator.whenIdle();
    const prompts = implementCalls(h!);
    expect(prompts[0]!.prompt).not.toContain('Findings from session'); // round 1 ran before the decision
    expect(prompts[1]!.prompt).toContain(`## Findings from session #${h!.tasks.get(a.id)!.seq}`);
    expect(prompts[1]!.prompt).toContain(FINDING.message);
    for (const p of prompts.slice(2)) expect(p.prompt).not.toContain('Findings from session');
    const applied = ofType(h!, 'handoff_applied');
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({ taskId: b.id, from: a.id, crossEventId: row.id, findingCount: 1 });
    expect(h!.audit.list({ taskId: b.id }).some((e) => e.type === 'handoff_applied')).toBe(true);
  });

  it('reject → nothing inserted; cross_event_decided audited on both tasks', async () => {
    const { a, b, release } = await start();
    const row = h!.crossEvents.list({ kind: 'handoff' })[0]!;
    const done = h!.orchestrator.decideCrossEvent(row.id, { action: 'reject' });
    expect(done).toMatchObject({ status: 'dismissed', decision: { action: 'reject' } });
    release();
    await h!.orchestrator.whenIdle();
    for (const p of implementCalls(h!)) expect(p.prompt).not.toContain('Findings from session');
    expect(ofType(h!, 'handoff_applied')).toHaveLength(0);
    for (const id of [a.id, b.id]) {
      expect(h!.audit.list({ taskId: id }).some((e) => e.type === 'cross_event_decided' && (e.payload as { action: string }).action === 'reject')).toBe(true);
    }
  });

  it('wrong action for the kind, and a second decision → errors', async () => {
    const { release } = await start();
    const row = h!.crossEvents.list({ kind: 'handoff' })[0]!;
    expect(() => h!.orchestrator.decideCrossEvent(row.id, { action: 'sequence' })).toThrow(/approved or rejected/);
    h!.orchestrator.decideCrossEvent(row.id, { action: 'reject' });
    expect(() => h!.orchestrator.decideCrossEvent(row.id, { action: 'approve' })).toThrow(/already/);
    release();
    await h!.orchestrator.whenIdle();
  });
});
