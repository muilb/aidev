import { describe, expect, it } from 'vitest';
import { applyEvents, emptyTimeline } from './timeline';
import { buildStepper, itemDomId, stepAnchorId, totalTokens } from './stepper';
import type { TaskSummary, WireEvent } from './types';

let n = 0;
const ev = (type: string, data: unknown): WireEvent => ({ id: ++n, ts: '2026-01-01T00:00:00Z', type, data });
const agent = (phase: string, role = 'implementer') => ev('agent_prompt', { role, phase, providerId: 'fake', prompt: 'p', iteration: 1 });

const summary: TaskSummary = {
  state: 'IMPLEMENTING',
  iterations: 2,
  steps: [
    { key: 'plan', status: 'done', iteration: null },
    { key: 'approval', status: 'skipped', iteration: null },
    { key: 'implement', status: 'running', iteration: 2 },
    { key: 'gates', status: 'pending', iteration: null },
    { key: 'review', status: 'pending', iteration: 2 },
    { key: 'pr', status: 'pending', iteration: null },
  ],
  tokens: { byTurn: [], byRole: { implementer: { inputTokens: 0, outputTokens: 0 }, reviewer: { inputTokens: 0, outputTokens: 0 } }, total: { inputTokens: 100, outputTokens: 50 } },
  diff: null,
};

describe('stepper', () => {
  it('maps steps to the newest matching timeline item', () => {
    n = 0;
    const m = applyEvents(emptyTimeline, [agent('plan'), agent('implement'), ev('gate_results', { stage: 'g1', results: [], iteration: 1 }), agent('implement')]);
    expect(stepAnchorId('plan', m)).toBe(1);
    expect(stepAnchorId('implement', m)).toBe(4);
    expect(stepAnchorId('gates', m)).toBe(3);
    expect(stepAnchorId('review', m)).toBeUndefined();
  });

  it('builds labelled steps with rounds only for repeating steps', () => {
    n = 0;
    const m = applyEvents(emptyTimeline, [agent('plan'), agent('implement')]);
    const steps = buildStepper(summary, m);
    expect(steps.map((s) => s.label)).toEqual(['Plan', 'Approval', 'Implement', 'Gates', 'Review', 'PR']);
    expect(steps[2]).toMatchObject({ status: 'running', round: 'round 2', anchor: itemDomId(2) });
    expect(steps[0]!.round).toBeUndefined();
    expect(steps[1]!.anchor).toBeUndefined();
  });

  it('omits rounds for a single-round task and handles a missing summary', () => {
    expect(buildStepper({ ...summary, iterations: 1 }, emptyTimeline)[2]!.round).toBeUndefined();
    expect(buildStepper(undefined, emptyTimeline)).toEqual([]);
    expect(totalTokens(summary)).toBe(150);
    expect(totalTokens(undefined)).toBe(0);
  });
});
