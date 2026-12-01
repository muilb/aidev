/**
 * Provider wiring (one small file, so it is easy to adjust).
 *
 *  - Real mode: ClaudeProvider (implementer) + CodexProvider (reviewer, read-only sandbox, D-16).
 *    The Settings denylist is passed to the Claude provider's G0 guard as `extraDenylist`;
 *    it is read at the start of every agent turn so edits apply to the next turn.
 *  - `AIDEV_REVIEWER=claude` (opt-in, D-95): Claude also reviews, in a separate read-only session,
 *    with the same Settings denylist. Default / `codex`: CodexProvider.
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

export const REVIEWERS = ['codex', 'claude'] as const;
export type ReviewerKind = (typeof REVIEWERS)[number];

/** `AIDEV_REVIEWER`: unset/empty → codex. */
export function parseReviewer(raw: string | undefined): ReviewerKind {
  const v = raw?.trim().toLowerCase();
  if (!v) return 'codex';
  if ((REVIEWERS as readonly string[]).includes(v)) return v as ReviewerKind;
  throw new Error(`AIDEV_REVIEWER must be one of: ${REVIEWERS.join(', ')} (got "${raw!.trim()}")`);
}

export interface Providers {
  implementer: AgentProvider;
  reviewer: AgentProvider;
  fakeMode: FakeMode | null;
  /** Which real reviewer runs; null in fake mode. */
  reviewerKind?: ReviewerKind | null;
}

/** Builds a fresh ClaudeProvider per turn so the current denylist setting is honoured. */
export class SettingsAwareClaudeProvider implements AgentProvider {
  readonly id = 'claude' as const;
  constructor(private readonly settings: SettingsStore) {}
  /** The provider for the next turn, configured from the current settings (exposed so wiring can be tested without the SDK). */
  current(): ClaudeProvider {
    return new ClaudeProvider({ g0: { extraDenylist: this.settings.get().denylist } });
  }
  run(input: AgentRunInput) {
    return this.current().run(input);
  }
}

/**
 * A scenario is stateful (turn counters), so every task needs its own FakeProvider: otherwise the
 * second task would continue where the first one stopped. Providers are keyed by the task worktree (`cwd`).
 */
class PerTaskFakeProvider implements AgentProvider {
  readonly id = 'fake' as const;
  private readonly byCwd = new Map<string, FakeProvider>();
  constructor(private readonly make: () => FakeProvider) {}
  run(input: AgentRunInput) {
    let p = this.byCwd.get(input.cwd);
    if (!p) {
      p = this.make();
      this.byCwd.set(input.cwd, p);
    }
    return p.run(input);
  }
}

export function createProviders(opts: { fakeMode: FakeMode | null; fakeDelayMs?: number; settings: SettingsStore; reviewer?: ReviewerKind }): Providers {
  if (opts.fakeMode) {
    const scenario = () => fakeScenario(opts.fakeMode!, { delayMs: opts.fakeDelayMs ?? 300 });
    const make = () => new FakeProvider(scenario());
    return { implementer: new PerTaskFakeProvider(make), reviewer: new PerTaskFakeProvider(make), fakeMode: opts.fakeMode, reviewerKind: null };
  }
  const reviewerKind = opts.reviewer ?? 'codex';
  // Separate instances: the reviewer never shares state with the implementer (its own session, read-only review phase).
  const reviewer = reviewerKind === 'claude' ? new SettingsAwareClaudeProvider(opts.settings) : new CodexProvider();
  return { implementer: new SettingsAwareClaudeProvider(opts.settings), reviewer, fakeMode: null, reviewerKind };
}
