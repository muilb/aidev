import { useEffect, useState, type FormEvent } from 'react';
import { ErrorNote, Page } from '../components';
import { useLoad, useMeta } from '../hooks';
import { api } from '../lib/api';
import type { AuthStatus } from '../lib/types';

const AUTH_LABEL: Record<AuthStatus['status'], string> = { ok: 'Logged in', missing: 'Not logged in', unknown: 'Cannot verify' };

function AuthCard({ title, status, loading, login, notNeeded }: { title: string; status?: AuthStatus; loading: boolean; login: string; notNeeded?: string }) {
  const s = status?.status;
  if (notNeeded) {
    return (
      <div className="card auth-card" data-testid={`auth-${title.toLowerCase()}`} data-status="not-needed">
        <div className="row">
          <h3 className="grow">{title}</h3>
          <span className="badge tone-idle" data-testid={`auth-${title.toLowerCase()}-status`}>
            Not needed
          </span>
        </div>
        <p className="muted small" data-testid={`auth-${title.toLowerCase()}-detail`}>
          {notNeeded}
        </p>
      </div>
    );
  }
  return (
    <div className="card auth-card" data-testid={`auth-${title.toLowerCase()}`} data-status={s ?? 'loading'}>
      <div className="row">
        <h3 className="grow">{title}</h3>
        <span className={`badge tone-${s === 'ok' ? 'ok' : s === 'missing' ? 'bad' : 'wait'}`} data-testid={`auth-${title.toLowerCase()}-status`}>
          {loading ? 'Checking…' : s ? AUTH_LABEL[s] : 'Unknown'}
        </span>
      </div>
      <p className="muted small" data-testid={`auth-${title.toLowerCase()}-detail`}>
        {status?.detail ?? (loading ? '' : 'No information.')}
      </p>
      {s !== 'ok' && !loading && <p className="small">To log in, run <code>{login}</code> in a terminal.</p>}
    </div>
  );
}

export function SettingsPage() {
  const settings = useLoad(() => api.settings());
  const auth = useLoad(() => api.authStatus());
  const meta = useMeta();
  const reviewer = meta.data?.reviewer;
  const REVIEWER_LABEL: Record<string, string> = { codex: 'Codex', claude: 'Claude', fake: 'Fake (scripted)' };
  const [maxIter, setMaxIter] = useState('5');
  const [deny, setDeny] = useState('');
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (settings.data) {
      setMaxIter(String(settings.data.defaultMaxIterations));
      setDeny(settings.data.denylist.join('\n'));
    }
  }, [settings.data]);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    setSaved(false);
    try {
      await api.saveSettings({
        defaultMaxIterations: Number(maxIter),
        denylist: deny.split('\n').map((l) => l.trim()).filter(Boolean),
      });
      setSaved(true);
      settings.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Page title="Settings">
      <h2 className="section-title">Sign-in status</h2>
      <p className="hint">aidev uses the sign-in of the Claude Code and Codex command-line tools. It never stores or forwards tokens.</p>
      <div className="grid-2">
        <AuthCard title="Claude" status={auth.data?.claude} loading={auth.loading} login="claude" />
        <AuthCard
          title="Codex"
          status={auth.data?.codex}
          loading={auth.loading}
          login="codex login"
          notNeeded={reviewer === 'claude' ? 'Not needed: Claude is the reviewer (AIDEV_REVIEWER=claude).' : undefined}
        />
      </div>
      <p className="small" data-testid="active-reviewer">
        Reviewer: <strong>{reviewer ? REVIEWER_LABEL[reviewer] ?? reviewer : '…'}</strong>
        {reviewer === 'claude' && <span className="muted"> — the same vendor reviews its own work, a weaker check than a different one. Set AIDEV_REVIEWER=codex to use Codex.</span>}
        {reviewer === 'codex' && <span className="muted"> — set AIDEV_REVIEWER=claude to review with Claude instead (only Claude Code needed).</span>}
      </p>
      <ErrorNote error={auth.error} />

      <h2 className="section-title">API keys</h2>
      <p className="hint">Optional alternative to signing in. Keys are read from environment variables when the server starts; they are never stored or shown here.</p>
      <div className="card">
        <ul className="plain" data-testid="api-keys">
          {settings.data?.apiKeys.map((k) => (
            <li key={k.name} className="row" data-testid={`apikey-${k.name}`} data-present={k.present}>
              <code className="grow">{k.name}</code>
              <span className={`badge tone-${k.present ? 'ok' : 'idle'}`}>{k.present ? 'Set' : 'Not set'}</span>
            </li>
          ))}
        </ul>
      </div>

      <h2 className="section-title">Task defaults and safety</h2>
      <form className="card stack" onSubmit={save} data-testid="settings-form">
        <label className="narrow">
          <span>Default max iterations</span>
          <input data-testid="setting-max-iterations" type="number" min={1} max={50} value={maxIter} onChange={(e) => setMaxIter(e.target.value)} required />
          <small className="muted">Used when a task and the repository's gates.yaml do not set a limit.</small>
        </label>
        <label>
          <span>Extra command denylist</span>
          <textarea
            data-testid="setting-denylist"
            rows={6}
            value={deny}
            onChange={(e) => setDeny(e.target.value)}
            placeholder={'One regular expression per line, for example:\nterraform\\s+destroy\nkubectl\\s+delete'}
            spellCheck={false}
            className="mono"
          />
          <small className="muted">
            Shell commands matching any of these case-insensitive regular expressions are blocked by the G0 guard, in addition to the built-in denylist (destructive deletes,
            force pushes, pushes to main/develop, piping downloads into a shell, and more). Applies from the next agent turn.
          </small>
        </label>
        <ErrorNote error={error ?? settings.error} />
        {saved && (
          <div className="alert alert-ok" data-testid="settings-saved" role="status">
            Settings saved.
          </div>
        )}
        <div>
          <button className="btn primary" type="submit" disabled={busy} data-testid="settings-save">
            Save settings
          </button>
        </div>
      </form>
    </Page>
  );
}
