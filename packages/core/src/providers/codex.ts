/**
 * CodexProvider — the reviewer (SPEC §3), on top of `@openai/codex-sdk` (`Codex` → `Thread.runStreamed`).
 *
 *  - Runs in the worktree with `sandboxMode: 'read-only'` (D-16), `approvalPolicy: 'never'`
 *    (unattended), network and web search off.
 *  - `sessionId` = Codex thread id → `codex.resumeThread(id)`.
 *  - Review-phase prompts (D-26 marker) are sent with `outputSchema` = the SPEC §4 review schema.
 *  - Abort: the AbortSignal is passed to the SDK turn (it is the `spawn` signal of the CLI process).
 *  - Auth: the existing Codex CLI login; `OPENAI_API_KEY` from the environment is passed as the
 *    SDK `apiKey` when set (D-54). Nothing is stored.
 */
import { isAbsolute, relative } from 'node:path';
import { Codex, type CodexOptions, type ThreadEvent, type ThreadItem, type ThreadOptions } from '@openai/codex-sdk';
import { scrubEnv } from './claude.js';
import { errorText, formatAgentError } from './errors.js';
import { parsePhaseMarker } from './phase.js';
import { REVIEW_OUTPUT_SCHEMA } from './reviewSchema.js';
import type { AgentEvent, AgentProvider, AgentRunInput } from './types.js';

export { REVIEW_OUTPUT_SCHEMA } from './reviewSchema.js';

/** Never passed to the Codex CLI (other vendors' keys; the app, not the agent, creates PRs). */
export const CODEX_ENV_DROP: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'TYPESAFE_API_KEY',
  'TYPESAFE_API_URL',
  'GH_TOKEN',
  'GITHUB_TOKEN',
];

/** Values of the SDK's `ModelReasoningEffort` (codex-sdk index.d.ts). Anything else is ignored, not forwarded. */
export const CODEX_EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const satisfies readonly NonNullable<ThreadOptions['modelReasoningEffort']>[];

function isCodexEffort(v: string | undefined): v is (typeof CODEX_EFFORT_LEVELS)[number] {
  return v !== undefined && (CODEX_EFFORT_LEVELS as readonly string[]).includes(v);
}

export interface CodexProviderOptions {
  model?: string;
  /** Default 'read-only' (D-16). */
  sandboxMode?: ThreadOptions['sandboxMode'];
  modelReasoningEffort?: ThreadOptions['modelReasoningEffort'];
  /** Use the structured-output schema for review-phase prompts. Default true. */
  useOutputSchema?: boolean;
  /** Base environment for the Codex CLI (scrubbed, D-65) and where OPENAI_API_KEY is read. Default process.env. */
  env?: NodeJS.ProcessEnv;
  codexPathOverride?: string;
  /** Extra `Codex` constructor options (e.g. `config`). */
  codexOptions?: Omit<CodexOptions, 'apiKey' | 'env'>;
}

function toRelative(cwd: string, p: string): string {
  if (!isAbsolute(p)) return p.replace(/\\/g, '/');
  const r = relative(cwd, p);
  return (r && !r.startsWith('..') && !isAbsolute(r) ? r : p).replace(/\\/g, '/');
}

export class CodexProvider implements AgentProvider {
  readonly id = 'codex' as const;

  constructor(private readonly options: CodexProviderOptions = {}) {}

  /** Thread options for one run (exposed for tests and diagnostics). */
  threadOptions(cwd: string, override: { model?: string; effort?: string } = {}): ThreadOptions {
    const model = override.model ?? this.options.model;
    const effort = isCodexEffort(override.effort) ? override.effort : this.options.modelReasoningEffort;
    return {
      workingDirectory: cwd,
      sandboxMode: this.options.sandboxMode ?? 'read-only',
      approvalPolicy: 'never',
      networkAccessEnabled: false,
      webSearchMode: 'disabled',
      ...(model ? { model } : {}),
      ...(effort ? { modelReasoningEffort: effort } : {}),
    };
  }

  /** The Codex constructor options (exposed for tests and diagnostics). */
  clientOptions(): CodexOptions {
    const env = this.options.env ?? process.env;
    const apiKey = env.OPENAI_API_KEY?.trim();
    const sandbox = this.options.sandboxMode ?? 'read-only';
    return {
      ...this.options.codexOptions,
      // Belt and braces (D-68): the sandbox also as a config override, so it holds on `resume`.
      config: { ...this.options.codexOptions?.config, sandbox_mode: sandbox, approval_policy: 'never' },
      env: scrubEnv(env, CODEX_ENV_DROP),
      ...(this.options.codexPathOverride ? { codexPathOverride: this.options.codexPathOverride } : {}),
      ...(apiKey ? { apiKey } : {}),
    };
  }

