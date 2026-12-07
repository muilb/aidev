import type { AgentProviderId, AppSettings } from './settings.js';
import { AGENT_PROVIDERS } from './settings.js';

/** Suggested models only (B-008, D-104): users can add any model id; nothing here is validated against a provider. */
export interface ModelRef {
  provider: AgentProviderId;
  model: string;
}

/**
 * Starting catalog. Every id has a source inside this repo or the installed SDK type definitions
 * (neither installed SDK exposes a static list; see D-104). Add or remove entries freely.
 */
export const MODEL_CATALOG: readonly ModelRef[] = [
  // claude-agent-sdk sdk.d.ts, `Options.model` doc: "Examples: 'claude-sonnet-5', 'claude-opus-4-8', 'claude-fable-5'"
  { provider: 'claude', model: 'claude-sonnet-5' },
  { provider: 'claude', model: 'claude-opus-4-8' },
  { provider: 'claude', model: 'claude-fable-5' },
  // docs/HARNESS-ANALYSIS.md, agents.yaml example (section "Danh sách agent")
  { provider: 'claude', model: 'claude-opus-5-5' },
  { provider: 'claude', model: 'claude-sonnet-5-5' },
  // docs/HARNESS-UI-PLAN.md and docs/BACKLOG.md (reviewer example "gpt-5-codex")
  { provider: 'codex', model: 'gpt-5-codex' },
  // docs/DECISIONS.md D-96 and packages/core/src/providers/errors.ts (model-unavailable example)
  { provider: 'codex', model: 'gpt-5.4' },
  // B-070, `copilot help config` (`model` key) of @github/copilot 1.0.118 as noted by the D-146 spike (copilot is not installed here, so the
  // list was not re-read; the Copilot CLI also accepts other ids and the account decides which work: use Check access)
  { provider: 'copilot', model: 'claude-sonnet-5.5' },
  // docs/HARNESS-ANALYSIS.md, agents.yaml example (`security: { provider: copilot, model: gpt-5.2 }`)
  { provider: 'copilot', model: 'gpt-5.2' },
];

export type ModelStatus = 'unchecked' | 'available' | 'unavailable';

export interface ModelView {
  provider: AgentProviderId;
  model: string;
  /** In `enabledModels` or a configured default (B-010 checks the enabled ones). */
  enabled: boolean;
  /** Where the row comes from: built-in catalog, user-added (`enabledModels`), or only a settings default. */
  source: 'catalog' | 'custom' | 'default';
  status: ModelStatus;
  checkedAt: string | null;
  /** Why the last check was `unchecked` or `unavailable` (B-010); absent when there is nothing to report. */
  error?: string;
}

const key = (m: ModelRef) => `${m.provider}\u0000${m.model}`;

/** Catalog ∪ enabledModels ∪ default models of settings, grouped by provider (catalog order first within a provider). */
export function listModels(
  settings: Pick<AppSettings, 'enabledModels' | 'defaultImplementer' | 'defaultReviewer'> & Partial<Pick<AppSettings, 'defaultCoordinator'>>,
  /** Cached check outcome (B-010); without it every row is `unchecked`. */
  statusOf?: (m: ModelRef) => Pick<ModelView, 'status' | 'checkedAt' | 'error'>,
): ModelView[] {
  const enabled = new Set(settings.enabledModels.map(key));
  const defaults: ModelRef[] = [settings.defaultImplementer, settings.defaultReviewer, ...(settings.defaultCoordinator ? [settings.defaultCoordinator] : [])].flatMap((d) => (d.model ? [{ provider: d.provider, model: d.model }] : []));
  for (const d of defaults) enabled.add(key(d));
  const rows = new Map<string, ModelView>();
  const add = (m: ModelRef, source: ModelView['source']) => {
    if (rows.has(key(m))) return;
    rows.set(key(m), { provider: m.provider, model: m.model, enabled: enabled.has(key(m)), source, ...(statusOf?.(m) ?? { status: 'unchecked', checkedAt: null }) });
  };
  for (const m of MODEL_CATALOG) add(m, 'catalog');
  for (const m of settings.enabledModels) add(m, 'custom');
  for (const m of defaults) add(m, 'default');
  return [...rows.values()].sort((a, b) => AGENT_PROVIDERS.indexOf(a.provider) - AGENT_PROVIDERS.indexOf(b.provider));
}
