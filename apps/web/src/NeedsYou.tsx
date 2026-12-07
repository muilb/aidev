import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ErrorNote, StateBadge } from './components';
import { api } from './lib/api';
import { reasonLabel, truncate } from './lib/format';
import { NEEDS_LABEL, roundsText, sessionTitle, type NeedsKind, type SessionRow } from './lib/sessions';
import type { Task } from './lib/types';
import { Markdown } from './Markdown';

/** One row of "Needs you": approve or reject a plan/PR right here (same API as the session page), or open a failed session to resume it. */
export function NeedsYouItem({ task, kind, onDone }: { task: Task & SessionRow; kind: NeedsKind; onDone: () => void }) {
  const [rejecting, setRejecting] = useState(false);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const isPlan = kind === 'plan';

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
      setRejecting(false);
      setComment('');
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="needs-item" data-testid="needs-you-item" data-task-id={task.id} data-kind={kind}>
      <div className="needs-head">
        <span className="muted nowrap">#{task.seq}</span>
        <Link to={`/tasks/${task.id}`} data-testid="needs-you-link" className="needs-title">
          {sessionTitle(task, 90)}
        </Link>
        <span className="muted small">{task.projectName}</span>
        <StateBadge state={task.state} label={NEEDS_LABEL[kind]} testId="needs-you-kind" />
        <span className="muted small nowrap" title="rounds used / maximum">
          round {roundsText(task)}
        </span>
      </div>
      {(kind === 'resume' || kind === 'budget') && (
        <div className="needs-body">
          <span className="muted small">{reasonLabel(task.endReason) || truncate(task.endDetail ?? '', 140)}</span>
          <Link className="btn small-btn" to={`/tasks/${task.id}`} data-testid="needs-open">
            {kind === 'budget' ? 'Open to raise the budget' : 'Open to resume'}
          </Link>
        </div>
      )}
      {kind !== 'resume' && kind !== 'budget' && (
        <div className="needs-body">
          {isPlan && (
            <details className="needs-plan">
              <summary>Show plan</summary>
              <Markdown className="md-box plan" testid="needs-plan-text" text={task.plan || '(empty plan)'} />
            </details>
          )}
          {!isPlan && (
            <span className="muted small">
              All gates and the review passed.{' '}
              <Link to={`/tasks/${task.id}`} data-testid="needs-open">
                Open to see the diff
              </Link>
            </span>
          )}
          {rejecting && (
            <label className="needs-comment">
              <span className="small">{isPlan ? 'What should change in the plan?' : 'Reason (optional)'}</span>
              <textarea data-testid="needs-reject-comment" rows={2} value={comment} onChange={(e) => setComment(e.target.value)} autoFocus />
            </label>
          )}
          <ErrorNote error={error} />
          <div className="btn-row">
            <button className="btn primary" disabled={busy} data-testid="needs-approve" onClick={() => run(() => (isPlan ? api.approvePlan(task.id) : api.approvePR(task.id)))}>
              Approve
            </button>
            {!rejecting ? (
              <button className="btn danger" disabled={busy} data-testid="needs-reject" onClick={() => setRejecting(true)}>
                Reject…
              </button>
            ) : (
              <>
                <button
                  className="btn danger"
                  disabled={busy || (isPlan && !comment.trim())}
                  data-testid="needs-reject-confirm"
                  onClick={() => run(() => (isPlan ? api.rejectPlan(task.id, comment.trim()) : api.rejectPR(task.id, comment.trim() || undefined)))}
                >
                  Confirm reject
                </button>
                <button className="btn" disabled={busy} onClick={() => setRejecting(false)}>
                  Cancel
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </li>
  );
}
