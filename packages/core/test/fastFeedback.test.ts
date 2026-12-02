import { afterEach, describe, expect, it } from 'vitest';
import { fakeScenario, parsePhaseMarker, type AgentEvent, type AgentRunInput, type EditGateResult, type GateSession, type OrchestratorEvent } from '../src/index.js';
import { createHarness, type Harness } from './helpers.js';

let h: Harness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
});

/**
 * B-048: the TaskRunner gives the implement turn an `onEdit` callback when the gate session has `on: edit`
 * gates, and records `fast_feedback`. The provider is the fake, wrapped to call `onEdit` on each file change.
 */
function setup(editGates: boolean) {
  const harness = createHarness({ provider: fakeScenario('pass') });
  h = harness;
  const edits: { file: string; iteration?: number }[] = [];
  const phasesWithOnEdit: string[] = [];
  const init = harness.gates.init.bind(harness.gates);
  harness.gates.init = async (input) => {
    const s: GateSession = await init(input);
    return {
      ...s,
      hasEditGates: () => editGates,
      runOnEdit: async (file, _signal, info): Promise<EditGateResult[]> => {
        edits.push({ file, ...(info?.iteration !== undefined ? { iteration: info.iteration } : {}) });
        return [
          { gate: 'lint', status: 'fail', summary: 'bad', findings: [{ file, line: 1, severity: 'minor', message: 'x' }], durationMs: 3 },
          { gate: 'slow', status: 'timeout', summary: 'skipped', findings: [], durationMs: 5000 },
        ];
      },
    };
  };
  const run = harness.implementer.run.bind(harness.implementer);
  harness.implementer.run = async function* (input: AgentRunInput): AsyncIterable<AgentEvent> {
    if (input.onEdit) phasesWithOnEdit.push(parsePhaseMarker(input.prompt)?.phase ?? '?');
    for await (const e of run(input)) {
      if (e.type === 'file_change' && input.onEdit) await input.onEdit(e.path, input.signal);
      yield e;
    }
  };
  return { harness, edits, phasesWithOnEdit };
}

const feedback = (events: OrchestratorEvent[]) => events.filter((e) => e.type === 'fast_feedback') as Extract<OrchestratorEvent, { type: 'fast_feedback' }>[];

describe('fast feedback on edit (B-048)', () => {
  it('implement turns get onEdit; each write is audited as fast_feedback; the task still completes as before', async () => {
    const { harness, edits, phasesWithOnEdit } = setup(true);
    const task = await harness.run();
    expect([task.state, task.endReason, task.endDetail]).toEqual(['PR_CREATED', null, null]);
    expect(phasesWithOnEdit.length).toBeGreaterThan(0);
    expect(new Set(phasesWithOnEdit)).toEqual(new Set(['implement']));
    expect(edits.length).toBeGreaterThan(0);
    const ff = feedback(harness.events);
    expect(ff).toHaveLength(edits.length);
    expect(ff[0]).toMatchObject({
      taskId: task.id,
      iteration: 1,
      file: edits[0]!.file,
      results: [
        { gate: 'lint', status: 'fail', findings: 1 },
        { gate: 'slow', status: 'timeout', findings: 0 },
      ],
    });
    expect(ff[0]!.durationMs).toBeGreaterThanOrEqual(0);
    expect(edits[0]!.iteration).toBe(1);
  });

  it('no on: edit gate → no onEdit and no fast_feedback', async () => {
    const { harness, phasesWithOnEdit } = setup(false);
    await harness.run();
    expect(phasesWithOnEdit).toEqual([]);
    expect(feedback(harness.events)).toEqual([]);
  });
});
