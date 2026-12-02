import type { ProviderId } from './agentDefaults';
import type { ModelView } from './types';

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
