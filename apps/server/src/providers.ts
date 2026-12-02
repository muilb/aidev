/**
 * Provider wiring (one small file, so it is easy to adjust).
 *
 *  - Real mode: ClaudeProvider (implementer) + CodexProvider (reviewer, read-only sandbox, D-16).
 *    CopilotProvider (B-069) is registered for the reviewer role only (read-only; chosen per task or as
 *    `defaultReviewer.provider` in Settings; AIDEV_REVIEWER stays codex|claude).
 *    The Settings denylist is passed to the Claude provider's G0 guard as `extraDenylist`;
 *    it is read at the start of every agent turn so edits apply to the next turn.
 *  - Reviewer per task (B-006): `task.reviewerProvider ?? settings.defaultReviewer.provider`, where an
 *    unsaved `defaultReviewer` falls back to `AIDEV_REVIEWER` (D-95), else `codex`. Claude reviews in a
 *    separate read-only session with the same Settings denylist. The implementer is always Claude (Q15).
 *  - Fake mode (`AIDEV_FAKE=pass|fix-then-pass|bugfix|bugfix-retry`; the last two script the `bugfix` flow, B-053): FakeProvider scenarios for both roles; gates,
 *    workspace, DB and audit stay real.
 */
import {
  ClaudeProvider,
  CodexProvider,
  CopilotProvider,
  FakeProvider,
  UnsupportedProviderError,
  fakeScenario,
  implementerProviderError,
  type AgentProvider,
  type AgentRunInput,
  type ResolveProvider,
} from '@aidev/core';
import { AGENT_PROVIDERS, type AgentDefault, type AgentProviderId, type SettingsStore } from './settings.js';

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

export const FAKE_MODES = ['pass', 'fix-then-pass', 'bugfix', 'bugfix-retry'] as const;
export type FakeMode = (typeof FAKE_MODES)[number];

export function parseFakeMode(raw: string | undefined): FakeMode | null {
  const v = raw?.trim();
  if (!v) return null;
  if ((FAKE_MODES as readonly string[]).includes(v)) return v as FakeMode;
  throw new Error(`AIDEV_FAKE must be one of: ${FAKE_MODES.join(', ')} (got "${v}")`);
}

/** `AIDEV_FAKE_UNAVAILABLE`: comma-separated model ids the fake provider reports as unavailable (B-009). */
export function parseFakeUnavailable(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((m) => m.trim())
    .filter((m) => m.length > 0);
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
  /** The reviewer used when a task chooses none and Settings has no saved default (AIDEV_REVIEWER); null in fake mode. */
  reviewerKind?: ReviewerKind | null;
  /** Per-task provider choice (B-006); absent in fake mode, where both roles stay the fake scenario. */
  resolve?: ResolveProvider;
  /** Provider for a model access check (B-010): read-only, no tools. Absent → fall back to `resolve`/reviewer. */
  check?: (providerId: string) => AgentProvider;
}

/** Real providers by role and provider id. */
export interface ProviderRegistry {
  implementer: Partial<Record<AgentProviderId, AgentProvider>>;
  reviewer: Partial<Record<AgentProviderId, AgentProvider>>;
}

/** The reviewer a task gets when it chooses none: saved Settings default, else AIDEV_REVIEWER, else codex (B-006). */
export function defaultReviewerProvider(settings: SettingsStore): AgentProviderId {
  return settings.get().defaultReviewer.provider;
}

/**
 * Resolver for OrchestratorDeps.resolveProvider (B-006). Reviewer = task's choice ?? Settings default
 * (see defaultReviewerProvider); implementer = task's choice ?? Claude, and must be Claude (Q15).
 * An id outside the registry → UnsupportedProviderError (the task ends FAILED `agent_error`).
 */
export function createProviderResolver(registry: ProviderRegistry, settings: SettingsStore): ResolveProvider {
  return (role, providerId) => {
    // The default implementer is always Claude (Q15); SettingsStore also ignores a saved non-Claude one.
    const id = providerId ?? (role === 'reviewer' ? settings.get().defaultReviewer.provider : 'claude');
    if (role === 'implementer') {
      const err = implementerProviderError(id);
      if (err) throw new UnsupportedProviderError(role, id, err);
    }
    const provider = (AGENT_PROVIDERS as readonly string[]).includes(id) ? registry[role][id as AgentProviderId] : undefined;
    if (!provider) throw new UnsupportedProviderError(role, id, `unknown ${role} provider "${id}" (expected one of: ${Object.keys(registry[role]).join(', ')})`);
    return provider;
  };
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

/** CopilotProvider (read-only reviewer, B-069) with the Settings default model/effort applied per turn. */
export class SettingsAwareCopilotProvider implements AgentProvider {
  readonly id = 'copilot' as const;
  constructor(
    private readonly settings: SettingsStore,
    private readonly role: AgentRole = 'reviewer',
    private readonly inner: AgentProvider = new CopilotProvider(),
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

export function createProviders(opts: {
  fakeMode: FakeMode | null;
  fakeDelayMs?: number;
  /** Fake mode only: models whose turns fail with `model:` (B-009). */
  fakeUnavailableModels?: string[];
  settings: SettingsStore;
  reviewer?: ReviewerKind;
}): Providers {
  if (opts.fakeMode) {
    const scenario = () => fakeScenario(opts.fakeMode!, { delayMs: opts.fakeDelayMs ?? 300 });
    const make = () => new FakeProvider({ ...scenario(), unavailableModels: opts.fakeUnavailableModels ?? [] });
    // Check turns skip the delay and use their own fake so `unavailableModels` (B-009) apply without touching task state.
    const check = () => new FakeProvider({ ...fakeScenario(opts.fakeMode!, { delayMs: 0 }), unavailableModels: opts.fakeUnavailableModels ?? [] });
    return { implementer: new PerTaskFakeProvider(make), reviewer: new PerTaskFakeProvider(make), fakeMode: opts.fakeMode, reviewerKind: null, check };
  }
  const reviewerKind = opts.reviewer ?? 'codex';
  // Separate instances: the reviewer never shares state with the implementer (its own session, read-only review phase).
  const registry: ProviderRegistry = {
    implementer: { claude: new SettingsAwareClaudeProvider(opts.settings) },
    reviewer: {
      claude: new SettingsAwareClaudeProvider(opts.settings, 'reviewer'),
      codex: new SettingsAwareCodexProvider(opts.settings, 'reviewer'),
      copilot: new SettingsAwareCopilotProvider(opts.settings, 'reviewer'),
    },
  };
  return {
    implementer: registry.implementer.claude!,
    reviewer: registry.reviewer[reviewerKind]!,
    fakeMode: null,
    reviewerKind,
    resolve: createProviderResolver(registry, opts.settings),
    check: (id) => createCheckProvider(id, opts.settings),
  };
}

/**
 * Provider for a model check (B-010, Q6): the same read-only phase as a plan turn. Claude gets no tools
 * (`tools: []`), one turn and no project settings; Codex already runs in a read-only sandbox; Copilot
 * runs with read tools only (B-069).
 * The model is always passed in the run input, so the SettingsAware defaults are not involved.
 */
export function createCheckProvider(providerId: string, settings: SettingsStore): AgentProvider {
  if (providerId === 'claude') return new ClaudeProvider({ tools: [], maxTurns: 1, settingSources: [], g0: { extraDenylist: settings.get().denylist } });
  if (providerId === 'codex') return new CodexProvider();
  if (providerId === 'copilot') return new CopilotProvider();
  throw new UnsupportedProviderError('reviewer', providerId, `unknown provider "${providerId}"`);
}
