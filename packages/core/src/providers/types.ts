/**
 * Agent provider contract — exactly SPEC §3.
 * Vendor SDK events (Claude Agent SDK, Codex SDK) are normalised to AgentEvent.
 */

export interface AgentRunInput {
  cwd: string;
  prompt: string;
  sessionId?: string;
  signal: AbortSignal;
  /** Overrides the provider's configured model for this run (D-96: extends SPEC §3). */
  model?: string;
  /** Reasoning effort for this run; each provider validates it against its SDK (D-96). */
  effort?: string;
  /**
   * Write scope of this run (B-035). Each entry is one glob list (worktree-relative, `/`-separated, `gates/glob.ts`
   * syntax); a write target must match a glob of **every** list (skill `tools.writeAllow` ∩ flow step `allow_write`).
   * Unset = no extra restriction; an empty list = nothing is writable. Only narrows: protected paths stay blocked.
   * Providers without a write guard ignore it (the `scope` gate is the backstop).
   */
  writeScopes?: string[][];
  /** false: no shell tools (Bash / PowerShell) this run (skill `tools.bash`, B-035). Unset = provider default. */
  bash?: boolean;
}

export interface AgentProvider {
  id: 'claude' | 'codex' | 'copilot' | 'fake';
  run(input: AgentRunInput): AsyncIterable<AgentEvent>;
}

export type AgentEvent =
  | { type: 'message'; text: string }
  | { type: 'tool_call'; name: string; input: unknown }
  | { type: 'file_change'; path: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'done'; sessionId: string; finalText: string }
  | { type: 'error'; message: string };
