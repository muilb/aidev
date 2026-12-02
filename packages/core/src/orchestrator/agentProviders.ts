import type { AgentProvider } from '../providers/types.js';
import type { AgentRole } from './events.js';

/**
 * Providers that may implement (plan + write code). Q15: only Claude in M1–M7 — Codex runs in a
 * read-only sandbox and has no G0 guard (D-16, D-59), so it cannot be the implementer.
 */
export const IMPLEMENTER_PROVIDERS = ['claude'] as const;

/**
 * Returns the error message when `providerId` cannot be the implementer, or undefined when it can
 * (null/undefined/empty = "not chosen", the default applies). Shared with the API (B-007 → 400).
 */
export function implementerProviderError(providerId: string | null | undefined): string | undefined {
  if (providerId === null || providerId === undefined || providerId === '') return undefined;
  if ((IMPLEMENTER_PROVIDERS as readonly string[]).includes(providerId)) return undefined;
  return `implementer provider "${providerId}" is not supported: only ${IMPLEMENTER_PROVIDERS.join(', ')} can implement (codex runs in a read-only sandbox, D-16/D-59; Q15)`;
}

/** Thrown by a provider resolver for a provider id it cannot run in that role. */
export class UnsupportedProviderError extends Error {
  constructor(
    readonly role: AgentRole,
    readonly providerId: string,
    message?: string,
  ) {
    super(message ?? `unknown ${role} provider "${providerId}"`);
    this.name = 'UnsupportedProviderError';
  }
}

/**
 * Picks the provider of a role for one task (B-006). `providerId` is the task's own choice
 * (`tasks.<role>_provider`), undefined when the task did not choose: the resolver applies its default.
 * Throws (e.g. UnsupportedProviderError) for an id it cannot run; the task then ends FAILED `agent_error`.
 */
export type ResolveProvider = (role: AgentRole, providerId: string | undefined) => AgentProvider;
