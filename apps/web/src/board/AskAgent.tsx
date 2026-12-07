import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { Markdown } from '../Markdown';
import { reviseDraft, askCostNote, askHint, askPlaceholder, askWho, askStatus, canAsk, describeAskError, MAX_QUESTION_LENGTH, type AskCost, type AskEntry, type AskKind } from '../lib/ask';

/* B-102 (D-172, D-173): ask the agent a question while a session waits for a plan / PR approval, or after it ended FAILED / STOPPED. The agent answers in one
   read-only turn; the plan, the change and the approval stay as they are. `onBusy` tells the parent an answer is on its way,
   so it can hold its Approve / Reject buttons (the server refuses a decision meanwhile). */
export function AskAgent({ taskId, proposalId, kind, cost: estimate, onBusy, onCount, onLast }: { taskId: string; /** D-174: set = the question goes to the coordinator, about this proposal. */ proposalId?: number; kind: AskKind; /** B-107: what a question will cost, for the cost note. */ cost?: AskCost; onBusy?: (busy: boolean) => void; onCount?: (n: number) => void; /** The latest question of the thread (D-175: the draft of "Revise…"). */ onLast?: (question: string) => void }) {
  const cost = askCostNote(kind, estimate);
  const load = () => (proposalId !== undefined ? api.proposalAsks(proposalId) : api.asks(taskId));
  const [thread, setThread] = useState<AskEntry[]>([]);
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    load()
      .then((a) => live && setThread(a))
      .catch(() => undefined);
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId, proposalId]);
  useEffect(() => onCount?.(thread.length), [thread.length, onCount]);
  const last = reviseDraft(thread);
  useEffect(() => onLast?.(last), [last, onLast]);
  const send = async () => {
    const q = question.trim();
    if (!canAsk(q, busy)) return;
    setBusy(true);
    onBusy?.(true);
    setError(undefined);
    // Show the question at once; the answer replaces the "answering…" line.
    setThread((t) => [...t, { askId: -1, kind, question: q, askedAt: new Date().toISOString() }]);
    setQuestion('');
    try {
      setThread((await (proposalId !== undefined ? api.askProposal(proposalId, q) : api.ask(taskId, q))).asks);
    } catch (e) {
      setError(describeAskError(e));
      // The server recorded the question (and why no answer came), unless it refused to ask at all.
      const stored = await load().catch(() => undefined);
      setThread((t) => stored ?? t.filter((x) => x.askId !== -1));
      if (!stored || !stored.some((x) => x.question === q)) setQuestion(q);
    } finally {
      setBusy(false);
      onBusy?.(false);
    }
  };
  return (
    <div className="ask" data-testid="ask-agent">
      {thread.length > 0 && (
        <ol className="ask-thread" data-testid="ask-thread" aria-live="polite">
          {thread.map((a, i) => {
            const st = askStatus(a);
            return (
              <li key={`${a.askId}:${i}`} className="ask-turn" data-testid="ask-turn">
                <p className="ask-q">
                  <span className="ask-who">you</span> {a.question}
                </p>
                {st.tone === 'answer' ? (
                  // B-107: an answer is Markdown like a plan (lists, code, tables).
                  <div className="ask-a ask-answer" data-testid="ask-answer" data-tone={st.tone}>
                    <span className="ask-who" data-testid="ask-who">{askWho(kind, a.agent)}</span>
                    <Markdown text={st.text} />
                  </div>
                ) : (
                  <p className={`ask-a ask-${st.tone}`} data-testid="ask-answer" data-tone={st.tone}>
                    <span className="ask-who" data-testid="ask-who">{askWho(kind, a.agent)}</span> {st.text}
                  </p>
                )}
              </li>
            );
          })}
        </ol>
      )}
      <textarea
        rows={2}
        value={question}
        maxLength={MAX_QUESTION_LENGTH}
        onChange={(e) => setQuestion(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void send();
          }
        }}
        placeholder={askPlaceholder(kind)}
        aria-label="Question for the agent"
        data-testid="ask-question"
        disabled={busy}
      />
      <div className="ask-actions">
        <button type="button" className="btn small" disabled={!canAsk(question, busy)} data-testid="ask-send" onClick={() => void send()}>
          {busy ? 'Answering…' : 'Send question'}
        </button>
        <span className="muted small">{askHint(kind)}</span>
      </div>
      {cost && (
        <span className="muted small" data-testid="ask-cost">
          {cost}
        </span>
      )}
      {error && (
        <div className="alert alert-wait" role="alert" data-testid="ask-error">
          {error}
        </div>
      )}
    </div>
  );
}
