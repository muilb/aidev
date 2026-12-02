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
}

export interface AgentProvider {
  id: 'claude' | 'codex' | 'fake';
  run(input: AgentRunInput): AsyncIterable<AgentEvent>;
}

export type AgentEvent =
  | { type: 'message'; text: string }
  | { type: 'tool_call'; name: string; input: unknown }
  | { type: 'file_change'; path: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'done'; sessionId: string; finalText: string }
  | { type: 'error'; message: string };
