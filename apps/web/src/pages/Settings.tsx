import { CoordinatorSettings } from '../CoordinatorSettings';
import { ParallelSettings } from '../ParallelSettings';
import { useEffect, useState, type FormEvent } from 'react';
import { ErrorNote, Page } from '../components';
import { useLoad, useMeta } from '../hooks';
import { api } from '../lib/api';
import { BUDGET_HINT, parseBudgetCap } from '../lib/budget';
import { agentFormDirty, changedAgentDefaults, EFFORT_OPTIONS, PROVIDER_IDS, PROVIDER_LABEL, providersFor, reviewerSourceNote, toAgentForm, withProvider, type AgentForm, type ProviderId } from '../lib/agentDefaults';
import { authView, LOGIN_COMMAND } from '../lib/authStatus';
import { checkAllLabel, checkAllWarning, checkedText, coordinatorModelNote, defaultRolesFor, modelKey, modelsFor, roleDefault, ROLE_DEFAULT_KEY, STATUS_LABEL, STATUS_TONE, toggledEnabled, validateNewModel, type DefaultRole } from '../lib/models';
import type { AuthStatus, ModelView, SettingsData } from '../lib/types';

function AgentFields({ role, form, onChange, note, models }: { role: 'implementer' | 'reviewer'; form: AgentForm; onChange: (f: AgentForm) => void; note?: string; models: ModelView[] }) {
  const listId = `models-${role}`;
  return (
    <fieldset className="stack" data-testid={`agent-${role}`}>
      <legend>{role === 'implementer' ? 'Default implementer' : 'Default reviewer'}</legend>
      <div className="grid-2">
        <label>
          <span>Provider</span>
          <select data-testid={`agent-${role}-provider`} value={form.provider} onChange={(e) => onChange(withProvider(form, e.target.value as ProviderId))}>
            {providersFor(role).map((p) => (
              <option key={p} value={p}>
                {PROVIDER_LABEL[p]}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Effort</span>
          <select data-testid={`agent-${role}-effort`} value={form.effort} onChange={(e) => onChange({ ...form, effort: e.target.value })}>
            <option value="">SDK default</option>
            {EFFORT_OPTIONS[form.provider].map((x) => (
              <option key={x} value={x}>
                {x}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label>
        <span>Model</span>
        <input data-testid={`agent-${role}-model`} type="text" list={listId} value={form.model} onChange={(e) => onChange({ ...form, model: e.target.value })} placeholder="Leave empty to let the SDK choose" spellCheck={false} className="mono" />
        <datalist id={listId}>
          {modelsFor(models, form.provider).map((m) => (
            <option key={m.model} value={m.model}>
              {STATUS_LABEL[m.status]}
            </option>
          ))}
        </datalist>
      </label>
      {note && (
        <small className="muted" data-testid={`agent-${role}-note`}>
          {note}
        </small>
      )}
    </fieldset>
  );
}

type Role = DefaultRole;

function StatusBadge({ m }: { m: ModelView }) {
  return (
    <span className={`badge tone-${STATUS_TONE[m.status]}`} data-testid={`model-status-${modelKey(m)}`} data-status={m.status} title={m.error}>
      <span className={`status-dot dot-${STATUS_TONE[m.status]}`} aria-hidden="true" />
      {STATUS_LABEL[m.status]}
    </span>
  );
}

/** B-011: models per provider with enable toggle, status dot, per-model Check, default pickers and an add box. */
function ModelsSection({ settings, onSaved }: { settings: SettingsData | undefined; onSaved: () => void }) {
  const list = useLoad(() => api.models());
  const [rows, setRows] = useState<ModelView[]>([]);
  const [checking, setChecking] = useState<Set<string>>(new Set());
  const [checkingAll, setCheckingAll] = useState(false);
  const [error, setError] = useState<string>();
  const [newProvider, setNewProvider] = useState<ProviderId>('codex');
  const [newModel, setNewModel] = useState('');
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (list.data) setRows(list.data);
  }, [list.data]);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(t);
  }, []);

  const run = async (fn: () => Promise<void>) => {
    setError(undefined);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  const check = (m: ModelView) =>
    run(async () => {
      const k = modelKey(m);
      setChecking((s) => new Set(s).add(k));
      try {
        setRows((await api.checkModels({ provider: m.provider, model: m.model })).models);
      } finally {
        setChecking((s) => {
          const n = new Set(s);
          n.delete(k);
          return n;
        });
      }
    });
  const checkAll = () =>
    run(async () => {
      setCheckingAll(true);
      try {
        setRows((await api.checkModels()).models);
      } finally {
        setCheckingAll(false);
      }
    });
  const saveEnabled = (next: { provider: ProviderId; model: string }[]) =>
    run(async () => {
      await api.saveSettings({ enabledModels: next });
      setRows(await api.models());
    });
  const setDefault = (role: Role, m: ModelView) =>
    run(async () => {
      const cur = roleDefault(settings, role);
      const effort = cur?.provider === m.provider && cur.effort && EFFORT_OPTIONS[m.provider].includes(cur.effort) ? cur.effort : '';
      await api.saveSettings({ [ROLE_DEFAULT_KEY[role]]: { provider: m.provider, model: m.model, effort } });
      onSaved();
    });
  // B-108: the coordinator's own model is optional; without one it follows the implementer.
  const clearCoordinator = () =>
    run(async () => {
      await api.saveSettings({ defaultCoordinator: { provider: 'claude', effort: settings?.defaultCoordinator?.effort ?? '' } });
      onSaved();
    });
  const add = () =>
    run(async () => {
      const v = validateNewModel(rows, newProvider, newModel);
      if (v.error) throw new Error(v.error);
      await api.saveSettings({ enabledModels: toggledEnabled(rows, { provider: newProvider, model: v.model! }, true) });
      setNewModel('');
      setRows(await api.models());
    });

  const isDefault = (role: Role, m: ModelView) => {
    const d = roleDefault(settings, role);
    return d?.provider === m.provider && d.model === m.model;
  };
  const anyBusy = checkingAll || checking.size > 0;

  return (
    <section data-testid="models-section">
      <h2 className="section-title">Models</h2>
      <p className="hint">
        Switch on the models you use; they appear as suggestions when you pick an agent. Check access runs one real agent turn per model and uses quota, so check only what you need.
        Unreachable models are blocked before a session starts.
      </p>
      <div className="card stack">
        {PROVIDER_IDS.map((provider) => (
          <div key={provider} data-testid={`models-${provider}`}>
            <h3>{PROVIDER_LABEL[provider]}</h3>
            <table className="table models-table">
              <thead>
                <tr>
                  <th>On</th>
                  <th>Model</th>
                  <th>Status</th>
                  <th>Checked</th>
                  <th>Default for</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {modelsFor(rows, provider).map((m) => {
                  const k = modelKey(m);
                  return (
                    <tr key={k} data-testid={`model-row-${k}`}>
                      <td>
                        <input type="checkbox" aria-label={`Enable ${m.model}`} data-testid={`model-enabled-${k}`} checked={m.enabled} disabled={m.source === 'default'} onChange={(e) => saveEnabled(toggledEnabled(rows, m, e.target.checked))} />
                      </td>
                      <td>
                        <code>{m.model}</code>
                        {m.source === 'default' && <small className="muted"> default</small>}
                        {m.source === 'custom' && <small className="muted"> custom</small>}
                      </td>
                      <td>
                        <StatusBadge m={m} />
                        {m.error && (
                          <div className="small muted" data-testid={`model-error-${k}`}>
                            {m.error}
                          </div>
                        )}
                      </td>
                      <td className="small muted">{checkedText(m.checkedAt, now)}</td>
                      <td>
                        <div className="model-actions">
                          {defaultRolesFor(m.provider).map((role) =>
                            isDefault(role, m) ? (
                              <span key={role} className="badge tone-ok" data-testid={`model-default-${role}-${k}`}>
                                {role}
                                {role === 'coordinator' && (
                                  <button type="button" className="badge-x" data-testid={`model-clear-coordinator-${k}`} aria-label="Coordinator: follow the implementer again" title="Follow the implementer again" onClick={clearCoordinator}>
                                    ×
                                  </button>
                                )}
                              </span>
                            ) : (
                              <button key={role} type="button" className="btn small" data-testid={`model-set-${role}-${k}`} onClick={() => setDefault(role, m)}>
                                Use as {role}
                              </button>
                            ),
                          )}
                        </div>
                      </td>
                      <td>
                        <div className="model-actions">
                          <button type="button" className="btn small" data-testid={`model-check-${k}`} disabled={anyBusy} onClick={() => check(m)}>
                            {checking.has(k) ? 'Checking…' : 'Check access'}
                          </button>
                          {m.source === 'custom' && (
                            <button type="button" className="btn small" data-testid={`model-remove-${k}`} onClick={() => saveEnabled(toggledEnabled(rows, m, false))}>
                              Remove
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ))}
        <p className="hint" data-testid="coordinator-model-note">
          {coordinatorModelNote(settings)}
        </p>
        <div className="form-row">
          <label>
            <span>Provider</span>
            <select data-testid="model-add-provider" value={newProvider} onChange={(e) => setNewProvider(e.target.value as ProviderId)}>
              {PROVIDER_IDS.map((p) => (
                <option key={p} value={p}>
                  {PROVIDER_LABEL[p]}
                </option>
              ))}
            </select>
          </label>
          <label className="grow">
            <span>Add a model</span>
            <input data-testid="model-add-input" type="text" className="mono" spellCheck={false} value={newModel} onChange={(e) => setNewModel(e.target.value)} placeholder="Exact model id, e.g. gpt-5.4" />
          </label>
          <button type="button" className="btn" data-testid="model-add" onClick={add} disabled={!newModel.trim()}>
            Add
          </button>
        </div>
        <div className="row">
          <button type="button" className="btn" data-testid="models-check-all" disabled={anyBusy || rows.every((m) => !m.enabled)} onClick={checkAll}>
            {checkingAll ? 'Checking…' : checkAllLabel(rows)}
          </button>
          <small className="muted grow">{checkAllWarning(rows)}</small>
        </div>
        <ErrorNote error={error ?? list.error} />
      </div>
    </section>
  );
}

function AuthCard({ title, provider, status, loading, notNeeded }: { title: string; provider: ProviderId; status?: AuthStatus; loading: boolean; notNeeded?: string }) {
  const id = title.toLowerCase();
  if (notNeeded) {
    return (
      <div className="card auth-card" data-testid={`auth-${id}`} data-status="not-needed">
        <div className="row">
          <h3 className="grow">{title}</h3>
          <span className="badge tone-idle" data-testid={`auth-${id}-status`}>
            Not needed
          </span>
        </div>
        <p className="muted small" data-testid={`auth-${id}-detail`}>
          {notNeeded}
        </p>
      </div>
    );
  }
  const v = authView(provider, status?.status, loading);
  return (
    <div className="card auth-card" data-testid={`auth-${id}`} data-status={status?.status ?? 'loading'}>
      <div className="row">
        <h3 className="grow">{title}</h3>
        <span className={`badge tone-${v.tone}`} data-testid={`auth-${id}-status`}>
          {v.label}
        </span>
      </div>
      <p className="muted small" data-testid={`auth-${id}-detail`}>
        {status?.detail ?? (loading ? '' : 'No information.')}
      </p>
      {v.note && (
        <p className="muted small" data-testid={`auth-${id}-note`}>
          {v.note}
        </p>
      )}
      {v.showLogin && <p className="small">To log in, run <code>{LOGIN_COMMAND[provider]}</code> in a terminal.</p>}
    </div>
  );
}

export function SettingsPage() {
  const settings = useLoad(() => api.settings());
  const auth = useLoad(() => api.authStatus());
  const models = useLoad(() => api.models());
  const meta = useMeta();
  const reviewer = meta.data?.reviewer;
  const REVIEWER_LABEL: Record<string, string> = { ...PROVIDER_LABEL, fake: 'Fake (scripted)' };
  const [maxIter, setMaxIter] = useState('5');
  const [budgetCap, setBudgetCap] = useState('');
  const [deny, setDeny] = useState('');
  const [noReview, setNoReview] = useState(false);
  const [impl, setImpl] = useState<AgentForm>(toAgentForm(undefined, 'claude'));
  const [rev, setRev] = useState<AgentForm>(toAgentForm(undefined, 'codex'));
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (settings.data) {
      setMaxIter(String(settings.data.defaultMaxIterations));
      setBudgetCap(settings.data.defaultBudgetCap ? String(settings.data.defaultBudgetCap) : '');
      setDeny(settings.data.denylist.join('\n'));
      setNoReview(!!settings.data.allowFlowsWithoutReview);
      setImpl(toAgentForm(settings.data.defaultImplementer, 'claude'));
      setRev(toAgentForm(settings.data.defaultReviewer, 'codex'));
    }
  }, [settings.data]);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    setSaved(false);
    try {
      const cap = parseBudgetCap(budgetCap, 0);
      if (cap.error) throw new Error(cap.error);
      await api.saveSettings({
        defaultMaxIterations: Number(maxIter),
        defaultBudgetCap: cap.value ?? null,
        // Only the agent groups the user changed: an unchanged reviewer must keep following AIDEV_REVIEWER (B-006).
        ...changedAgentDefaults({ defaultImplementer: impl, defaultReviewer: rev }, settings.data),
        allowFlowsWithoutReview: noReview,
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
      <p className="hint">aidev uses the sign-in of the Claude Code, Codex and GitHub Copilot command-line tools (Copilot only reviews, read-only). It never stores or forwards tokens.</p>
      <div className="grid-2">
        <AuthCard title="Claude" provider="claude" status={auth.data?.claude} loading={auth.loading} />
        <AuthCard
          title="Codex"
          provider="codex"
          status={auth.data?.codex}
          loading={auth.loading}
          notNeeded={reviewer === 'claude' ? 'Not needed: Claude is the reviewer (AIDEV_REVIEWER=claude).' : undefined}
        />
        <AuthCard title="Copilot" provider="copilot" status={auth.data?.copilot} loading={auth.loading} />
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

      <ModelsSection settings={settings.data} onSaved={settings.reload} />

      <ParallelSettings settings={settings.data} onSaved={settings.reload} />
      <CoordinatorSettings settings={settings.data} onSaved={settings.reload} />

      <h2 className="section-title">Session defaults and safety</h2>
      <form className="card stack" onSubmit={save} data-testid="settings-form">
        <p className="hint">
          Model and effort are passed to the agent for every new turn unless the session sets its own. Leave a field empty to let the SDK choose. Applies from the next agent turn.
          A model is used only when the provider matches the agent that runs.
        </p>
        <AgentFields role="implementer" form={impl} onChange={setImpl} models={models.data ?? []} />
        <AgentFields role="reviewer" form={rev} onChange={setRev} models={models.data ?? []} note={reviewerSourceNote(settings.data?.defaultReviewerSaved, agentFormDirty(rev, settings.data?.defaultReviewer, 'codex'), reviewer)} />
        <label className="narrow">
          <span>Default max iterations</span>
          <input data-testid="setting-max-iterations" type="number" min={1} max={50} value={maxIter} onChange={(e) => setMaxIter(e.target.value)} required />
          <small className="muted">Used when a session and the repository's gates.yaml do not set a limit.</small>
        </label>
        <label className="narrow">
          <span>Default token budget</span>
          <input data-testid="setting-budget-cap" type="text" inputMode="numeric" value={budgetCap} onChange={(e) => setBudgetCap(e.target.value)} placeholder="empty = no limit (e.g. 500k)" />
          <small className="muted">Budget tokens of a whole session. {BUDGET_HINT} Used when neither the session nor its skill sets one. A session that reaches it stops between agent turns and can be resumed with a higher budget.</small>
        </label>
        <label className="check">
          <input data-testid="setting-allow-no-review" type="checkbox" checked={noReview} onChange={(e) => setNoReview(e.target.checked)} />
          <span>
            Allow flows without a model review
            <small>Lets a flow declare <code>review: none</code> (it then skips REVIEWING). This deviates from the SPEC: no second model reads the diff. Off by default.</small>
          </span>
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
