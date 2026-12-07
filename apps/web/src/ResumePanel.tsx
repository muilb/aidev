import { useEffect, useState } from 'react';
import { ErrorNote } from './components';
import { useLoad } from './hooks';
import { PROVIDER_LABEL, type ProviderId } from './lib/agentDefaults';
import { api, ApiError } from './lib/api';
import { budgetBar, suggestBudgetCap } from './lib/budget';
import { formatTokens } from './lib/format';
import { effortChoices, EMPTY_CHOICE, modelsFor, STATUS_LABEL, withChoiceProvider, type AgentChoice } from './lib/models';
import { buildResumeBody, checkResumeReviewer, DISCARD_WARNING, FROM_LABEL, MAX_NOTE_CHARS, noteStatus, resumeActions, resumeErrorView, type ResumeErrorView, type ResumeFrom } from './lib/resume';
import type { Task } from './lib/types';

/** B-022: resume buttons and form on the error card of a FAILED/STOPPED task. All logic is in lib/resume.ts. */
export function ResumePanel({ task, onResumed, tokensUsed = 0 }: { task: Task; onResumed: () => void; tokensUsed?: number }) {
  const models = useLoad(() => api.models(), []);
  const [from, setFrom] = useState<ResumeFrom>();
  const [note, setNote] = useState('');
  const [maxIterations, setMaxIterations] = useState('');
  const [budgetCap, setBudgetCap] = useState('');
  const [reviewerOpen, setReviewerOpen] = useState(false);
  const [reviewer, setReviewer] = useState<AgentChoice>(EMPTY_CHOICE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ResumeErrorView>();
  const [formError, setFormError] = useState<string>();
  const [sent, setSent] = useState<{ from: ResumeFrom; warning: string }>();
  useEffect(() => setSent(undefined), [task.updatedAt, task.state]);

  const actions = resumeActions(task.resumable);
  if (actions.length === 0) return null;
  const effective = task.effectiveAgents.reviewer;
  const provider = reviewer.provider || effective.provider;
  const check = checkResumeReviewer(reviewer, { provider: effective.provider, model: effective.model }, models.data);
  const ns = noteStatus(note);
  const blocked = reviewerOpen && check.blocked;
  const bar = budgetBar(tokensUsed, task.effectiveBudgetCap);
  const budgetUsedUp = task.endReason === 'budget' || !!bar?.exhausted;

  function open(next: ResumeFrom) {
    setFrom(next);
    setError(undefined);
    setFormError(undefined);
    if (task.endReason === 'model_unavailable') setReviewerOpen(true);
    if (budgetUsedUp && !budgetCap) setBudgetCap(String(suggestBudgetCap(tokensUsed)));
  }

  async function submit() {
    if (!from || busy) return;
    const built = buildResumeBody({ from, note, maxIterations, budgetCap, tokensUsed, reviewerOpen, reviewer, iteration: task.iteration });
    if (!built.body) return setFormError(built.error);
    setFormError(undefined);
    setError(undefined);
    setBusy(true);
    try {
      const r = await api.resume(task.id, built.body);
      setSent({ from, warning: r.warning || DISCARD_WARNING });
      setFrom(undefined);
      setNote('');
      onResumed();
    } catch (e) {
      if (e instanceof ApiError) {
        setError(resumeErrorView(e.status, e.body, from));
        if (e.status === 422) models.reload();
      } else setFormError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <div className="alert alert-ok" data-testid="resume-sent">
        Resuming from {FROM_LABEL[sent.from]}… {sent.warning}
      </div>
    );
  }
  return (
    <div className="stack resume-panel" data-testid="resume-panel" style={{ marginTop: 8 }}>
      <div className="row hint-actions">
        {actions.map((a) => (
          <span key={a.from} className="stack" style={{ gap: 2 }}>
            <button
              type="button"
              className={`btn${from === a.from ? ' primary' : ''}`}
              disabled={!!a.blocker || busy}
              title={a.reason}
              data-testid={`resume-open-${FROM_LABEL[a.from]}`}
              onClick={() => open(a.from)}
            >
              {a.label}
            </button>
            {a.reason && (
              <span className="small muted" data-testid={`resume-blocked-${FROM_LABEL[a.from]}`} data-code={a.blocker ?? undefined}>
                {a.reason}
              </span>
            )}
            {a.hint && (
              <span className="small muted" data-testid="resume-step-hint">
                {a.hint}
              </span>
            )}
          </span>
        ))}
      </div>
      {from && (
        <div className="card stack" data-testid="resume-form" data-from={from}>
          <strong>Resume from {FROM_LABEL[from]}</strong>
          <div className="alert alert-wait" role="alert" data-testid="resume-warning">
            {DISCARD_WARNING}
          </div>
          <label>
            <span>Guidance for the agent (optional)</span>
            <textarea data-testid="resume-note" rows={4} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What should the agent do differently?" />
            <span className={`small ${ns.over ? 'danger' : 'muted'}`} data-testid="resume-note-count">
              {ns.text}
            </span>
          </label>
          <label>
            <span>Max iterations (optional)</span>
            <input data-testid="resume-max-iterations" type="text" inputMode="numeric" value={maxIterations} onChange={(e) => setMaxIterations(e.target.value)} placeholder={`empty = keep ${task.effectiveMaxIterations} (one more round if used up)`} />
          </label>
          {(bar || budgetUsedUp) && (
            <label>
              <span>New token budget{budgetUsedUp ? ' (required: the budget is used up)' : ' (optional)'}</span>
              <input data-testid="resume-budget-cap" type="text" inputMode="numeric" value={budgetCap} onChange={(e) => setBudgetCap(e.target.value)} placeholder={bar ? `empty = keep ${formatTokens(bar.cap)}` : 'e.g. 500k'} />
              <span className="small muted" data-testid="resume-budget-used">
                {bar ? `Used ${bar.text}.` : `Used ${formatTokens(tokensUsed)} budget tokens.`} The new budget must be above what was used.
              </span>
            </label>
          )}
          <label className="row small">
            <input data-testid="resume-reviewer-toggle" type="checkbox" checked={reviewerOpen} onChange={(e) => setReviewerOpen(e.target.checked)} /> Override the reviewer for this run
          </label>
          {reviewerOpen && (
            <div className="form-row" data-testid="resume-reviewer" data-blocked={check.blocked}>
              <label>
                <span>Provider</span>
                <select data-testid="resume-reviewer-provider" value={reviewer.provider} onChange={(e) => setReviewer(withChoiceProvider(reviewer, e.target.value))}>
                  <option value="">Current ({PROVIDER_LABEL[effective.provider as ProviderId] ?? effective.provider})</option>
                  {(Object.keys(PROVIDER_LABEL) as ProviderId[]).map((p) => (
                    <option key={p} value={p}>
                      {PROVIDER_LABEL[p]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="grow">
                <span>Model</span>
                <input data-testid="resume-reviewer-model" type="text" className="mono" list="resume-models" spellCheck={false} value={reviewer.model} onChange={(e) => setReviewer({ ...reviewer, model: e.target.value })} placeholder={effective.model ?? 'SDK default'} />
                <datalist id="resume-models">
                  {modelsFor(models.data ?? [], provider).map((m) => (
                    <option key={m.model} value={m.model}>
                      {STATUS_LABEL[m.status]}
                    </option>
                  ))}
                </datalist>
              </label>
              <label>
                <span>Effort</span>
                <select data-testid="resume-reviewer-effort" value={reviewer.effort} onChange={(e) => setReviewer({ ...reviewer, effort: e.target.value })}>
                  <option value="">SDK default</option>
                  {effortChoices(provider).map((x) => (
                    <option key={x} value={x}>
                      {x}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
          {reviewerOpen && check.blocked && (
            <div className="alert alert-bad" role="alert" data-testid="resume-reviewer-error">
              {check.reason}
              <div className="row" style={{ flexWrap: 'wrap', marginTop: 6 }}>
                {check.suggestions.slice(0, 5).map((m) => (
                  <button key={m} type="button" className="btn small" data-testid={`resume-suggest-${m}`} onClick={() => setReviewer({ ...reviewer, provider, model: m })}>
                    Use {m}
                  </button>
                ))}
              </div>
            </div>
          )}
          <ErrorNote error={formError} />
          {error && (
            <div className="alert alert-bad" role="alert" data-testid="resume-error" data-code={error.code ?? (error.modelBlock ? 'model_unavailable' : undefined)}>
              {error.text}
              {error.modelBlock && error.modelBlock.suggestions.length > 0 && (
                <div className="row" style={{ flexWrap: 'wrap', marginTop: 6 }}>
                  {error.modelBlock.suggestions.slice(0, 5).map((m) => (
                    <button
                      key={m}
                      type="button"
                      className="btn small"
                      onClick={() => {
                        setReviewerOpen(true);
                        setReviewer({ ...reviewer, provider: error.modelBlock!.provider, model: m });
                        setError(undefined);
                      }}
                    >
                      Use {m}
                    </button>
                  ))}
                </div>
              )}
              {error.suggestImplement && task.resumable?.implementing === null && (
                <div style={{ marginTop: 6 }}>
                  <button type="button" className="btn small" data-testid="resume-switch-implement" onClick={() => open('IMPLEMENTING')}>
                    Resume from implement instead
                  </button>
                </div>
              )}
            </div>
          )}
          <div className="btn-row">
            <button type="button" className="btn primary" data-testid="resume-submit" disabled={busy || ns.count > MAX_NOTE_CHARS || blocked} onClick={submit}>
              {busy ? 'Resuming…' : `Resume from ${FROM_LABEL[from]}`}
            </button>
            <button type="button" className="btn" disabled={busy} data-testid="resume-cancel" onClick={() => setFrom(undefined)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
