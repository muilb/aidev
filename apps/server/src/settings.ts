import { AGENT_EFFORTS, implementerProviderError, type Db } from '@aidev/core';

export const AGENT_PROVIDERS = ['claude', 'codex', 'copilot'] as const;
export type AgentProviderId = (typeof AGENT_PROVIDERS)[number];

/** Effort values the SDKs accept (D-96); a provider ignores anything else. */
export const EFFORTS: Record<AgentProviderId, readonly string[]> = AGENT_EFFORTS;

/** Default agent for a role. Absent `model`/`effort` = do not pass (the SDK picks). */
export interface AgentDefault {
  provider: AgentProviderId;
  model?: string;
  effort?: string;
}

export const MAX_MODEL_LENGTH = 200;

/** Settings stored in the DB (D-11: API keys are never stored). */
export interface AppSettings {
  /** Default implementer agent (B-002). */
  defaultImplementer: AgentDefault;
  /**
   * Default reviewer agent (B-006: a task without its own reviewer uses this provider). When the key
   * was never saved, `provider` is the server's fallback (AIDEV_REVIEWER, else codex), see SettingsStore.
   */
  defaultReviewer: AgentDefault;
  /**
   * B-108: model/effort of the coordinator's turns (splitting an epic, answering about a proposal). The provider is always
   * Claude (a coordinator runs as the implementer role, Q15). Unset fields follow `defaultImplementer`.
   */
  defaultCoordinator: AgentDefault;
  /** App-wide default for `max_iterations` (D-23: task > gates.yaml > this). */
  defaultMaxIterations: number;
  /** App-wide token cap (input + output, B-072; task > skill > this); null = no limit (default). */
  defaultBudgetCap: number | null;
  /** Models the user turned on or added by hand (B-008). The catalog in models.ts is only a suggestion list. */
  enabledModels: { provider: AgentProviderId; model: string }[];
  /** Extra G0 denylist entries: case-insensitive regular expression sources. */
  denylist: string[];
  /** Sessions running at the same time (B-026, 1–MAX_SLOTS). */
  maxParallel: number;
  /** Sessions of one project running at the same time (B-026, 1–MAX_SLOTS). */
  maxPerProject: number;
  /** Agent turns at the same time per provider id, e.g. `{claude: 1}`; a provider without an entry is unlimited (B-026). */
  providerConcurrency: Record<string, number>;
  /** Accept flows with `review: none` (B-054, D-121c); default off. */
  allowFlowsWithoutReview: boolean;
  /** B-064 (Q24): coordinator tasks (`POST /api/tasks {kind: 'coordinator'}`) may run; default off (409 `coordinator_disabled`). */
  coordinatorEnabled: boolean;
  /** B-064: agent turns per coordinator task (1–MAX_COORDINATOR_TURNS), default 5. */
  coordinatorMaxTurns: number;
}

export const DEFAULT_SETTINGS: AppSettings = {
  defaultMaxIterations: 5,
  defaultBudgetCap: null,
  denylist: [],
  enabledModels: [],
  defaultImplementer: { provider: 'claude' },
  defaultReviewer: { provider: 'codex' },
  defaultCoordinator: { provider: 'claude' },
  maxParallel: 2,
  maxPerProject: 1,
  providerConcurrency: {},
  allowFlowsWithoutReview: false,
  coordinatorEnabled: false,
  coordinatorMaxTurns: 5,
};

/** Upper bound of coordinatorMaxTurns. */
export const MAX_COORDINATOR_TURNS = 50;
const turnCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_COORDINATOR_TURNS;

/** Upper bound of maxParallel, maxPerProject and each providerConcurrency entry. */
export const MAX_SLOTS = 16;

const slotCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_SLOTS;

/** Validates `providerConcurrency`: `{[providerId]: 1–MAX_SLOTS}`; a null value removes the entry (unlimited). */
export function parseProviderConcurrency(v: unknown): { value?: Record<string, number>; error?: string } {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return { error: 'providerConcurrency must be an object' };
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(v as Record<string, unknown>)) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(k)) return { error: `providerConcurrency: invalid provider id "${k.slice(0, 40)}"` };
    if (n === null) continue;
    if (!slotCount(n)) return { error: `providerConcurrency.${k} must be an integer between 1 and ${MAX_SLOTS} (or null = unlimited)` };
    out[k] = n;
  }
  return { value: out };
}

