import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ErrorNote, StateBadge } from '../components';
import { useLoad, useTaskStream } from '../hooks';
import { api } from '../lib/api';
import { reasonLabel } from '../lib/format';
import { isTerminal, type Task } from '../lib/types';
import { Timeline } from '../Timeline';

function Approvals({ task, onDone }: { task: Task; onDone: () => void }) {
  const [rejecting, setRejecting] = useState(false);
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const kind = task.pendingApproval;
  if (!kind) return null;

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

  const isPlan = kind === 'plan';
  return (
    <div className="card approval" data-testid="approval-panel" data-kind={kind}>
      <h2>{isPlan ? 'Approve the plan?' : 'Approve the pull request?'}</h2>
      {isPlan ? (
        <pre className="pre plan" data-testid="plan-text">
          {task.plan || '(empty plan)'}
        </pre>
      ) : (
        <p className="muted">All gates and the review passed. Check the latest diff below, then approve to push branch {task.branch ? <code>{task.branch}</code> : 'the branch'} and open the PR.</p>
      )}
      {rejecting && (
        <label>
          <span>{isPlan ? 'What should change in the plan?' : 'Reason (optional)'}</span>
          <textarea data-testid={isPlan ? 'reject-plan-comment' : 'reject-pr-comment'} rows={3} value={comment} onChange={(e) => setComment(e.target.value)} autoFocus />
        </label>
      )}
      <ErrorNote error={error} />
      <div className="btn-row">
        <button
          className="btn primary"
          disabled={busy}
          data-testid={isPlan ? 'approve-plan-button' : 'approve-pr-button'}
          onClick={() => run(() => (isPlan ? api.approvePlan(task.id) : api.approvePR(task.id)))}
        >
          Approve
        </button>
        {!rejecting ? (
          <button className="btn danger" disabled={busy} data-testid={isPlan ? 'reject-plan-button' : 'reject-pr-button'} onClick={() => setRejecting(true)}>
            Reject…
          </button>
        ) : (
          <>
            <button
              className="btn danger"
              disabled={busy || (isPlan && !comment.trim())}
              data-testid={isPlan ? 'reject-plan-confirm' : 'reject-pr-confirm'}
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
      {!isPlan && <p className="hint">Rejecting stops the task and keeps the branch and worktree.</p>}
    </div>
  );
}

export function TaskDetailPage() {
  const { id = '' } = useParams();
  const task = useLoad(() => api.task(id), [id]);
  const { model, connected } = useTaskStream(id, task.reload);
  const [stopError, setStopError] = useState<string>();
  const t = task.data;

  async function stop() {
    setStopError(undefined);
    try {
      await api.stop(id);
      task.reload();
    } catch (e) {
      setStopError(e instanceof Error ? e.message : String(e));
    }
  }

  if (task.error && !t) {
    return (
      <section className="page">
        <ErrorNote error={task.error} />
        <Link to="/">Back to tasks</Link>
      </section>
    );
  }
  if (!t) return <div className="empty">Loading…</div>;

  const live = !isTerminal(t.state);
  return (
    <section className="page" data-testid="task-detail" data-task-id={t.id}>
      <div className="page-head">
        <div className="grow">
          <div className="crumbs">
            <Link to="/">Tasks</Link> / <span className="muted">#{t.seq}</span>
          </div>
          <h1 className="task-title" data-testid="task-description-text">
            {t.description.split('\n')[0]}
          </h1>
        </div>
        <div className="page-actions">
          <StateBadge state={t.state} />
          {live && (
            <button className="btn danger" onClick={stop} data-testid="stop-button">
              Stop
            </button>
          )}
        </div>
      </div>
      <ErrorNote error={stopError} />

      <div className="card meta-grid" data-testid="task-meta">
        <div>
          <span className="muted small">Repository</span>
          <div>{t.projectName}</div>
        </div>
        <div>
          <span className="muted small">Skill</span>
          <div>{t.resolvedSkill ?? t.skill ?? (t.skill === null ? 'Auto' : 'none')}</div>
        </div>
        <div>
          <span className="muted small">Iteration</span>
          <div data-testid="task-iteration">
            {t.iteration}
            {t.maxIterations ? ` / ${t.maxIterations}` : ''}
          </div>
        </div>
        <div>
          <span className="muted small">Approvals</span>
          <div>{[t.approvePlan && 'plan', t.approvePR && 'PR'].filter(Boolean).join(' + ') || 'automatic'}</div>
        </div>
        {t.branch && (
          <div>
            <span className="muted small">Branch</span>
            <div className="mono">{t.branch}</div>
          </div>
        )}
        <div>
          <span className="muted small">Stream</span>
          <div data-testid="stream-status" data-connected={connected}>
            {live ? (connected ? 'live' : 'connecting…') : 'complete'}
          </div>
        </div>
      </div>

      {t.state === 'PR_CREATED' && t.prUrl && (
        <div className="alert alert-ok" data-testid="pr-result">
          {t.prKind === 'pr' ? 'Pull request created: ' : 'Branch pushed. Compare link: '}
          {/^https?:\/\//.test(t.prUrl) ? (
            <a href={t.prUrl} target="_blank" rel="noreferrer" data-testid="pr-link">
              {t.prUrl}
            </a>
          ) : (
            <code data-testid="pr-link">{t.prUrl}</code>
          )}
        </div>
      )}
      {(t.state === 'FAILED' || t.state === 'STOPPED') && (
        <div className={`alert ${t.state === 'FAILED' ? 'alert-bad' : 'alert-wait'}`} data-testid="end-reason">
          {t.state === 'FAILED' ? 'Failed' : 'Stopped'}: {reasonLabel(t.endReason)}
          {t.endDetail ? ` (${t.endDetail})` : ''}
        </div>
      )}
      {t.queued && <div className="alert alert-wait">Queued: another task is running. Tasks run one at a time.</div>}

      <Approvals task={t} onDone={task.reload} />

      <h2 className="section-title">Timeline</h2>
      <Timeline model={model} />
    </section>
  );
}
