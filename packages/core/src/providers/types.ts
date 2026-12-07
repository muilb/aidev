/**
 * Agent provider contract — exactly SPEC §3.
 * Vendor SDK events (Claude Agent SDK, Codex SDK) are normalised to AgentEvent.
 */

import type { Finding } from '../types.js';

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
  /**
   * Fast feedback after a file write (B-048): called by providers that can (Claude, `PostToolUse`) with the
   * worktree-relative path of each file written by Write/Edit/MultiEdit/NotebookEdit; the results are summarised
   * into the model's context. Never blocks the tool and is not a round. Set only for implement turns.
   */
  onEdit?: (file: string, signal: AbortSignal) => Promise<EditFeedback[]>;
}

/** Result of one fast-feedback gate after a write (B-048). */
export interface EditFeedback {
  gate: string;
  /** `timeout` = skipped (exceeded its time limit). */
  status: 'pass' | 'fail' | 'env_error' | 'timeout';
  summary: string;
  findings: Finding[];
}

export interface AgentProvider {
  id: 'claude' | 'codex' | 'copilot' | 'fake';
  run(input: AgentRunInput): AsyncIterable<AgentEvent>;
}

export type AgentEvent =
  | { type: 'message'; text: string }
  | { type: 'tool_call'; name: string; input: unknown }
  | { type: 'file_change'; path: string }
  /**
   * Tokens of a turn. A provider may send several per turn (Claude: one per model call, so a turn that is stopped keeps
   * what its finished calls used, B-109); consumers add them up. A turn with 60 tool calls reads its conversation 60 times.
   * `inputTokens` is all input: plain + `cacheReadTokens` + `cacheWriteTokens` (B-109: the two cache parts, when the
   * provider reports them; absent = all of it counts as plain input).
   * `contextTokens` (B-107): input tokens of one model call = the size of the conversation at that point, i.e. about what
   * one more call costs; the last one of a turn is the one that counts. Only from providers that report usage per call.
   */
  | { type: 'usage'; inputTokens: number; outputTokens: number; contextTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }
  | { type: 'done'; sessionId: string; finalText: string }
  | { type: 'error'; message: string };
