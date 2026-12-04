/* B-102 (D-172): asking the agent a question at an approval. Pure helpers; component: board/AskAgent.tsx. */

export interface AskEntry {
  askId: number;
  kind: 'plan' | 'pr';
  question: string;
  askedAt: string;
  answer?: string;
  failed?: { reason: string; detail: string };
  answeredAt?: string;
}

export const MAX_QUESTION_LENGTH = 4000;

const ASK_ERRORS: Record<string, string> = {
  not_waiting: 'This session is no longer waiting for an approval, so there is nothing to ask about.',
  ask_in_progress: 'The agent is still answering. Wait for the answer, then ask or decide.',
  limit: 'You reached the number of questions for this approval. Decide now, or reject with a comment.',
  budget: 'The token budget of this session is used up, so the agent cannot answer.',
  stopped: 'The session was stopped before the agent answered.',
  read_only: 'The agent changed files while answering. The changes were discarded and the answer was not kept. Ask again, or reject with a comment.',
  agent_error: 'The agent could not answer.',
};

/** Message for a failed ask: by the server's `code` (with its detail for an agent error), else the error text. */
export function describeAskError(err: unknown): string {
  const e = err as { body?: { code?: string; error?: string }; message?: string } | null;
  const code = e?.body?.code;
  if (code && ASK_ERRORS[code]) return code === 'agent_error' && e?.body?.error ? `${ASK_ERRORS[code]} ${e.body.error}` : ASK_ERRORS[code];
  return e?.message ?? String(err);
}

/** What the thread shows for a question without an answer: why it failed, or that the agent is working on it. */
export function askStatus(a: Pick<AskEntry, 'answer' | 'failed'>): { text: string; tone: 'answer' | 'failed' | 'pending' } {
  if (a.answer !== undefined) return { text: a.answer, tone: 'answer' };
  if (a.failed) return { text: ASK_ERRORS[a.failed.reason] ?? a.failed.detail ?? 'No answer.', tone: 'failed' };
  return { text: 'The agent is answering…', tone: 'pending' };
}

/** The question can be sent: not empty, not too long, nothing being answered. */
export function canAsk(question: string, busy: boolean): boolean {
  const q = question.trim();
  return !busy && q.length > 0 && q.length <= MAX_QUESTION_LENGTH;
}

/** "Ask the agent" / "Ask the agent · 2" (how many questions the thread holds). */
export const askButtonLabel = (count: number): string => (count > 0 ? `Ask the agent · ${count}` : 'Ask the agent');
