/**
 * Agent provider contract — exactly SPEC §3.
 * Vendor SDK events (Claude Agent SDK, Codex SDK) are normalised to AgentEvent.
 */

export interface AgentRunInput {
  cwd: string;
  prompt: string;
  sessionId?: string;
  signal: AbortSignal;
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
