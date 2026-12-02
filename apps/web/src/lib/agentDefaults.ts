import type { AgentDefault } from './types';

export type ProviderId = AgentDefault['provider'];

export const PROVIDER_LABEL: Record<ProviderId, string> = { claude: 'Claude', codex: 'Codex' };

/** Effort values the SDKs accept (mirrors the server; providers ignore other values, D-96). */
export const EFFORT_OPTIONS: Record<ProviderId, readonly string[]> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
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

/** The reviewer provider setting only takes effect once per-task providers exist (B-006). */
export function reviewerProviderNote(setting: ProviderId, running: string | undefined): string {
  if (!running || running === 'fake') return 'The provider setting has no effect yet: the reviewer still follows AIDEV_REVIEWER.';
  if (setting === running) return 'The provider setting has no effect yet: the reviewer still follows AIDEV_REVIEWER (currently the same).';
  return `The provider setting has no effect yet: the reviewer still follows AIDEV_REVIEWER (currently ${PROVIDER_LABEL[running as ProviderId] ?? running}), so this model and effort are not applied.`;
}
