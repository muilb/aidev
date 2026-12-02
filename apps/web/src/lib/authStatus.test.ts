import { describe, expect, it } from 'vitest';
import { authView, LOGIN_COMMAND } from './authStatus';

describe('authView (B-070)', () => {
  it('shows Copilot "unknown" neutrally with the login hint', () => {
    const v = authView('copilot', 'unknown', false);
    expect(v).toMatchObject({ label: 'Cannot verify', tone: 'idle', showLogin: true });
    expect(v.note).toContain('normal');
    expect(LOGIN_COMMAND.copilot).toBe('copilot login');
  });

  it('keeps unknown a warning for the other providers, missing a problem, ok quiet', () => {
    expect(authView('claude', 'unknown', false).tone).toBe('wait');
    expect(authView('codex', 'unknown', false).note).toBeUndefined();
    expect(authView('copilot', 'missing', false)).toMatchObject({ tone: 'bad', showLogin: true });
    expect(authView('codex', 'ok', false)).toMatchObject({ tone: 'ok', label: 'Logged in', showLogin: false });
  });

  it('is quiet while loading or without data', () => {
    expect(authView('copilot', undefined, true)).toMatchObject({ label: 'Checking…', showLogin: false });
    expect(authView('copilot', undefined, false).label).toBe('Unknown');
  });
});
