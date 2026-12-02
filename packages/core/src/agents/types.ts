/** Providers an agent may name (B-065). Copilot arrives with B-069. */
export const AGENT_PROVIDER_IDS = ['claude', 'codex'] as const;
export type AgentProviderName = (typeof AGENT_PROVIDER_IDS)[number];

/** Effort values the SDKs accept per provider (D-96). */
export const AGENT_EFFORTS: Record<AgentProviderName, readonly string[]> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
};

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
