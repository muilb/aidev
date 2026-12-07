/* B-102 (D-172): asking the agent a question at an approval. Pure helpers; component: board/AskAgent.tsx. */

export interface AskEntry {
  askId: number;
  kind: AskKind;
  question: string;
  askedAt: string;
  answer?: string;
  failed?: { reason: string; detail: string };
  answeredAt?: string;
  /** B-108: the roster agent that answered; absent = the session's implementer. */
  agent?: string;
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
/**
 * B-107: what the next question to a session will cost, in input tokens. `upTo`: the number is everything its last turn
 * read (the conversation once per model call), so the question costs less than that; else it is the size of the
 * conversation after that turn, which is what a question reads.
 */
export interface AskCost {
  tokens: number;
  upTo: boolean;
}

/**
 * B-107: what a question costs, said before it is sent. To answer, the session's agent is given its whole conversation
 * again, so one question uses about as many input tokens as the conversation is long (seen with a real provider: 37k
 * for a one-line question to a session whose plan turn had read 24k). Undefined for a coordinator (its turns start from
 * a short summary, D-154).
 */
export function askCostNote(kind: AskKind, cost?: AskCost): string | undefined {
  if (kind === 'proposal') return undefined;
  const size = !cost || cost.tokens <= 0 ? 'about as many input tokens as its last turn, often tens of thousands' : cost.upTo ? `up to ${compactTokens(cost.tokens)} input tokens (what its last turn read in all)` : `about ${compactTokens(cost.tokens)} input tokens (the size of the session after its last turn)`;
  return `Each question makes the agent read the whole session again: ${size}. They count in the session's tokens and its token budget.`;
}

const compactTokens = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));

/**
 * The estimate for `askCostNote`, from the summary: the session's last agent turn (the implementer's) that reported
 * tokens. Its `contextTokens` when the provider gives them; else its total input, as an upper bound (a turn with many
 * tool calls reads the conversation many times: 320k in a real run whose conversation was a fraction of that).
 * Undefined when no turn ran. A Claude turn that was interrupted still reports the model calls it finished (B-109).
 */
export function askCost(summary: { tokens: { byTurn: readonly { role: string; inputTokens: number; contextTokens?: number }[] } } | undefined): AskCost | undefined {
  const turn = summary?.tokens.byTurn.filter((t) => t.role === 'implementer' && t.inputTokens > 0).at(-1);
  if (!turn) return undefined;
  return turn.contextTokens && turn.contextTokens > 0 ? { tokens: turn.contextTokens, upTo: false } : { tokens: turn.inputTokens, upTo: true };
}

/** Who answers: the coordinator for a proposal, else the session's agent. B-108: with `agent`, the roster agent that answered is named ("@planner"). */
export const askWho = (kind: AskKind, agent?: string): string => (kind === 'proposal' ? 'coordinator' : agent ? `@${agent}` : 'agent');
/** "Ask the coordinator" / "Ask the coordinator · 2". */
export const askCoordinatorLabel = (count: number): string => (count > 0 ? `Ask the coordinator · ${count}` : 'Ask the coordinator');

/** A piece of an answer: plain text, `**bold**` or `` `code` `` (agents answer in light Markdown; the rest is shown as written). */
export interface AnswerPart {
  text: string;
  style?: 'bold' | 'code';
  /** Code that stands inside `**bold**`. */
  bold?: boolean;
}

/** Split an answer into plain, bold and code pieces. Unclosed markers stay as plain text. */
export function answerParts(text: string): AnswerPart[] {
  const out: AnswerPart[] = [];
  const re = /`([^`\n]+)`|\*\*([^*\n]+?)\*\*/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    if (m[1] !== undefined) out.push({ text: m[1], style: 'code' });
    // B-107: code inside bold ("**Data (`app.js`)**", a usual plan heading) is code, not backticks in bold text.
    else for (const [i, piece] of m[2]!.split(/`([^`\n]+)`/).entries()) if (piece) out.push(i % 2 ? { text: piece, style: 'code', bold: true } : { text: piece, style: 'bold' });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** D-175: what "Revise…" starts with: the user's last question (it is often the change they want), else empty. */
export function reviseDraft(thread: readonly Pick<AskEntry, 'question'>[]): string {
  return thread.at(-1)?.question ?? '';
}
