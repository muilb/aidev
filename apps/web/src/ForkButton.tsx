import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ErrorNote } from './components';
import { api, ApiError } from './lib/api';
import { FORK_CHOICES, canFork, forkBody, forkErrorMessage, forkedFromLabel, type ForkAt } from './lib/fork';
import type { Task } from './lib/types';

/** "Fork" on the task page (B-023): a small dropdown that creates a new session from this task's commit or base. */
export function ForkButton({ task }: { task: Task }) {
  const nav = useNavigate();
  const [at, setAt] = useState<ForkAt>('last_commit');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (!canFork(task)) return null;

  async function fork() {
    setBusy(true);
    setError(undefined);
    try {
      const f = await api.fork(task.id, forkBody(at, description, task.description));
      nav(`/tasks/${f.id}`);
    } catch (e) {
      setError(e instanceof ApiError ? forkErrorMessage(e.status, e.body, e.message) : e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <details className="fork-menu" data-testid="fork-menu" style={{ position: 'relative' }}>
      <summary className="btn" data-testid="fork-button">
        Fork
      </summary>
      <div className="card" style={{ position: 'absolute', zIndex: 5, padding: 12, width: 320, right: 0, marginTop: 4 }}>
        {FORK_CHOICES.map((c) => (
          <label key={c.at} style={{ display: 'block', marginBottom: 6 }}>
            <input type="radio" name="fork-at" checked={at === c.at} onChange={() => setAt(c.at)} /> {c.label}
            <div className="muted small">{c.hint}</div>
          </label>
        ))}
        <textarea
          rows={3}
          style={{ width: '100%' }}
          placeholder="Description (leave empty to keep the original)"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
        <ErrorNote error={error} />
        <button className="btn primary" onClick={fork} disabled={busy} data-testid="fork-confirm">
          {busy ? 'Forking…' : 'Create fork'}
        </button>
      </div>
    </details>
  );
}

/** "forked from #3 at abc1234", linking to the source task, for the task's meta bar. */
export function ForkedFrom({ task }: { task: Task }) {
  const label = forkedFromLabel(task);
  if (!label) return null;
  return (
    <span data-testid="forked-from">
      <span className="muted">Fork</span> <Link to={`/tasks/${task.forkedFrom}`}>{label}</Link>
    </span>
  );
}
