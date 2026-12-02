/* B-070: how Settings shows the login state of each provider. Copilot's is often `unknown` (only a token variable can be checked, D-146): that is normal, not an error. */
import type { ProviderId } from './agentDefaults';

export type AuthState = 'ok' | 'missing' | 'unknown';

export const AUTH_LABEL: Record<AuthState, string> = { ok: 'Logged in', missing: 'Not logged in', unknown: 'Cannot verify' };

/** The command that signs a provider in. */
export const LOGIN_COMMAND: Record<ProviderId, string> = { claude: 'claude', codex: 'codex login', copilot: 'copilot login' };

export type AuthTone = 'ok' | 'bad' | 'wait' | 'idle';

export interface AuthView {
  label: string;
  tone: AuthTone;
  /** Show "To log in, run <command>". */
  showLogin: boolean;
  /** Extra line for a state that is not a problem. */
  note?: string;
}

/** Badge and hint for a provider's status; `unknown` is neutral for Copilot (nothing but a token variable can be checked) and a warning for the others. */
export function authView(provider: ProviderId, status: AuthState | undefined, loading: boolean): AuthView {
  if (loading) return { label: 'Checking…', tone: 'idle', showLogin: false };
  if (!status) return { label: 'Unknown', tone: 'idle', showLogin: false };
  if (status === 'ok') return { label: AUTH_LABEL.ok, tone: 'ok', showLogin: false };
  if (status === 'missing') return { label: AUTH_LABEL.missing, tone: 'bad', showLogin: true };
  if (provider === 'copilot') {
    return { label: AUTH_LABEL.unknown, tone: 'idle', showLogin: true, note: 'Copilot keeps its login in the CLI, which aidev cannot read, so this is normal. If a review fails with an auth error, sign in again.' };
  }
  return { label: AUTH_LABEL.unknown, tone: 'wait', showLogin: true };
}
