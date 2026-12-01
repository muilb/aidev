import type { Db } from '@aidev/core';

/** Settings stored in the DB (D-11: API keys are never stored). */
export interface AppSettings {
  /** App-wide default for `max_iterations` (D-23: task > gates.yaml > this). */
  defaultMaxIterations: number;
  /** Extra G0 denylist entries: case-insensitive regular expression sources. */
  denylist: string[];
}

export const DEFAULT_SETTINGS: AppSettings = { defaultMaxIterations: 5, denylist: [] };

export const MAX_ITERATIONS_LIMIT = 50;

/** Returns an error message, or undefined when valid. */
export function validateSettingsPatch(patch: unknown): { value?: Partial<AppSettings>; error?: string } {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) return { error: 'body must be an object' };
  const p = patch as Record<string, unknown>;
  const out: Partial<AppSettings> = {};
  if (p.defaultMaxIterations !== undefined) {
    const n = p.defaultMaxIterations;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_ITERATIONS_LIMIT) {
      return { error: `defaultMaxIterations must be an integer between 1 and ${MAX_ITERATIONS_LIMIT}` };
    }
    out.defaultMaxIterations = n;
  }
  if (p.denylist !== undefined) {
    if (!Array.isArray(p.denylist) || p.denylist.some((x) => typeof x !== 'string')) return { error: 'denylist must be an array of strings' };
    const list = [...new Set((p.denylist as string[]).map((x) => x.trim()).filter((x) => x !== ''))];
    if (list.length > 100) return { error: 'denylist has too many entries (max 100)' };
    for (const src of list) {
      if (src.length > 200) return { error: `denylist entry too long (max 200 characters): "${src.slice(0, 30)}…"` };
      try {
        new RegExp(src, 'i');
      } catch (e) {
        return { error: `invalid regular expression "${src}": ${e instanceof Error ? e.message : String(e)}` };
      }
    }
    out.denylist = list;
  }
  return { value: out };
}

/** Small key/value table owned by the server (created on demand; not part of core's migrations). */
export class SettingsStore {
  constructor(private readonly db: Db) {
    db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  }

  get(): AppSettings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
    const s: AppSettings = { ...DEFAULT_SETTINGS, denylist: [] };
    for (const r of rows) {
      try {
        const v: unknown = JSON.parse(r.value);
        if (r.key === 'defaultMaxIterations' && typeof v === 'number' && Number.isInteger(v) && v >= 1) s.defaultMaxIterations = v;
        if (r.key === 'denylist' && Array.isArray(v)) s.denylist = v.filter((x): x is string => typeof x === 'string');
      } catch {
        // ignore a corrupt row; the default applies
      }
    }
    return s;
  }

  update(patch: Partial<AppSettings>): AppSettings {
    const stmt = this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    this.db.transaction(() => {
      for (const [k, v] of Object.entries(patch)) if (v !== undefined) stmt.run(k, JSON.stringify(v));
    })();
    return this.get();
  }
}
