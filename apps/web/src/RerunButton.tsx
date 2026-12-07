import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ErrorNote } from './components';
import { api, ApiError } from './lib/api';
import { RERUN_LABEL, canRerun, rerunErrorMessage, rerunHint } from './lib/rerun';
import type { Task } from './lib/types';

/**
 * B-115: "Run again from the start" on a failed or stopped session. One click: a new session with the same settings starts
 * on the current commit and takes this one's place (in an epic, the sessions waiting for this one wait for the new one).
 * A session that was already run again shows a link to the new session instead.
 */
export function RerunButton({ task }: { task: Task }) {
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (task.replacedBy) {
    return (
      <div className="small" data-testid="rerun-replaced" style={{ marginTop: 8 }}>
        This session was run again from the start as <Link to={`/tasks/${task.replacedBy.id}`}>session #{task.replacedBy.seq}</Link>.
      </div>
    );
  }
  if (!canRerun(task)) return null;

  async function rerun() {
    setBusy(true);
    setError(undefined);
    try {
      const t = await api.rerun(task.id);
      nav(`/tasks/${t.id}`);
    } catch (e) {
      setError(e instanceof ApiError ? rerunErrorMessage(e.status, e.body, e.message) : e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <div className="stack" data-testid="rerun-panel" style={{ gap: 4, marginTop: 8 }}>
      <div className="row hint-actions">
        <button type="button" className="btn" data-testid="rerun-button" disabled={busy} onClick={rerun}>
          {busy ? 'Starting…' : RERUN_LABEL}
        </button>
      </div>
      <span className="small muted" data-testid="rerun-hint">
        {rerunHint(task)}
      </span>
      <ErrorNote error={error} />
    </div>
  );
}

/** "Run again of session #76", linking to the session this one replaces. */
export function RerunOf({ task }: { task: Task }) {
  if (!task.rerunOf) return null;
  return (
    <div className="alert alert-wait" data-testid="rerun-of">
      This session runs <Link to={`/tasks/${task.rerunOf}`}>session #{task.rerunOfSeq ?? '?'}</Link> again from the start, with the same settings.
    </div>
  );
}
