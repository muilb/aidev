import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { Empty, ErrorNote, Page } from '../components';
import { useLoad } from '../hooks';
import { api } from '../lib/api';
import { formatDateTime, plural } from '../lib/format';

export function ProjectsPage() {
  const projects = useLoad(() => api.projects());
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function add(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api.addProject(path.trim(), name.trim() || undefined);
      setPath('');
      setName('');
      projects.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setError(undefined);
    try {
      await api.removeProject(id);
      projects.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <Page title="Projects">
      <form className="card form-row" onSubmit={add} data-testid="project-form">
        <label className="grow">
          <span>Repository path</span>
          <input
            data-testid="project-path-input"
            value={path}
            onChange={(e) => setPath(e.target.value)}
            placeholder="/home/me/code/my-repo"
            required
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <label>
          <span>Name (optional)</span>
          <input data-testid="project-name-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="folder name" autoComplete="off" />
        </label>
        <button className="btn primary" type="submit" disabled={busy || !path.trim()} data-testid="project-add-button">
          Register
        </button>
      </form>
      <p className="hint">The path must be the root of a git repository with at least one commit.</p>
      <ErrorNote error={error ?? projects.error} />

      {projects.data && projects.data.length === 0 && <Empty>No projects yet. Register a repository above.</Empty>}
      {projects.data && projects.data.length > 0 && (
        <ul className="list" data-testid="project-list">
          {projects.data.map((p) => (
            <li key={p.id} className="card row project-row" data-testid="project-item" data-project-id={p.id} data-project-name={p.name}>
              <div className="grow">
                <strong data-testid="project-name">{p.name}</strong>
                <div className="mono muted" data-testid="project-path">
                  {p.path}
                </div>
                <div className="muted small">
                  Added {formatDateTime(p.createdAt)} · {plural(p.taskCount, 'session')}
                </div>
              </div>
              <div className="btn-row nowrap-row">
              <Link className="btn" to={`/new?project=${p.id}`} data-testid="project-new-task">
                New session
              </Link>
              <button className="btn danger" onClick={() => remove(p.id)} data-testid="project-remove-button" title="Remove this project">
                Remove
              </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Page>
  );
}
