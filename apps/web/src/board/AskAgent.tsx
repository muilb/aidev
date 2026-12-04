import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { askStatus, canAsk, describeAskError, MAX_QUESTION_LENGTH, type AskEntry } from '../lib/ask';

/* B-102 (D-172): ask the agent a question while a session waits for a plan / PR approval. The agent answers in one
   read-only turn; the plan, the change and the approval stay as they are. `onBusy` tells the parent an answer is on its way,
   so it can hold its Approve / Reject buttons (the server refuses a decision meanwhile). */
export function AskAgent({ taskId, kind, onBusy, onCount }: { taskId: string; kind: 'plan' | 'pr'; onBusy?: (busy: boolean) => void; onCount?: (n: number) => void }) {
  const [thread, setThread] = useState<AskEntry[]>([]);
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    api
      .asks(taskId)
      .then((a) => live && setThread(a))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [taskId]);
  useEffect(() => onCount?.(thread.length), [thread.length, onCount]);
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
      setThread((await api.ask(taskId, q)).asks);
    } catch (e) {
      setError(describeAskError(e));
      // The server recorded the question (and why no answer came), unless it refused to ask at all.
      const stored = await api.asks(taskId).catch(() => undefined);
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
                <p className={`ask-a ask-${st.tone}`} data-testid="ask-answer" data-tone={st.tone}>
                  <span className="ask-who">agent</span> {st.text}
                </p>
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
        placeholder={kind === 'plan' ? 'Ask about the plan. The agent answers and changes nothing.' : 'Ask about the change. The agent answers and changes nothing.'}
        aria-label="Question for the agent"
        data-testid="ask-question"
        disabled={busy}
      />
      <div className="ask-actions">
        <button type="button" className="btn small" disabled={!canAsk(question, busy)} data-testid="ask-send" onClick={() => void send()}>
          {busy ? 'Answering…' : 'Send question'}
        </button>
        <span className="muted small">Ctrl+Enter sends · the approval stays open</span>
      </div>
      {error && (
        <div className="alert alert-wait" role="alert" data-testid="ask-error">
          {error}
        </div>
      )}
    </div>
  );
}
