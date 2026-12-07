/**
 * SDK message fixtures shaped per @anthropic-ai/claude-agent-sdk's sdk.d.ts
 * (SDKSystemMessage / SDKAssistantMessage / SDKUserMessage / SDKResultMessage / SDKRateLimitEvent).
 * Only the Anthropic Messages API payloads (`message`, `usage`) are cast.
 */
import type { UUID } from 'node:crypto';
import type {
  SDKAssistantMessage,
  SDKMessage,
  SDKRateLimitEvent,
  SDKResultError,
  SDKResultSuccess,
  SDKSystemMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';

let n = 0;
const uuid = (): UUID => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}` as UUID;

export function init(sessionId: string, cwd: string): SDKMessage {
  const m = {
    type: 'system',
    subtype: 'init',
    apiKeySource: 'oauth',
    claude_code_version: '2.1.333',
    cwd,
    tools: ['Read', 'Write', 'Edit', 'Bash'],
    mcp_servers: [],
    model: 'claude-test',
    permissionMode: 'dontAsk',
    slash_commands: [],
    output_style: 'default',
    skills: [],
    plugins: [],
    uuid: uuid(),
    session_id: sessionId,
  };
  return m as unknown as SDKSystemMessage;
}

type Block =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'thinking'; thinking: string; signature: string };

export function assistant(
  sessionId: string,
  content: Block[],
  error?: SDKAssistantMessage['error'],
  opts: { id?: string; usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } } = {},
): SDKAssistantMessage {
  return {
    type: 'assistant',
    message: {
      id: opts.id ?? `msg_${n}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-test',
      content,
      stop_reason: null,
      stop_sequence: null,
      usage: opts.usage ?? { input_tokens: 1, output_tokens: 1 },
    } as unknown as SDKAssistantMessage['message'],
    parent_tool_use_id: null,
    ...(error ? { error } : {}),
    uuid: uuid(),
    session_id: sessionId,
  };
}

export function toolResult(sessionId: string, toolUseId: string, isError = false, text = 'ok'): SDKUserMessage {
  return {
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: text, is_error: isError }] },
    parent_tool_use_id: null,
    uuid: uuid(),
    session_id: sessionId,
  } as SDKUserMessage;
}

const baseResult = {
  duration_ms: 10,
  duration_api_ms: 8,
  num_turns: 2,
  stop_reason: 'end_turn',
  total_cost_usd: 0.01,
  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } as unknown as SDKResultSuccess['usage'],
  permission_denials: [],
};

export function success(sessionId: string, result: string, modelUsage: SDKResultSuccess['modelUsage'] = {}): SDKResultSuccess {
  return { type: 'result', subtype: 'success', ...baseResult, is_error: false, result, modelUsage, uuid: uuid(), session_id: sessionId };
}

export function successIsError(sessionId: string, result: string): SDKResultSuccess {
  return { ...success(sessionId, result), is_error: true };
}

export function failure(sessionId: string, subtype: SDKResultError['subtype'], errors: string[]): SDKResultError {
  return { type: 'result', subtype, ...baseResult, is_error: true, modelUsage: {}, errors, uuid: uuid(), session_id: sessionId };
}

export function rateLimit(sessionId: string, status: 'allowed' | 'allowed_warning' | 'rejected'): SDKRateLimitEvent {
  return { type: 'rate_limit_event', rate_limit_info: { status, rateLimitType: 'five_hour' }, uuid: uuid(), session_id: sessionId };
}

export function modelUsage(inputTokens: number, outputTokens: number, cacheRead = 0): SDKResultSuccess['modelUsage'] {
  return {
    'claude-test': {
      inputTokens,
      outputTokens,
      cacheReadInputTokens: cacheRead,
      cacheCreationInputTokens: 0,
      webSearchRequests: 0,
      costUSD: 0,
      contextWindow: 200000,
      maxOutputTokens: 32000,
    },
  };
}
