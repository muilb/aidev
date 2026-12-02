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
import type { AgentDefault, SettingsStore } from './settings.js';

export type AgentRole = 'implementer' | 'reviewer';

/**
 * Fills `model`/`effort` of a run from the role's Settings default when the input has none.
 * Only applies when the default's provider is the one actually running (a Codex model name must
 * not reach Claude, e.g. `defaultReviewer.provider=codex` while AIDEV_REVIEWER=claude).
 */
export function applyAgentDefaults(input: AgentRunInput, def: AgentDefault, providerId: string): AgentRunInput {
  if (def.provider !== providerId) return input;
  const model = input.model ?? def.model;
  const effort = input.effort ?? def.effort;
  if (model === input.model && effort === input.effort) return input;
  return { ...input, ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) };
}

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
  constructor(private readonly settings: SettingsStore, private readonly role: AgentRole = 'implementer') {}
  /** The provider for the next turn, configured from the current settings (exposed so wiring can be tested without the SDK). */
  current(): ClaudeProvider {
    return new ClaudeProvider({ g0: { extraDenylist: this.settings.get().denylist } });
  }
  run(input: AgentRunInput) {
    return this.current().run(applyAgentDefaults(input, this.defaults(), this.id));
  }
  /** The Settings default for this provider's role, read at the start of each turn. */
  defaults(): AgentDefault {
    const s = this.settings.get();
    return this.role === 'reviewer' ? s.defaultReviewer : s.defaultImplementer;
  }
}

/** CodexProvider (reviewer) with the Settings default model/effort applied per turn. */
export class SettingsAwareCodexProvider implements AgentProvider {
  readonly id = 'codex' as const;
  constructor(
    private readonly settings: SettingsStore,
    private readonly role: AgentRole = 'reviewer',
    private readonly inner: AgentProvider = new CodexProvider(),
  ) {}
  defaults(): AgentDefault {
    const s = this.settings.get();
    return this.role === 'reviewer' ? s.defaultReviewer : s.defaultImplementer;
  }
  run(input: AgentRunInput) {
    return this.inner.run(applyAgentDefaults(input, this.defaults(), this.id));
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
  const reviewer = reviewerKind === 'claude' ? new SettingsAwareClaudeProvider(opts.settings, 'reviewer') : new SettingsAwareCodexProvider(opts.settings, 'reviewer');
  return { implementer: new SettingsAwareClaudeProvider(opts.settings), reviewer, fakeMode: null, reviewerKind };
}
