/* B-102 (D-172): the question-and-answer thread of a task at an approval, read from the audit log. */

export const ASK_TYPES = ['awaiting_approval', 'task_finished', 'task_resumed', 'agent_question', 'agent_answer', 'agent_answer_failed'] as const;

export interface AskEntry {
  askId: number;
  /** Where it was asked: at a plan / PR approval, or after the session ended FAILED / STOPPED. */
  kind: 'plan' | 'pr' | 'ended' | 'proposal';
  question: string;
  askedAt: string;
  /** Absent while the agent is answering. */
  answer?: string;
  /** Set instead of `answer` when no answer came: why. */
  failed?: { reason: string; detail: string };
  answeredAt?: string;
  /** B-108: the roster agent that answered (the one that did the last plan / writing turn); absent = the session's implementer. */
  agent?: string;
}

/**
 * The questions of the latest stop point, oldest first. A new thread starts with every `awaiting_approval` (a rejected plan
 * is planned again, and the questions about the old plan no longer apply), when the session ends (`task_finished`: what
 * follows is about the ended session) and when it is resumed.
 */
export function askThread(events: readonly { type: string; ts: string; payload: unknown }[], proposalId?: number): AskEntry[] {
  let thread: AskEntry[] = [];
  for (const e of events) {
    const p = (e.payload ?? {}) as { kind?: AskEntry['kind']; proposalId?: number; askId?: number; question?: string; answer?: string; reason?: string; detail?: string; agent?: string };
    // D-174: questions about a proposal are a thread of their own (per proposal, never reset: it ends with the decision).
    if (proposalId !== undefined ? p.proposalId !== proposalId : p.proposalId !== undefined) continue;
    if (e.type === 'awaiting_approval' || e.type === 'task_finished' || e.type === 'task_resumed') thread = [];
    else if (e.type === 'agent_question' && typeof p.askId === 'number') thread.push({ askId: p.askId, kind: p.kind === 'pr' || p.kind === 'ended' || p.kind === 'proposal' ? p.kind : 'plan', question: String(p.question ?? ''), askedAt: e.ts });
    else if (e.type === 'agent_answer' || e.type === 'agent_answer_failed') {
      const q = thread.find((x) => x.askId === p.askId);
      if (!q) continue;
      q.answeredAt = e.ts;
      if (typeof p.agent === 'string' && p.agent) q.agent = p.agent;
      if (e.type === 'agent_answer') q.answer = String(p.answer ?? '');
      else q.failed = { reason: String(p.reason ?? 'agent_error'), detail: String(p.detail ?? '') };
    }
  }
  return thread;
}
