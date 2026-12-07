import { describe, expect, it } from 'vitest';
import { askThread } from './asks.js';

const ev = (type: string, payload: unknown, ts = '2026-12-04T10:00:00Z') => ({ type, ts, payload });

describe('askThread (B-102)', () => {
  it('pairs questions with their answers or failures, oldest first; an open question has neither', () => {
    const t = askThread([
      ev('awaiting_approval', { kind: 'plan' }),
      ev('agent_question', { kind: 'plan', askId: 1, question: 'why?' }, 't1'),
      ev('agent_answer', { kind: 'plan', askId: 1, answer: 'because' }, 't2'),
      ev('agent_question', { kind: 'plan', askId: 2, question: 'sure?' }, 't3'),
      ev('agent_answer_failed', { kind: 'plan', askId: 2, reason: 'read_only', detail: 'changed a.ts' }, 't4'),
      ev('agent_question', { kind: 'plan', askId: 3, question: 'and now?' }, 't5'),
    ]);
    expect(t).toEqual([
      { askId: 1, kind: 'plan', question: 'why?', askedAt: 't1', answer: 'because', answeredAt: 't2' },
      { askId: 2, kind: 'plan', question: 'sure?', askedAt: 't3', failed: { reason: 'read_only', detail: 'changed a.ts' }, answeredAt: 't4' },
      { askId: 3, kind: 'plan', question: 'and now?', askedAt: 't5' },
    ]);
  });
  it('B-108: an answer names the roster agent that gave it; the session’s implementer has no name', () => {
    const t = askThread([
      ev('awaiting_approval', { kind: 'plan' }),
      ev('agent_question', { kind: 'plan', askId: 1, question: 'why?' }, 't1'),
      ev('agent_answer', { kind: 'plan', askId: 1, answer: 'because', agent: 'planner', providerId: 'claude' }, 't2'),
      ev('agent_question', { kind: 'plan', askId: 2, question: 'sure?' }, 't3'),
      ev('agent_answer', { kind: 'plan', askId: 2, answer: 'yes', providerId: 'claude' }, 't4'),
    ]);
    expect(t.map((a) => a.agent)).toEqual(['planner', undefined]);
  });
  it('a new approval wait starts a new thread (ids start again at 1)', () => {
    const t = askThread([
      ev('awaiting_approval', { kind: 'plan' }),
      ev('agent_question', { kind: 'plan', askId: 1, question: 'old plan?' }),
      ev('agent_answer', { kind: 'plan', askId: 1, answer: 'old' }),
      ev('awaiting_approval', { kind: 'pr' }),
      ev('agent_question', { kind: 'pr', askId: 1, question: 'the diff?' }),
    ]);
    expect(t).toEqual([{ askId: 1, kind: 'pr', question: 'the diff?', askedAt: '2026-12-04T10:00:00Z' }]);
    expect(askThread([])).toEqual([]);
    expect(askThread([ev('agent_answer', { askId: 9, answer: 'orphan' })])).toEqual([]);
  });
  it('a session that ended starts a new thread (kind `ended`); a resume clears it', () => {
    const base = [
      ev('awaiting_approval', { kind: 'plan' }),
      ev('agent_question', { kind: 'plan', askId: 1, question: 'before' }),
      ev('task_finished', { state: 'FAILED' }),
      ev('agent_question', { kind: 'ended', askId: 1, question: 'why?' }, 't1'),
      ev('agent_answer', { kind: 'ended', askId: 1, answer: 'gates' }, 't2'),
    ];
    expect(askThread(base)).toEqual([{ askId: 1, kind: 'ended', question: 'why?', askedAt: 't1', answer: 'gates', answeredAt: 't2' }]);
    expect(askThread([...base, ev('task_resumed', {})])).toEqual([]);
  });
  it('questions about a proposal are a thread per proposal and stay out of the task thread', () => {
    const events = [
      ev('agent_question', { kind: 'proposal', proposalId: 7, askId: 1, question: 'why split?' }, 't1'),
      ev('agent_answer', { kind: 'proposal', proposalId: 7, askId: 1, answer: 'smaller PRs' }, 't2'),
      ev('awaiting_approval', { kind: 'plan' }),
      ev('agent_question', { kind: 'proposal', proposalId: 8, askId: 1, question: 'other' }, 't3'),
    ];
    expect(askThread(events, 7)).toEqual([{ askId: 1, kind: 'proposal', question: 'why split?', askedAt: 't1', answer: 'smaller PRs', answeredAt: 't2' }]);
    expect(askThread(events, 8)).toHaveLength(1);
    expect(askThread(events)).toEqual([]);
  });
});
