import type { AgentDefault } from './types';

/**
 * Providers an agent may use: a copy of `AGENT_PROVIDERS` (apps/server/src/settings.ts) / `AGENT_PROVIDER_IDS` (core), because the web
 * does not import core. `apps/server/src/webParity.test.ts` requires the same list (B-070).
 */
export const PROVIDER_IDS = ['claude', 'codex', 'copilot'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export const PROVIDER_LABEL: Record<ProviderId, string> = { claude: 'Claude', codex: 'Codex', copilot: 'GitHub Copilot' };

/** Providers a Settings role may pick: Claude alone implements (Q15, D-146); every provider reviews (Copilot is read-only, D-146). */
export function providersFor(role: 'implementer' | 'reviewer'): readonly ProviderId[] {
  return role === 'implementer' ? ['claude'] : PROVIDER_IDS;
}

/** Effort values the SDKs accept (mirrors the server; providers ignore other values, D-96). */
export const EFFORT_OPTIONS: Record<ProviderId, readonly string[]> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  // `copilot --help`, --reasoning-effort (D-146)
  copilot: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
};

/** Form state for one agent default; strings so inputs stay controlled. */
export interface AgentForm {
  provider: ProviderId;
  model: string;
  effort: string;
}

export function toAgentForm(d: AgentDefault | undefined, fallback: ProviderId): AgentForm {
  return { provider: d?.provider ?? fallback, model: d?.model ?? '', effort: d?.effort ?? '' };
}

/** Payload for PUT /api/settings; empty model/effort are sent as '' so the server clears them. */
export function toAgentPayload(f: AgentForm): AgentDefault & { model: string; effort: string } {
  const effort = EFFORT_OPTIONS[f.provider].includes(f.effort) ? f.effort : '';
  return { provider: f.provider, model: f.model.trim(), effort };
}

/** Keeps the effort valid when the provider changes. */
export function withProvider(f: AgentForm, provider: ProviderId): AgentForm {
  return { ...f, provider, effort: EFFORT_OPTIONS[provider].includes(f.effort) ? f.effort : '' };
}

/** One-line summary, e.g. "Codex · gpt-5-codex · effort high". */
export function describeAgent(f: AgentForm): string {
  const parts: string[] = [PROVIDER_LABEL[f.provider]];
  parts.push(f.model.trim() || 'SDK default model');
  if (f.effort) parts.push(`effort ${f.effort}`);
  return parts.join(' · ');
}

/** @deprecated Pre-B-006 wording (the setting now has effect); the page uses reviewerSourceNote. */
export function reviewerProviderNote(setting: ProviderId, running: string | undefined): string {
  if (!running || running === 'fake') return 'The provider setting has no effect yet: the reviewer still follows AIDEV_REVIEWER.';
  if (setting === running) return 'The provider setting has no effect yet: the reviewer still follows AIDEV_REVIEWER (currently the same).';
  return `The provider setting has no effect yet: the reviewer still follows AIDEV_REVIEWER (currently ${PROVIDER_LABEL[running as ProviderId] ?? running}), so this model and effort are not applied.`;
}

export type AgentDefaultKey = 'defaultImplementer' | 'defaultReviewer';
const FALLBACK: Record<AgentDefaultKey, ProviderId> = { defaultImplementer: 'claude', defaultReviewer: 'codex' };

/** True when the form differs from what was loaded (compared as payloads, so whitespace/invalid effort do not count). */
export function agentFormDirty(form: AgentForm, loaded: AgentDefault | undefined, fallback: ProviderId): boolean {
  const a = toAgentPayload(form);
  const b = toAgentPayload(toAgentForm(loaded, fallback));
  return a.provider !== b.provider || a.model !== b.model || a.effort !== b.effort;
}

/**
 * The agent-default part of PUT /api/settings: only the groups the user changed (B-006). Sending an
 * unchanged group would save the value the server derived (e.g. AIDEV_REVIEWER) and pin it.
 */
export function changedAgentDefaults(
  forms: Record<AgentDefaultKey, AgentForm>,
  loaded: Partial<Record<AgentDefaultKey, AgentDefault>> | undefined,
): Partial<Record<AgentDefaultKey, ReturnType<typeof toAgentPayload>>> {
  const out: Partial<Record<AgentDefaultKey, ReturnType<typeof toAgentPayload>>> = {};
  for (const key of ['defaultImplementer', 'defaultReviewer'] as const) {
    if (agentFormDirty(forms[key], loaded?.[key], FALLBACK[key])) out[key] = toAgentPayload(forms[key]);
  }
  return out;
}

/** Where the default reviewer comes from (B-006): a saved Settings value, or AIDEV_REVIEWER while nothing is saved. */
export function reviewerSourceNote(saved: boolean | undefined, dirty: boolean, running: string | undefined): string {
  if (running === 'fake') return 'Fake mode: agents are scripted; this setting applies in real mode.';
  if (dirty) return saved ? 'Saving changes the default reviewer for new tasks.' : 'Saving makes this the default reviewer for new tasks, instead of AIDEV_REVIEWER.';
  if (saved) return 'Saved: tasks without their own reviewer use this provider (AIDEV_REVIEWER is not used).';
  const label = running ? (PROVIDER_LABEL[running as ProviderId] ?? running) : '…';
  return `Not saved: tasks without their own reviewer follow AIDEV_REVIEWER (currently ${label}). Change a field and save to set a default here.`;
}
