import { EFFORT_OPTIONS, PROVIDER_LABEL, type ProviderId } from './agentDefaults';
import type { AgentDefault, AgentSource, ModelBlock, ModelView, SettingsData, SkillAgentsWire } from './types';

/** Same bound as the server (D-101). */
export const MAX_MODEL_LENGTH = 200;

export type ModelStatus = ModelView['status'];

const PROVIDER_ORDER: Record<string, number> = { claude: 0, codex: 1 };

/** Provider, then default model first, then enabled before disabled, then by name. */
export function sortModels(rows: readonly ModelView[]): ModelView[] {
  const rank = (m: ModelView) => (m.source === 'default' ? 0 : m.enabled ? 1 : 2);
  return [...rows].sort(
    (a, b) => (PROVIDER_ORDER[a.provider] ?? 9) - (PROVIDER_ORDER[b.provider] ?? 9) || rank(a) - rank(b) || a.model.localeCompare(b.model),
  );
}

export function modelsFor(rows: readonly ModelView[], provider: string): ModelView[] {
  return sortModels(rows).filter((m) => m.provider === provider);
}

export function modelKey(m: { provider: string; model: string }): string {
  return `${m.provider}:${m.model}`;
}

export function statusOf(rows: readonly ModelView[] | undefined, provider: string, model: string): ModelStatus {
  return rows?.find((m) => m.provider === provider && m.model === model)?.status ?? 'unchecked';
}

export const STATUS_LABEL: Record<ModelStatus, string> = { unchecked: 'Not checked', available: 'Available', unavailable: 'Unavailable' };
export const STATUS_TONE: Record<ModelStatus, 'idle' | 'ok' | 'bad'> = { unchecked: 'idle', available: 'ok', unavailable: 'bad' };

/** Replacement models of the same provider: not unavailable, and available or enabled (available first). Mirrors the server's 422 `suggestions`. */
export function suggestReplacements(rows: readonly ModelView[], provider: string, model: string): string[] {
  return sortModels(rows)
    .filter((m) => m.provider === provider && m.model !== model && m.status !== 'unavailable' && (m.status === 'available' || m.enabled))
    .sort((a, b) => Number(b.status === 'available') - Number(a.status === 'available'))
    .map((m) => m.model);
}

/** The next `enabledModels` array after switching one model on or off. Models enabled only as a default are not stored. */
export function toggledEnabled(rows: readonly ModelView[], target: { provider: string; model: string }, on: boolean): { provider: ProviderId; model: string }[] {
  const out = rows
    .filter((m) => m.enabled && m.source !== 'default' && modelKey(m) !== modelKey(target))
    .map((m) => ({ provider: m.provider, model: m.model }));
  if (on) out.push({ provider: target.provider as ProviderId, model: target.model });
  return out;
}

/** Validates the "add model" input; returns the trimmed model or an error. */
export function validateNewModel(rows: readonly ModelView[], provider: string, input: string): { model?: string; error?: string } {
  const model = input.trim();
  if (!model) return { error: 'Enter a model id' };
  if (/\s/.test(model)) return { error: 'A model id cannot contain spaces' };
  if (model.length > MAX_MODEL_LENGTH) return { error: `A model id is at most ${MAX_MODEL_LENGTH} characters` };
  if (rows.some((m) => m.provider === provider && m.model === model)) return { error: `${model} is already in the list` };
  return { model };
}

/** Label for the "check all" button: it names how many real agent turns it will spend. */
export function checkAllLabel(rows: readonly ModelView[]): string {
  const n = rows.filter((m) => m.enabled).length;
  return `Check ${n} enabled model${n === 1 ? '' : 's'}`;
}

export function checkAllWarning(rows: readonly ModelView[]): string {
  const n = rows.filter((m) => m.enabled).length;
  return `Each check runs one real agent turn and uses quota (up to 60 s per model, one after another). Checking all runs ${n}; prefer the Check button on a single model.`;
}

