import type { AgentConfig } from '@aidev/core';
import type { SettingsStore } from './settings.js';

/** Built-in roster from Settings (B-065): `implementer` writes (Claude, Q15), `reviewer` follows D-106. */
export function defaultAgents(settings: SettingsStore): Record<string, AgentConfig> {
  const s = settings.get();
  const pick = (a: { model?: string; effort?: string }) => ({ ...(a.model ? { model: a.model } : {}), ...(a.effort ? { effort: a.effort } : {}) });
  return {
    implementer: { provider: 'claude', access: 'write', ...pick(s.defaultImplementer) },
    reviewer: { provider: s.defaultReviewer.provider, access: 'read', ...pick(s.defaultReviewer) },
  };
}