/** Validates one agent default; empty `model`/`effort` strings mean "not set". */
export function parseAgentDefault(v: unknown, field: string): { value?: AgentDefault; error?: string } {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return { error: `${field} must be an object` };
  const o = v as Record<string, unknown>;
  if (typeof o.provider !== 'string' || !(AGENT_PROVIDERS as readonly string[]).includes(o.provider)) {
    return { error: `${field}.provider must be one of: ${AGENT_PROVIDERS.join(', ')}` };
  }
  const provider = o.provider as AgentProviderId;
  const out: AgentDefault = { provider };
  if (o.model !== undefined && o.model !== null) {
    if (typeof o.model !== 'string') return { error: `${field}.model must be a string` };
    const m = o.model.trim();
    if (m.length > MAX_MODEL_LENGTH) return { error: `${field}.model is too long (max ${MAX_MODEL_LENGTH} characters)` };
    if (/[\s\u0000-\u001f]/.test(m)) return { error: `${field}.model must not contain whitespace or control characters` };
    if (m) out.model = m;
  }
  if (o.effort !== undefined && o.effort !== null) {
    if (typeof o.effort !== 'string') return { error: `${field}.effort must be a string` };
    const e = o.effort.trim();
    if (e) {
      if (!EFFORTS[provider].includes(e)) return { error: `${field}.effort for ${provider} must be one of: ${EFFORTS[provider].join(', ')}` };
      out.effort = e;
    }
  }
  return { value: out };
}

export const MAX_ENABLED_MODELS = 200;

