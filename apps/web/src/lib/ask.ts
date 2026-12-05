/* B-102 (D-172): asking the agent a question at an approval. Pure helpers; component: board/AskAgent.tsx. */

export interface AskEntry {
  askId: number;
  kind: AskKind;
  question: string;
  askedAt: string;
  answer?: string;
  failed?: { reason: string; detail: string };
  answeredAt?: string;
}

/** Where a question is asked: at a plan / PR approval, after the session ended FAILED / STOPPED (D-173), or about a coordinator's open proposal (D-174). */
export type AskKind = 'plan' | 'pr' | 'ended' | 'proposal';

export const MAX_QUESTION_LENGTH = 4000;

const ASK_ERRORS: Record<string, string> = {
  not_waiting: 'This session is running again or has finished, so the agent cannot be asked right now.',
  no_worktree: 'This session has no worktree (it ended before one was created, or it was removed), so the agent has nothing to look at.',
  not_found: 'This proposal no longer exists.',
  coordinator_busy: 'The coordinator is in the middle of a turn. Ask again in a moment, when it has finished.',
  ask_in_progress: 'The agent is still answering. Wait for the answer, then ask or decide.',
  limit: 'You reached the number of questions for this stop. Decide now (approve, reject with a comment, or resume with a note).',
  budget: 'The token budget of this session is used up, so the agent cannot answer.',
  stopped: 'The session was stopped before the agent answered.',
  read_only: 'The agent changed files while answering. The changes were discarded and the answer was not kept. Ask again, or decide.',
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
  return { text: 'Answering…', tone: 'pending' };
}

/** The question can be sent: not empty, not too long, nothing being answered. */
export function canAsk(question: string, busy: boolean): boolean {
  const q = question.trim();
  return !busy && q.length > 0 && q.length <= MAX_QUESTION_LENGTH;
}

/** "Ask the agent" / "Ask the agent · 2" (how many questions the thread holds). */
export const askButtonLabel = (count: number): string => (count > 0 ? `Ask the agent · ${count}` : 'Ask the agent');

/** The session ended in a way the agent can be asked about (D-173): FAILED / STOPPED, not a coordinator, worktree known. */
export function canAskEnded(task: { state: string; kind?: string; worktreePath?: string | null }): boolean {
  return (task.state === 'FAILED' || task.state === 'STOPPED') && task.kind !== 'coordinator' && !!task.worktreePath;
}

const ASK_PLACEHOLDER: Record<AskKind, string> = {
  plan: 'Ask about the plan. The agent answers and changes nothing.',
  pr: 'Ask about the change. The agent answers and changes nothing.',
  ended: 'Ask why it ended or what is left to do. The agent answers and changes nothing.',
  proposal: 'Ask about this proposal. The coordinator answers and changes nothing.',
};
export const askPlaceholder = (kind: AskKind): string => ASK_PLACEHOLDER[kind];
/** The line next to the send button: what stays as it is. */
export const askHint = (kind: AskKind): string =>
  kind === 'ended' ? 'Ctrl+Enter sends · the session stays ended until you resume it' : kind === 'proposal' ? 'Ctrl+Enter sends · an answer never changes the proposal: use "Revise…" to get a new one' : kind === 'plan' ? 'Ctrl+Enter sends · an answer never changes the plan: use "Revise plan…" to have it planned again' : 'Ctrl+Enter sends · an answer never changes the code: use "Request changes…" to have it changed';
/** Who answers: the coordinator for a proposal, else the session's agent. */
export const askWho = (kind: AskKind): string => (kind === 'proposal' ? 'coordinator' : 'agent');
/** "Ask the coordinator" / "Ask the coordinator · 2". */
export const askCoordinatorLabel = (count: number): string => (count > 0 ? `Ask the coordinator · ${count}` : 'Ask the coordinator');

/** A piece of an answer: plain text, `**bold**` or `` `code` `` (agents answer in light Markdown; the rest is shown as written). */
export interface AnswerPart {
  text: string;
  style?: 'bold' | 'code';
}

/** Split an answer into plain, bold and code pieces. Unclosed markers stay as plain text. */
export function answerParts(text: string): AnswerPart[] {
  const out: AnswerPart[] = [];
  const re = /`([^`\n]+)`|\*\*([^*\n]+?)\*\*/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push(m[1] !== undefined ? { text: m[1], style: 'code' } : { text: m[2]!, style: 'bold' });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** D-175: what "Revise…" starts with: the user's last question (it is often the change they want), else empty. */
export function reviseDraft(thread: readonly Pick<AskEntry, 'question'>[]): string {
  return thread.at(-1)?.question ?? '';
}