/** "3 min ago" style text for a row. */
export function checkedText(checkedAt: string | null, now: number): string {
  if (!checkedAt) return 'never';
  const s = Math.max(0, Math.round((now - Date.parse(checkedAt)) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  return `${Math.floor(s / 3600)} h ago`;
}

// ------------------------------------------------------------------ New session: Agents block (B-012)

export type Role = 'implementer' | 'reviewer';

/** What the user typed for one role; '' = not set (inherit). */
export interface AgentChoice {
  provider: string;
  model: string;
  effort: string;
}
export const EMPTY_CHOICE: AgentChoice = { provider: '', model: '', effort: '' };
export type AgentChoicePayload = { provider?: string; model?: string; effort?: string };

/** Body field for a role; undefined when nothing is set (so the task keeps following defaults). */
export function choicePayload(c: AgentChoice): AgentChoicePayload | undefined {
  const out: AgentChoicePayload = {};
  if (c.provider) out.provider = c.provider;
  if (c.model.trim()) out.model = c.model.trim();
  if (c.effort) out.effort = c.effort;
  return Object.keys(out).length ? out : undefined;
}

export interface EffectiveField {
  value: string | null;
  source: AgentSource;
}
export interface EffectivePreview {
  provider: { value: string; source: AgentSource };
  model: EffectiveField;
  effort: EffectiveField;
}

export interface PreviewInput {
  settings: Pick<SettingsData, 'defaultImplementer' | 'defaultReviewer' | 'defaultImplementerSaved' | 'defaultReviewerSaved'> | undefined;
  /** /api/meta.reviewer: the reviewer AIDEV_REVIEWER (or the built-in default) gives when nothing is saved. */
  metaReviewer?: string;
  /** B-037: `agents` of the skill picked by hand; sits between the task's own choice and Settings (D-128). */
  skillAgents?: SkillAgentsWire;
}

/** Client-side mirror of the server's effectiveAgents (D-108), to show the values before the task exists. */
export function previewAgent(role: Role, c: AgentChoice, input: PreviewInput): EffectivePreview {
  const def: AgentDefault | undefined = role === 'implementer' ? input.settings?.defaultImplementer : input.settings?.defaultReviewer;
  const saved = role === 'implementer' ? input.settings?.defaultImplementerSaved : input.settings?.defaultReviewerSaved;
  const sk = input.skillAgents?.[role] ?? {};
  let provider: string;
  let ps: AgentSource;
  if (role === 'implementer') [provider, ps] = ['claude', c.provider ? 'task' : sk.provider ? 'skill' : 'default'];
  else if (c.provider) [provider, ps] = [c.provider, 'task'];
  else if (sk.provider) [provider, ps] = [sk.provider, 'skill'];
  else if (saved && def) [provider, ps] = [def.provider, 'settings'];
  else [provider, ps] = [input.metaReviewer && input.metaReviewer !== 'fake' ? input.metaReviewer : (def?.provider ?? 'codex'), 'default'];
  const applies = !!saved && def?.provider === provider;
  // A skill's model/effort only apply to its own provider (or, when it names none, when the task picked no provider): the server's rule.
  const skillApplies = (sk.provider ?? (c.provider ? undefined : provider)) === provider;
  const pick = (t: string, k: string | undefined, d: string | undefined): EffectiveField =>
    t ? { value: t, source: 'task' } : skillApplies && k ? { value: k, source: 'skill' } : applies && d ? { value: d, source: 'settings' } : { value: null, source: 'default' };
  return { provider: { value: provider, source: ps }, model: pick(c.model.trim(), sk.model, def?.model), effort: pick(c.effort, sk.effort, def?.effort) };
}

export const SOURCE_LABEL: Record<AgentSource, string> = { task: 'this task', skill: 'the skill', settings: 'Settings', env: 'AIDEV_REVIEWER', default: 'default' };

/** One line: "Codex (Settings) · gpt-5.4 (this task) · effort SDK default". */
export function describePreview(p: EffectivePreview): string {
  const f = (prefix: string, v: string | null, s: AgentSource, empty: string) => `${prefix}${v ?? empty} (${SOURCE_LABEL[s]})`;
  return [
    f('', PROVIDER_LABEL[p.provider.value as ProviderId] ?? p.provider.value, p.provider.source, ''),
    f('', p.model.value, p.model.source, 'SDK default model'),
    f('effort ', p.effort.value, p.effort.source, 'SDK default'),
  ].join(' · ');
}

export interface RoleCheck {
  blocked: boolean;
  reason?: string;
  suggestions: string[];
  status: ModelStatus;
}

/** A role is blocked at the form when its effective model is cached unavailable (the server would answer 422). */
export function checkRole(role: Role, c: AgentChoice, input: PreviewInput, rows: readonly ModelView[] | undefined): RoleCheck {
  const p = previewAgent(role, c, input);
  const model = p.model.value;
  if (!model) return { blocked: false, suggestions: [], status: 'unchecked' };
  const status = statusOf(rows, p.provider.value, model);
  if (status !== 'unavailable') return { blocked: false, suggestions: [], status };
  const suggestions = suggestReplacements(rows ?? [], p.provider.value, model);
  const hint = suggestions.length ? `Try ${suggestions.slice(0, 3).join(', ')}.` : 'Pick another model.';
  return { blocked: true, reason: `${model} is not available for ${PROVIDER_LABEL[p.provider.value as ProviderId] ?? p.provider.value}. ${hint}`, suggestions, status };
}

/** Effort choices for a provider ('' = the role's effective one, treated as the given fallback). */
export function effortChoices(provider: string): readonly string[] {
  return EFFORT_OPTIONS[provider in EFFORT_OPTIONS ? (provider as ProviderId) : 'claude'];
}

/** Keeps the effort valid when the provider choice changes. */
export function withChoiceProvider(c: AgentChoice, provider: string): AgentChoice {
  return { ...c, provider, effort: c.effort && effortChoices(provider).includes(c.effort) ? c.effort : '' };
}

export function isModelBlock(body: unknown): body is ModelBlock {
  const b = body as Partial<ModelBlock> | null | undefined;
  return !!b && typeof b.error === 'string' && (b.role === 'implementer' || b.role === 'reviewer') && typeof b.model === 'string' && Array.isArray(b.suggestions);
}

/** Submit is allowed when a repository and a description exist and no role is blocked. */
export function canSubmit(form: { hasProject: boolean; description: string; busy: boolean }, checks: Record<Role, RoleCheck>): boolean {
  return form.hasProject && !!form.description.trim() && !form.busy && !checks.implementer.blocked && !checks.reviewer.blocked;
}

type RawAgents = {
  implementerProvider?: string | null;
  implementerModel?: string | null;
  implementerEffort?: string | null;
  reviewerProvider?: string | null;
  reviewerModel?: string | null;
  reviewerEffort?: string | null;
};

/** True when the task stored any raw agent value (D-108). */
export function hasAgentChoice(t: RawAgents): boolean {
  return !!(t.implementerProvider || t.implementerModel || t.implementerEffort || t.reviewerProvider || t.reviewerModel || t.reviewerEffort);
}

/** Agent choices copied from an existing task (raw values, not resolved ones). */
export function choicesFromTask(t: RawAgents): Record<Role, AgentChoice> {
  return {
    implementer: { provider: t.implementerProvider ?? '', model: t.implementerModel ?? '', effort: t.implementerEffort ?? '' },
    reviewer: { provider: t.reviewerProvider ?? '', model: t.reviewerModel ?? '', effort: t.reviewerEffort ?? '' },
  };
}

/** B-108: the roles a model can be the Settings default for. */
export type DefaultRole = 'implementer' | 'reviewer' | 'coordinator';

/** Only Claude implements, and a coordinator runs as the implementer (Q15): other providers can only review. */
export function defaultRolesFor(provider: string): DefaultRole[] {
  return provider === 'claude' ? ['implementer', 'reviewer', 'coordinator'] : ['reviewer'];
}

type RoleDefaults = Pick<SettingsData, 'defaultImplementer' | 'defaultReviewer' | 'defaultCoordinator'>;

/** The Settings default of a role. */
export function roleDefault(settings: RoleDefaults | undefined, role: DefaultRole): AgentDefault | undefined {
  return role === 'implementer' ? settings?.defaultImplementer : role === 'reviewer' ? settings?.defaultReviewer : settings?.defaultCoordinator;
}

/** The settings key a role's default is saved under. */
export const ROLE_DEFAULT_KEY: Record<DefaultRole, 'defaultImplementer' | 'defaultReviewer' | 'defaultCoordinator'> = { implementer: 'defaultImplementer', reviewer: 'defaultReviewer', coordinator: 'defaultCoordinator' };

/**
 * B-108: which model the coordinator runs, said under the models table: its own, else the implementer's, else the
 * provider's default. (An epic created with its own model still wins.)
 */
export function coordinatorModelNote(settings: RoleDefaults | undefined): string {
  const own = settings?.defaultCoordinator?.model;
  if (own) return `The coordinator (it splits an epic into sessions) runs on ${own}.`;
  const impl = settings?.defaultImplementer?.model;
  return `The coordinator (it splits an epic into sessions) has no model of its own: it runs on the implementer's${impl ? ` (${impl})` : ', the provider default'}. "Use as coordinator" on a Claude model gives it one.`;
}
