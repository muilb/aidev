/* B-102 (D-172): the question-and-answer thread of a task at an approval, read from the audit log. */

export const ASK_TYPES = ['awaiting_approval', 'agent_question', 'agent_answer', 'agent_answer_failed'] as const;

export interface AskEntry {
  askId: number;
  kind: 'plan' | 'pr';
  question: string;
  askedAt: string;
  /** Absent while the agent is answering. */
  answer?: string;
  /** Set instead of `answer` when no answer came: why. */
  failed?: { reason: string; detail: string };
  answeredAt?: string;
}

/**
 * The questions of the latest approval wait, oldest first: every `awaiting_approval` starts a new thread (a rejected plan
 * is planned again, and the questions about the old plan no longer apply).
 */
export function askThread(events: readonly { type: string; ts: string; payload: unknown }[]): AskEntry[] {
  let thread: AskEntry[] = [];
  for (const e of events) {
    const p = (e.payload ?? {}) as { kind?: 'plan' | 'pr'; askId?: number; question?: string; answer?: string; reason?: string; detail?: string };
    if (e.type === 'awaiting_approval') thread = [];
    else if (e.type === 'agent_question' && typeof p.askId === 'number') thread.push({ askId: p.askId, kind: p.kind === 'pr' ? 'pr' : 'plan', question: String(p.question ?? ''), askedAt: e.ts });
    else if (e.type === 'agent_answer' || e.type === 'agent_answer_failed') {
      const q = thread.find((x) => x.askId === p.askId);
      if (!q) continue;
      q.answeredAt = e.ts;
      if (e.type === 'agent_answer') q.answer = String(p.answer ?? '');
      else q.failed = { reason: String(p.reason ?? 'agent_error'), detail: String(p.detail ?? '') };
    }
  }
  return thread;
}
