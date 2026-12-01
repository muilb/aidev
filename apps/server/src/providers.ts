/**
 * Provider wiring (one small file, so it is easy to adjust).
 *
 *  - Real mode: ClaudeProvider (implementer) + CodexProvider (reviewer, read-only sandbox, D-16).
 *    The Settings denylist is passed to the Claude provider's G0 guard as `extraDenylist`;
 *    it is read at the start of every agent turn so edits apply to the next turn.
 *  - Fake mode (`AIDEV_FAKE=pass|fix-then-pass`): FakeProvider scenarios for both roles; gates,
 *    workspace, DB and audit stay real.
 */
import { ClaudeProvider, CodexProvider, FakeProvider, fakeScenario, type AgentProvider, type AgentRunInput } from '@aidev/core';
import type { SettingsStore } from './settings.js';

export const FAKE_MODES = ['pass', 'fix-then-pass'] as const;
export type FakeMode = (typeof FAKE_MODES)[number];

export function parseFakeMode(raw: string | undefined): FakeMode | null {
  const v = raw?.trim();
  if (!v) return null;
  if ((FAKE_MODES as readonly string[]).includes(v)) return v as FakeMode;
  throw new Error(`AIDEV_FAKE must be one of: ${FAKE_MODES.join(', ')} (got "${v}")`);
}

export interface Providers {
  implementer: AgentProvider;
  reviewer: AgentProvider;
  fakeMode: FakeMode | null;
}

/** Builds a fresh ClaudeProvider per turn so the current denylist setting is honoured. */
class SettingsAwareClaudeProvider implements AgentProvider {
  readonly id = 'claude' as const;
  constructor(private readonly settings: SettingsStore) {}
  run(input: AgentRunInput) {
    return new ClaudeProvider({ g0: { extraDenylist: this.settings.get().denylist } }).run(input);
  }
}

export function createProviders(opts: { fakeMode: FakeMode | null; fakeDelayMs?: number; settings: SettingsStore }): Providers {
  if (opts.fakeMode) {
    const scenario = () => fakeScenario(opts.fakeMode!, { delayMs: opts.fakeDelayMs ?? 300 });
    return { implementer: new FakeProvider(scenario()), reviewer: new FakeProvider(scenario()), fakeMode: opts.fakeMode };
  }
  return { implementer: new SettingsAwareClaudeProvider(opts.settings), reviewer: new CodexProvider(), fakeMode: null };
}
