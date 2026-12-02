/** Providers an agent may name (B-065; copilot B-069). */
export const AGENT_PROVIDER_IDS = ['claude', 'codex', 'copilot'] as const;
export type AgentProviderName = (typeof AGENT_PROVIDER_IDS)[number];

/** Effort values the SDKs accept per provider (D-96). */
export const AGENT_EFFORTS: Record<AgentProviderName, readonly string[]> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  // `copilot --help`, --reasoning-effort (@github/copilot 1.0.118); same list as COPILOT_EFFORT_LEVELS.
  copilot: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
};

/** Providers that only run read-only (D-16/D-59 codex sandbox; B-069 copilot): `access: write` is refused. */
export const READ_ONLY_AGENT_PROVIDERS: readonly AgentProviderName[] = ['codex', 'copilot'];

export type AgentAccess = 'read' | 'write';
export type AgentSource = 'default' | 'global' | 'project';

/** One named agent configuration (shared by flows). */
export interface AgentConfig {
  provider: AgentProviderName;
  model?: string;
  effort?: string;
  access: AgentAccess;
  /** Globs (gates/glob.ts) the agent may write; only with `access: 'write'`. */
  allow_write?: string[];
  prompt?: string;
}

export interface ResolvedAgent extends AgentConfig {
  name: string;
  source: AgentSource;
}

/** A field-level problem: `path` is dotted from the file root (e.g. `agents.tester.effort`). */
export interface AgentsIssue {
  file: string;
  path: string;
  message: string;
}
