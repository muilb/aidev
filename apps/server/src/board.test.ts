import { describe, expect, it } from 'vitest';
import { reduceAuditEvent } from './board.js';

describe('reduceAuditEvent (B-071)', () => {
  it('keeps only what the swimlane reads and drops bodies', () => {
    expect(reduceAuditEvent('agent_prompt', { role: 'implementer', providerId: 'fake', phase: 'implement', iteration: 2, prompt: 'x'.repeat(1000), model: 'm' })).toEqual({ role: 'implementer', providerId: 'fake', phase: 'implement', iteration: 2 });
    expect(reduceAuditEvent('gate_results', { stage: 'g1', iteration: 1, attempt: 1, results: [{ status: 'pass' }, { status: 'fail' }] })).toMatchObject({ stage: 'g1', status: 'fail' });
    expect(reduceAuditEvent('gate_results', { stage: 'g1', iteration: 1, attempt: 1, results: [{ status: 'pass' }] })).toMatchObject({ status: 'pass' });
    expect(reduceAuditEvent('review', { iteration: 1, attempt: 1, providerId: 'fake', review: { verdict: 'fail', findings: [{}] } })).toEqual({ iteration: 1, attempt: 1, providerId: 'fake', verdict: 'fail', parseError: false });
    expect(reduceAuditEvent('finding_check', { finding: { message: 'long' }, resolution: { resolved: true, source: 'jev', confidence: 0.9 } })).toEqual({ resolution: { source: 'jev', confidence: 0.9 } });
  });

  it('returns null for event types the swimlane does not use', () => {
    expect(reduceAuditEvent('agent_event', { event: {} })).toBeNull();
    expect(reduceAuditEvent('diff', { diff: { patch: 'big' } })).toBeNull();
  });
});

describe('reduceAuditEvent, several reviewers (B-070)', () => {
  it('keeps the reviewer and vote of a review event', () => {
    expect(reduceAuditEvent('review', { iteration: 1, attempt: 1, providerId: 'copilot', agent: 'sec', vote: true, review: { verdict: 'pass', findings: [] } })).toEqual({ iteration: 1, attempt: 1, providerId: 'copilot', verdict: 'pass', parseError: false, agent: 'sec', vote: true });
  });

  it('reduces review_merged to the step, rule, verdicts (no findings or error text)', () => {
    expect(
      reduceAuditEvent('review_merged', { iteration: 2, step: 'review', merge: 'majority', verdict: 'fail', verdicts: [{ agent: 'a', providerId: 'x', verdict: 'pass', error: 'e' }, { agent: 'b', verdict: 'error', error: 'boom' }], findings: [{ message: 'long' }], error: 'b failed' }),
    ).toEqual({ iteration: 2, step: 'review', merge: 'majority', verdict: 'fail', verdicts: [{ agent: 'a', verdict: 'pass' }, { agent: 'b', verdict: 'error' }], error: true });
  });
});