  private client(): Codex {
    return new Codex(this.clientOptions());
  }

  async *run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    const { signal } = input;
    if (signal.aborted) {
      yield { type: 'error', message: 'aborted' };
      return;
    }
    const phase = parsePhaseMarker(input.prompt)?.phase;
    const useSchema = phase === 'review' && this.options.useOutputSchema !== false;

    let threadId = input.sessionId;
    let finalText = '';
    let completed = false;
    let failure: string | undefined;
    let lastStreamError: string | undefined;
    const announced = new Set<string>();

    try {
      const codex = this.client();
      const opts = this.threadOptions(input.cwd, input);
      const thread = input.sessionId ? codex.resumeThread(input.sessionId, opts) : codex.startThread(opts);
      const { events } = await thread.runStreamed(input.prompt, { signal, ...(useSchema ? { outputSchema: REVIEW_OUTPUT_SCHEMA } : {}) });
      for await (const ev of events as AsyncIterable<ThreadEvent>) {
        if (signal.aborted) break;
        switch (ev.type) {
          case 'thread.started':
            threadId = ev.thread_id;
            break;
          case 'item.started':
          case 'item.updated':
          case 'item.completed': {
            for (const e of this.mapItem(ev.item, ev.type === 'item.completed', input.cwd, announced)) yield e;
            if (ev.type === 'item.completed' && ev.item.type === 'agent_message') finalText = ev.item.text;
            break;
          }
          case 'turn.completed':
            completed = true;
            // B-109: `cached_input_tokens` is the part of `input_tokens` read from the prompt cache.
            yield {
              type: 'usage',
              inputTokens: ev.usage.input_tokens ?? 0,
              outputTokens: ev.usage.output_tokens ?? 0,
              ...((ev.usage.cached_input_tokens ?? 0) > 0 ? { cacheReadTokens: Math.min(ev.usage.cached_input_tokens, ev.usage.input_tokens ?? 0) } : {}),
            };
            break;
          case 'turn.failed':
            failure = `codex: ${ev.error?.message ?? 'turn failed'}`;
            break;
          case 'error':
            // Not fatal by itself: the CLI reports transient problems here ("Reconnecting... 2/5")
            // and the SDK's own run() ignores them; only turn.failed / a non-zero exit end the turn.
            lastStreamError = ev.message;
            yield { type: 'message', text: `[codex] ${ev.message}` };
            break;
          default:
            break;
        }
        if (failure) break;
      }
    } catch (e) {
      if (!signal.aborted) failure = `codex: ${errorText(e)}${lastStreamError ? ` (last stream error: ${lastStreamError})` : ''}`;
    }

    if (signal.aborted) {
      yield { type: 'error', message: 'aborted' };
      return;
    }
    if (failure !== undefined) {
      yield { type: 'error', message: formatAgentError(failure) };
      return;
    }
    if (!completed) {
      yield { type: 'error', message: formatAgentError(`codex: ${lastStreamError ?? 'turn ended without turn.completed'}`) };
      return;
    }
    yield { type: 'done', sessionId: threadId ?? '', finalText };
  }

  private mapItem(item: ThreadItem, completed: boolean, cwd: string, announced: Set<string>): AgentEvent[] {
    const once = (e: AgentEvent): AgentEvent[] => {
      if (announced.has(item.id)) return [];
      announced.add(item.id);
      return [e];
    };
    switch (item.type) {
      case 'agent_message':
        return completed && item.text.trim() ? [{ type: 'message', text: item.text }] : [];
      case 'command_execution':
        return once({ type: 'tool_call', name: 'command_execution', input: { command: item.command } });
      case 'mcp_tool_call':
        return once({ type: 'tool_call', name: `mcp:${item.server}/${item.tool}`, input: item.arguments });
      case 'web_search':
        return once({ type: 'tool_call', name: 'web_search', input: { query: item.query } });
      case 'file_change':
        return completed && item.status === 'completed' ? item.changes.map((c) => ({ type: 'file_change' as const, path: toRelative(cwd, c.path) })) : [];
      case 'error':
        return completed ? [{ type: 'message', text: `[codex warning] ${item.message}` }] : [];
      default:
        return [];
    }
  }
}
