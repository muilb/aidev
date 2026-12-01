import { describe, expect, it } from 'vitest';
import { agentActor, reviewJson } from '../../src/index.js';
import { createHarness } from '../helpers.js';

describe('orchestrator: Claude as reviewer (AIDEV_REVIEWER=claude)', () => {
  it('labels reviewer events with the vendor that ran, and keeps sessions separate', async () => {
    const h = createHarness({
      provider: {
        id: 'claude',
        phases: {
          plan: { finalText: '1. do it', sessionId: 'impl-1' },
          implement: { finalText: 'done', sessionId: 'impl-1', files: { 'src/hello.txt': 'hello\n' } },
        },
      },
      reviewer: {
        id: 'claude',
        phases: { review: [{ finalText: 'not json', sessionId: 'rev-1' }, { finalText: reviewJson('pass'), sessionId: 'rev-1' }] },
      },
    });
    try {
      const task = await h.run();
      expect([task.state, task.endReason, task.endDetail]).toEqual(['PR_CREATED', null, null]);
      // independent reviewer session: first review starts fresh, the parse retry resumes the reviewer's own session
      expect(h.reviewer.calls.map((c) => c.sessionId)).toEqual([undefined, 'rev-1']);
      expect(h.implementer.calls.filter((c) => c.phase === 'implement').map((c) => c.sessionId)).toEqual(['impl-1']);

      const audit = h.audit.list({ taskId: task.id });
      const reviewerRows = audit.filter((e) => (e.payload as { role?: string }).role === 'reviewer');
      expect(reviewerRows.length).toBeGreaterThan(0);
      for (const e of reviewerRows) {
        expect(e.actor).toBe('claude');
        expect(e.payload).toMatchObject({ role: 'reviewer', providerId: 'claude' });
      }
      expect(audit.some((e) => e.actor === 'codex')).toBe(false);
      expect(audit.filter((e) => e.type === 'review')).toHaveLength(2);
      expect(h.audit.verify().ok).toBe(true);
    } finally {
      h.close();
    }
  });

  it('agentActor: vendor for real providers, role mapping for the fake (D-27)', () => {
    expect(agentActor('reviewer', { id: 'claude' })).toBe('claude');
    expect(agentActor('reviewer', { id: 'codex' })).toBe('codex');
    expect(agentActor('reviewer', { id: 'fake' })).toBe('codex');
    expect(agentActor('implementer', { id: 'fake' })).toBe('claude');
  });
});
