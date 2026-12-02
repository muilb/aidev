import { useEffect, useState, type FormEvent } from 'react';
import { ErrorNote } from './components';
import { api } from './lib/api';
import type { SettingsData } from './lib/types';

/** B-064b: Settings card for the coordinator (its own form and save, so it does not touch the main settings form). */
export function CoordinatorSettings({ settings, onSaved }: { settings: SettingsData | undefined; onSaved: () => void }) {
  const [enabled, setEnabled] = useState(false);
  const [maxTurns, setMaxTurns] = useState('5');
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (settings) {
      setEnabled(!!settings.coordinatorEnabled);
      setMaxTurns(String(settings.coordinatorMaxTurns ?? 5));
    }
  }, [settings]);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    setSaved(false);
    try {
      const turns = Number(maxTurns);
      if (!Number.isInteger(turns) || turns < 1 || turns > 50) throw new Error('Coordinator turns must be a whole number from 1 to 50');
      await api.saveSettings({ coordinatorEnabled: enabled, coordinatorMaxTurns: turns });
      setSaved(true);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h2 className="section-title">Coordinator</h2>
      <form className="card stack" onSubmit={save} data-testid="coordinator-settings-form">
        <label className="check">
          <input data-testid="setting-coordinator-enabled" type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          <span>
            Allow coordinator sessions
            <small>A coordinator takes an epic, reads the repository and proposes how to split it into sessions. It never runs anything itself: you approve each proposal on the Live board. Off by default.</small>
          </span>
        </label>
        <label className="narrow">
          <span>Coordinator turns</span>
          <input data-testid="setting-coordinator-max-turns" type="number" min={1} max={50} value={maxTurns} onChange={(e) => setMaxTurns(e.target.value)} required />
          <small className="muted">Agent turns one coordinator may use before it stops (1 to 50).</small>
        </label>
        <ErrorNote error={error} />
        {saved && (
          <div className="alert alert-ok" data-testid="coordinator-settings-saved" role="status">
            Coordinator settings saved.
          </div>
        )}
        <div>
          <button className="btn primary" type="submit" disabled={busy} data-testid="coordinator-settings-save">
            Save coordinator settings
          </button>
        </div>
      </form>
    </>
  );
}