/** Validates `enabledModels`: `{provider, model}[]`, trimmed, de-duplicated, model required (same rules as a default's model). */
export function parseEnabledModels(v: unknown): { value?: AppSettings['enabledModels']; error?: string } {
  if (!Array.isArray(v)) return { error: 'enabledModels must be an array' };
  if (v.length > MAX_ENABLED_MODELS) return { error: `enabledModels has too many entries (max ${MAX_ENABLED_MODELS})` };
  const out: AppSettings['enabledModels'] = [];
  const seen = new Set<string>();
  for (const [i, item] of v.entries()) {
    const r = parseAgentDefault(item, `enabledModels[${i}]`);
    if (r.error) return { error: r.error };
    if (!r.value!.model) return { error: `enabledModels[${i}].model is required` };
    const k = `${r.value!.provider}\u0000${r.value!.model}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ provider: r.value!.provider, model: r.value!.model! });
  }
  return { value: out };
}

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
  if (p.defaultBudgetCap !== undefined) {
    const n = p.defaultBudgetCap;
    if (n !== null && (typeof n !== 'number' || !Number.isInteger(n) || n < 1)) return { error: 'defaultBudgetCap must be null (no limit) or an integer >= 1 (tokens)' };
    out.defaultBudgetCap = n;
  }
  for (const key of ['defaultImplementer', 'defaultReviewer'] as const) {
    if (p[key] === undefined) continue;
    const r = parseAgentDefault(p[key], key);
    if (r.error) return { error: r.error };
    // Q15: only Claude can implement (same message as a task's implementer, B-006/B-007).
    const implErr = key === 'defaultImplementer' ? implementerProviderError(r.value!.provider) : undefined;
    if (implErr) return { error: `defaultImplementer.provider: ${implErr}` };
    out[key] = r.value!;
  }
  if (p.defaultCoordinator !== undefined) {
    const r = parseAgentDefault(p.defaultCoordinator, 'defaultCoordinator');
    if (r.error) return { error: r.error };
    if (r.value!.provider !== 'claude') return { error: 'defaultCoordinator.provider must be claude (the coordinator runs as the implementer)' };
    out.defaultCoordinator = r.value!;
  }
  if (p.enabledModels !== undefined) {
    const r = parseEnabledModels(p.enabledModels);
    if (r.error) return { error: r.error };
    out.enabledModels = r.value!;
  }
  for (const key of ['maxParallel', 'maxPerProject'] as const) {
    if (p[key] === undefined) continue;
    if (!slotCount(p[key])) return { error: `${key} must be an integer between 1 and ${MAX_SLOTS}` };
    out[key] = p[key];
  }
  if (p.providerConcurrency !== undefined) {
    const r = parseProviderConcurrency(p.providerConcurrency);
    if (r.error) return { error: r.error };
    out.providerConcurrency = r.value!;
  }
  if (p.allowFlowsWithoutReview !== undefined) {
    if (typeof p.allowFlowsWithoutReview !== 'boolean') return { error: 'allowFlowsWithoutReview must be a boolean' };
    out.allowFlowsWithoutReview = p.allowFlowsWithoutReview;
  }
  if (p.coordinatorEnabled !== undefined) {
    if (typeof p.coordinatorEnabled !== 'boolean') return { error: 'coordinatorEnabled must be a boolean' };
    out.coordinatorEnabled = p.coordinatorEnabled;
  }
  if (p.coordinatorMaxTurns !== undefined) {
    if (!turnCount(p.coordinatorMaxTurns)) return { error: `coordinatorMaxTurns must be an integer between 1 and ${MAX_COORDINATOR_TURNS}` };
    out.coordinatorMaxTurns = p.coordinatorMaxTurns;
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
export interface SettingsStoreOptions {
  /**
   * `defaultReviewer.provider` while the user has not saved `defaultReviewer` (B-006): the server passes
   * AIDEV_REVIEWER here so it stays the effective default. Saving the key (any provider) overrides it.
   */
  defaultReviewerProvider?: AgentProviderId;
}

export class SettingsStore {
  constructor(
    private readonly db: Db,
    private readonly options: SettingsStoreOptions = {},
  ) {
    db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  }

  get(): AppSettings {
    return this.read().settings;
  }

  /**
   * Which agent defaults come from a saved row (B-006). Unsaved: the reviewer follows AIDEV_REVIEWER and
   * the implementer is Claude. A saved implementer row whose provider is not Claude counts as unsaved.
   */
  saved(): { defaultImplementer: boolean; defaultReviewer: boolean } {
    return this.read().saved;
  }

  private read(): { settings: AppSettings; saved: { defaultImplementer: boolean; defaultReviewer: boolean } } {
    const saved = { defaultImplementer: false, defaultReviewer: false };
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
    const s: AppSettings = { ...DEFAULT_SETTINGS, denylist: [], enabledModels: [], providerConcurrency: {}, defaultImplementer: { ...DEFAULT_SETTINGS.defaultImplementer }, defaultCoordinator: { ...DEFAULT_SETTINGS.defaultCoordinator }, defaultReviewer: { provider: this.options.defaultReviewerProvider ?? DEFAULT_SETTINGS.defaultReviewer.provider } };
    for (const r of rows) {
      try {
        const v: unknown = JSON.parse(r.value);
        if (r.key === 'defaultMaxIterations' && typeof v === 'number' && Number.isInteger(v) && v >= 1) s.defaultMaxIterations = v;
        if (r.key === 'defaultBudgetCap' && typeof v === 'number' && Number.isInteger(v) && v >= 1) s.defaultBudgetCap = v;
        if (r.key === 'defaultImplementer' || r.key === 'defaultReviewer') {
          const parsed = parseAgentDefault(v, r.key);
          // Q15: a non-Claude implementer saved before B-006 is ignored (Claude, without its model/effort).
          if (parsed.value && !(r.key === 'defaultImplementer' && implementerProviderError(parsed.value.provider))) {
            s[r.key] = parsed.value;
            saved[r.key] = true;
          }
        }
        if (r.key === 'defaultCoordinator') {
          const parsed = parseAgentDefault(v, r.key);
          if (parsed.value?.provider === 'claude') s.defaultCoordinator = parsed.value;
        }
        if (r.key === 'enabledModels') {
          const parsed = parseEnabledModels(v);
          if (parsed.value) s.enabledModels = parsed.value;
        }
        if ((r.key === 'maxParallel' || r.key === 'maxPerProject') && slotCount(v)) s[r.key] = v;
        if (r.key === 'providerConcurrency') {
          const parsed = parseProviderConcurrency(v);
          if (parsed.value) s.providerConcurrency = parsed.value;
        }
        if (r.key === 'allowFlowsWithoutReview' && typeof v === 'boolean') s.allowFlowsWithoutReview = v;
        if (r.key === 'coordinatorEnabled' && typeof v === 'boolean') s.coordinatorEnabled = v;
        if (r.key === 'coordinatorMaxTurns' && turnCount(v)) s.coordinatorMaxTurns = v;
        if (r.key === 'denylist' && Array.isArray(v)) s.denylist = v.filter((x): x is string => typeof x === 'string');
      } catch {
        // ignore a corrupt row; the default applies
      }
    }
    return { settings: s, saved };
  }

  update(patch: Partial<AppSettings>): AppSettings {
    const stmt = this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    this.db.transaction(() => {
      for (const [k, v] of Object.entries(patch)) if (v !== undefined) stmt.run(k, JSON.stringify(v));
    })();
    return this.get();
  }
}
