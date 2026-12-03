import { useEffect, useState, type FormEvent } from 'react';
import { ErrorNote } from './components';
import { api } from './lib/api';
import { MAX_SLOTS, parseSlots, perProjectNote } from './lib/parallel';
import type { SettingsData } from './lib/types';

/** Settings card for the parallel limits (D-124): sessions running at once, overall and per project. Own form and save, like CoordinatorSettings. */
export function ParallelSettings({ settings, onSaved }: { settings: SettingsData | undefined; onSaved: () => void }) {
  const [maxParallel, setMaxParallel] = useState('2');
  const [maxPerProject, setMaxPerProject] = useState('1');
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (settings) {
      setMaxParallel(String(settings.maxParallel ?? 2));
      setMaxPerProject(String(settings.maxPerProject ?? 1));
    }
  }, [settings]);

  const note = (() => {
    try {
      return perProjectNote(parseSlots('', maxParallel), parseSlots('', maxPerProject));
    } catch {
      return null;
    }
  })();

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    setSaved(false);
    try {
      await api.saveSettings({ maxParallel: parseSlots('Max parallel', maxParallel), maxPerProject: parseSlots('Max per project', maxPerProject) });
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
      <h2 className="section-title">Parallel sessions</h2>
      <form className="card stack" onSubmit={save} data-testid="parallel-settings-form">
        <label className="narrow">
          <span>Max parallel</span>
          <input data-testid="setting-max-parallel" type="number" min={1} max={MAX_SLOTS} value={maxParallel} onChange={(e) => setMaxParallel(e.target.value)} required />
          <small className="muted">Sessions that run at once across all projects (1 to {MAX_SLOTS}). Others wait in the queue. A coordinator only takes a slot while it runs a turn.</small>
        </label>
        <label className="narrow">
          <span>Max per project</span>
          <input data-testid="setting-max-per-project" type="number" min={1} max={MAX_SLOTS} value={maxPerProject} onChange={(e) => setMaxPerProject(e.target.value)} required />
          <small className="muted">Sessions that run at once in the same repository (1 to {MAX_SLOTS}). Each session has its own worktree; set 2 or more to let the sessions of one epic run side by side.</small>
        </label>
        {note && (
          <p className="muted small" data-testid="parallel-settings-note">
            {note}
          </p>
        )}
        <ErrorNote error={error} />
        {saved && (
          <div className="alert alert-ok" data-testid="parallel-settings-saved" role="status">
            Parallel limits saved. They apply to the next session that starts.
          </div>
        )}
        <div>
          <button className="btn primary" type="submit" disabled={busy} data-testid="parallel-settings-save">
            Save parallel limits
          </button>
        </div>
      </form>
    </>
  );
}
