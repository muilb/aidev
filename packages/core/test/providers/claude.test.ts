import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HookCallback, HookJSONOutput, Options, PostToolUseHookInput, PreToolUseHookInput, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeProvider, EDIT_FEEDBACK_MAX_CHARS, formatEditFeedback, isBlockedToolCall, phaseMarker, REVIEW_OUTPUT_SCHEMA, type AgentEvent, type AgentRunInput, type EditFeedback } from '../../src/index.js';
import * as fx from './claudeFixtures.js';

type Script = (options: Options) => AsyncGenerator<SDKMessage, void>;

const sdk = vi.hoisted(() => ({
  script: undefined as unknown as Script,
  calls: [] as { prompt: unknown; options: Options; close: ReturnType<typeof vi.fn> }[],
  throwOnCall: undefined as Error | undefined,
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (params: { prompt: unknown; options: Options }) => {
    if (sdk.throwOnCall) throw sdk.throwOnCall;
    let closed = false;
    const gen = sdk.script(params.options);
    const close = vi.fn(() => {
      closed = true;
    });
    sdk.calls.push({ prompt: params.prompt, options: params.options, close });
    return {
      next: () => (closed ? Promise.resolve({ done: true, value: undefined }) : gen.next()),
      return: (v: undefined) => gen.return(v),
      throw: (e: unknown) => gen.throw(e),
      [Symbol.asyncIterator]() {
        return this;
      },
      close,
      interrupt: vi.fn(),
    };
  },
}));

let wt: string;
let outside: string;

beforeEach(() => {
  sdk.calls = [];
  sdk.throwOnCall = undefined;
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'aidev-claude-')));
  wt = join(base, 'wt');
  outside = join(base, 'outside');
  mkdirSync(join(wt, 'src'), { recursive: true });
  mkdirSync(outside);
  symlinkSync(outside, join(wt, 'link-out'), 'dir');
});

async function collect(it: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

function run(opts: { prompt?: string; sessionId?: string; signal?: AbortSignal; provider?: ClaudeProvider; model?: string; effort?: string } = {}) {
  const provider = opts.provider ?? new ClaudeProvider();
  return collect(
    provider.run({ cwd: wt, prompt: opts.prompt ?? `${phaseMarker('implement', 1)}\nDo it`, sessionId: opts.sessionId, signal: opts.signal ?? new AbortController().signal, model: opts.model, effort: opts.effort }),
  );
}

/** Call the G0 hook the way the CLI does before running a tool. */
async function callPreToolUse(options: Options, tool_name: string, tool_input: unknown, id: string): Promise<HookJSONOutput> {
  const matchers = options.hooks?.PreToolUse ?? [];
  let out: HookJSONOutput = {};
  for (const m of matchers) {
    for (const h of m.hooks as HookCallback[]) {
      const input: PreToolUseHookInput = {
        hook_event_name: 'PreToolUse',
        session_id: 'sess-1',
        transcript_path: '/tmp/t.jsonl',
        cwd: options.cwd!,
        tool_name,
        tool_input,
        tool_use_id: id,
      };
      const r = await h(input, id, { signal: new AbortController().signal });
      if (Object.keys(r).length) out = r;
    }
  }
  return out;
}

const decision = (o: HookJSONOutput) => (o as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision;

describe('ClaudeProvider event mapping', () => {
  it('maps a full turn to AgentEvents', async () => {
    sdk.script = async function* (o) {
      yield fx.init('sess-1', o.cwd!);
      yield fx.assistant('sess-1', [
        { type: 'thinking', thinking: 'hmm', signature: 's' },
        { type: 'text', text: 'I will add a file.' },
        { type: 'tool_use', id: 't1', name: 'Write', input: { file_path: join(wt, 'src', 'a.ts'), content: 'x' } },
        { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: 'src/b.ts', old_string: 'a', new_string: 'b' } },
        { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'npm test' } },
      ], undefined, { id: 'm1', usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 20 } });
      yield fx.toolResult('sess-1', 't1');
      yield fx.toolResult('sess-1', 't2', true, 'old_string not found');
      yield fx.toolResult('sess-1', 't3');
      yield fx.assistant('sess-1', [{ type: 'text', text: 'Done.' }], undefined, { id: 'm2', usage: { input_tokens: 10, output_tokens: 20 } });
      yield fx.success('sess-1', 'All done', fx.modelUsage(9999, 9999));
    };
    const events = await run();
    expect(events).toEqual([
      { type: 'message', text: 'I will add a file.' },
      { type: 'tool_call', name: 'Write', input: { file_path: join(wt, 'src', 'a.ts'), content: 'x' } },
      { type: 'tool_call', name: 'Edit', input: { file_path: 'src/b.ts', old_string: 'a', new_string: 'b' } },
      { type: 'tool_call', name: 'Bash', input: { command: 'npm test' } },
      // B-109: one usage per model call, after the call's own events; input = plain + cache parts, contextTokens (B-107) = that input
      { type: 'usage', inputTokens: 120, outputTokens: 30, cacheReadTokens: 20, contextTokens: 120 },
      { type: 'file_change', path: 'src/a.ts' },
      { type: 'message', text: 'Done.' },
      { type: 'usage', inputTokens: 10, outputTokens: 20, contextTokens: 10 },
      // the result's usage (10 in, 5 out in this fixture) has nothing beyond that: no settling event
      { type: 'done', sessionId: 'sess-1', finalText: 'All done' },
    ]);
    expect(sdk.calls[0]!.prompt).toContain('Do it');
    expect(sdk.calls[0]!.close).toHaveBeenCalled();
  });

  it('usage is per run on a resumed session (cumulative modelUsage ignored, streamed ids deduplicated)', async () => {
    sdk.script = async function* () {
      // one API message streamed as two SDK messages (same id), then a second message
      yield fx.assistant('sess-r', [{ type: 'thinking', thinking: 't', signature: 's' }], undefined, { id: 'r1', usage: { input_tokens: 40, output_tokens: 5 } });
      yield fx.assistant('sess-r', [{ type: 'text', text: 'resumed' }], undefined, { id: 'r1', usage: { input_tokens: 40, output_tokens: 12 } });
      yield fx.assistant('sess-r', [{ type: 'text', text: 'more' }], undefined, { id: 'r2', usage: { input_tokens: 60, output_tokens: 8, cache_read_input_tokens: 100 } });
      // modelUsage carries the whole session (earlier runs included)
      yield fx.success('sess-r', 'ok', fx.modelUsage(50_000, 9_000, 200_000));
    };
    const events = await run({ sessionId: 'sess-r' });
    expect(events.filter((e) => e.type === 'usage')).toEqual([
      // r1 once, at its first message
      { type: 'usage', inputTokens: 40, outputTokens: 5, contextTokens: 40 },
      { type: 'usage', inputTokens: 160, outputTokens: 8, cacheReadTokens: 100, contextTokens: 160 },
    ]);
  });

  it('B-109: the output tokens are settled against the result (per-message output is a snapshot from when the message began)', async () => {
    sdk.script = async function* () {
      // 3 model calls; each message reports the few output tokens that had streamed when it started
      yield fx.assistant('s', [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } }], undefined, { id: 'm1', usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 1_000 } });
      yield fx.toolResult('s', 't1');
      yield fx.assistant('s', [{ type: 'tool_use', id: 't2', name: 'Write', input: { file_path: join(wt, 'src', 'a.ts'), content: 'x' } }], undefined, { id: 'm2', usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 300 } });
      yield fx.toolResult('s', 't2');
      yield fx.assistant('s', [{ type: 'text', text: 'Done.' }], undefined, { id: 'm3', usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 10_300, cache_creation_input_tokens: 2_000 } });
      // the result: the same input, and what the three calls really wrote
      yield { ...fx.success('s', 'ok', fx.modelUsage(999_999, 999_999)), usage: { input_tokens: 15, output_tokens: 2_600, cache_read_input_tokens: 29_300, cache_creation_input_tokens: 3_300 } } as never;
    };
    const usage = (await run()).filter((e) => e.type === 'usage');
    expect(usage).toEqual([
      { type: 'usage', inputTokens: 10_005, outputTokens: 1, cacheReadTokens: 9_000, cacheWriteTokens: 1_000, contextTokens: 10_005 },
      { type: 'usage', inputTokens: 10_305, outputTokens: 2, cacheReadTokens: 10_000, cacheWriteTokens: 300, contextTokens: 10_305 },
      { type: 'usage', inputTokens: 12_305, outputTokens: 1, cacheReadTokens: 10_300, cacheWriteTokens: 2_000, contextTokens: 12_305 },
      // 2600 − (1 + 2 + 1); no input (already counted), no contextTokens (not a model call)
      { type: 'usage', inputTokens: 0, outputTokens: 2_596 },
    ]);
    const sum = (k: 'inputTokens' | 'outputTokens') => usage.reduce((a, e) => a + (e.type === 'usage' ? e[k] : 0), 0);
    expect([sum('inputTokens'), sum('outputTokens')]).toEqual([15 + 29_300 + 3_300, 2_600]);
  });

  it('B-109: a result with less than the messages reported takes nothing back (messages of subagents are not in it)', async () => {
    sdk.script = async function* () {
      yield fx.assistant('s', [{ type: 'text', text: 'a' }], undefined, { id: 'm1', usage: { input_tokens: 500, output_tokens: 40 } });
      yield { ...fx.success('s', 'ok'), usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } as never;
    };
    expect((await run()).filter((e) => e.type === 'usage')).toEqual([{ type: 'usage', inputTokens: 500, outputTokens: 40, contextTokens: 500 }]);
  });

  it('B-109: a turn that is stopped keeps the usage of the model calls it finished', async () => {
    const ctl = new AbortController();
    sdk.script = async function* (o) {
      yield fx.assistant('s', [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } }], undefined, { id: 'm1', usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 50_000 } });
      await new Promise<void>((r) => o.abortController!.signal.addEventListener('abort', () => r()));
      yield fx.success('s', 'never seen');
    };
    const seen: unknown[] = [];
    for await (const e of new ClaudeProvider().run({ cwd: wt, prompt: 'x', signal: ctl.signal })) {
      seen.push(e);
      if (e.type === 'usage') ctl.abort(new Error('stop'));
    }
    expect(seen).toEqual([
      { type: 'tool_call', name: 'Read', input: { file_path: 'a.ts' } },
      { type: 'usage', inputTokens: 50_005, outputTokens: 1, cacheReadTokens: 50_000, contextTokens: 50_005 },
      { type: 'error', message: 'aborted' },
    ]);
  });

  it('falls back to result.usage when no assistant usage was seen', async () => {
    sdk.script = async function* () {
      yield fx.success('s', 'ok');
    };
    expect(await run()).toEqual([
      { type: 'usage', inputTokens: 10, outputTokens: 5 },
      { type: 'done', sessionId: 's', finalText: 'ok' },
    ]);
  });
});

describe('ClaudeProvider options', () => {
  it('runs unattended in the worktree with G0 wired as a PreToolUse hook', async () => {
    sdk.script = async function* () {
      yield fx.success('s', 'ok');
    };
    await run();
    const o = sdk.calls[0]!.options;
    expect(o.cwd).toBe(wt);
    expect(o.resume).toBeUndefined();
    expect(o.permissionMode).toBe('dontAsk');
    expect(o.permissionPrompts).toBe('none');
    expect(o.allowDangerouslySkipPermissions).toBeUndefined();
    expect(o.allowedTools).toEqual(expect.arrayContaining(['Read', 'Write', 'Edit', 'Bash']));
    expect(o.tools).toEqual(o.allowedTools);
    expect(o.abortController).toBeInstanceOf(AbortController);
    expect(o.disallowedTools).toBeUndefined();
    expect(o.hooks?.PreToolUse).toHaveLength(1);
    expect(o.hooks!.PreToolUse![0]!.onFailure).toBe('block');
    expect(o.env?.CLAUDE_AGENT_SDK_CLIENT_APP).toBe('aidev');
    expect(o.strictMcpConfig).toBe(true);
    expect(o.mcpServers).toEqual({});
    expect(o.settingSources).toEqual(['user', 'project']);
  });

  it("scrubs other vendors' secrets and GitHub tokens from the subprocess env", async () => {
    sdk.script = async function* () {
      yield fx.success('s', 'ok');
    };
    const keys = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'TYPESAFE_API_KEY', 'TYPESAFE_API_URL', 'GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY'];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) process.env[k] = `value-${k}`;
    try {
      await run();
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
    const env = sdk.calls[0]!.options.env!;
    for (const k of keys.slice(0, 6)) expect(env, k).not.toHaveProperty(k);
    expect(env.ANTHROPIC_API_KEY).toBe('value-ANTHROPIC_API_KEY');
    expect(env.PATH).toBe(process.env.PATH);
  });

  it('resumes the given session', async () => {
    sdk.script = async function* () {
      yield fx.success('sess-9', 'ok');
    };
    const events = await run({ sessionId: 'sess-9' });
    expect(sdk.calls[0]!.options.resume).toBe('sess-9');
    expect(events.at(-1)).toEqual({ type: 'done', sessionId: 'sess-9', finalText: 'ok' });
  });

  it('removes write tools in the plan phase', async () => {
    sdk.script = async function* () {
      yield fx.success('s', '1. plan');
    };
    await run({ prompt: `${phaseMarker('plan', 0)}\nPlan it` });
    expect(sdk.calls[0]!.options.disallowedTools).toEqual(expect.arrayContaining(['Write', 'Edit', 'NotebookEdit']));
  });

  it('plan phase: read-only tools only, no Bash/PowerShell (D-89)', async () => {
    sdk.script = async function* () {
      yield fx.success('s', '1. plan');
    };
    await run({ prompt: `${phaseMarker('plan', 0)}\nPlan it` });
    const o = sdk.calls[0]!.options;
    expect(o.tools).toEqual(['Read', 'Glob', 'Grep', 'TodoWrite']);
    expect(o.allowedTools).toEqual(['Read', 'Glob', 'Grep', 'TodoWrite']);
    expect(o.disallowedTools).toEqual(expect.arrayContaining(['Bash', 'PowerShell']));
    sdk.script = async function* () {
      yield fx.success('s', 'done');
    };
    await run({ prompt: `${phaseMarker('implement', 1)}\nDo it` });
    expect(sdk.calls[1]!.options.tools).toContain('Bash');
    expect(sdk.calls[1]!.options.disallowedTools).toBeUndefined();
  });

  it('coordinate phase (B-064): the plan tool set, no shell, no write tools, no edit hook', async () => {
    sdk.script = async function* () {
      yield fx.success('s', '{"proposals":[]}');
    };
    await collect(new ClaudeProvider().run({ cwd: wt, prompt: `${phaseMarker('coordinate', 2)}\nCoordinate`, signal: new AbortController().signal, onEdit: async () => [] }));
    const o = sdk.calls[0]!.options;
    expect(o.tools).toEqual(['Read', 'Glob', 'Grep', 'TodoWrite']);
    expect(o.allowedTools).toEqual(o.tools);
    expect(o.disallowedTools).toEqual(expect.arrayContaining(['Write', 'Edit', 'NotebookEdit', 'Bash', 'PowerShell']));
    expect(o.hooks?.PostToolUse).toBeUndefined();
    expect(o.outputFormat).toBeUndefined();
  });

  it('bash: false removes the shell tools from the implement turn (B-035)', async () => {
    sdk.script = async function* (o) {
      const r = await callPreToolUse(o, 'Bash', { command: 'ls' }, 'b1');
      yield fx.assistant('s', [{ type: 'text', text: String(decision(r)) }]);
      yield fx.success('s', 'done');
    };
    const events = await collect(
      new ClaudeProvider({ tools: ['Read', 'Write', 'Edit', 'Bash', 'PowerShell'] }).run({ cwd: wt, prompt: `${phaseMarker('implement', 1)}\nDo it`, signal: new AbortController().signal, bash: false }),
    );
    const o = sdk.calls[0]!.options;
    expect(o.tools).toEqual(['Read', 'Write', 'Edit']);
    expect(o.allowedTools).toEqual(o.tools);
    expect(o.disallowedTools).toEqual(['Bash', 'PowerShell', 'Monitor']);
    // G0 denies them too (defense in depth)
    expect(events).toContainEqual({ type: 'message', text: 'deny' });
    expect(events.filter(isBlockedToolCall)[0]).toMatchObject({ input: { rule: 'denylist', ruleId: 'shell-disabled' } });
  });

  it('writeScopes reach G0: writes outside are denied with rule write_scope (B-035)', async () => {
    const decisions: Record<string, string | undefined> = {};
    sdk.script = async function* (o) {
      const calls: [string, string, unknown][] = [
        ['w1', 'Write', { file_path: 'src/a.ts', content: 'x' }],
        ['w2', 'Write', { file_path: 'docs/a.md', content: 'x' }],
        ['w3', 'Write', { file_path: '.aidev/x', content: 'x' }],
        ['w4', 'Bash', { command: 'echo x > src/a.ts' }],
      ];
      yield fx.assistant('s', calls.map(([id, name, input]) => ({ type: 'tool_use' as const, id, name, input: input as Record<string, unknown> })));
      for (const [id, name, input] of calls) {
        const r = await callPreToolUse(o, name, input, id);
        decisions[id] = decision(r);
        yield fx.toolResult('s', id, decision(r) === 'deny', 'x');
      }
      yield fx.success('s', 'done');
    };
    const events = await collect(
      new ClaudeProvider().run({ cwd: wt, prompt: `${phaseMarker('implement', 1)}\nDo it`, signal: new AbortController().signal, writeScopes: [['docs/**', '.aidev/**']] }),
    );
    expect(decisions).toEqual({ w1: 'deny', w2: undefined, w3: 'deny', w4: 'deny' });
    expect(events.filter(isBlockedToolCall).map((e) => (e.input as { rule: string }).rule)).toEqual(['write_scope', 'protected_path', 'write_scope']);
    expect(events.filter((e) => e.type === 'file_change')).toEqual([{ type: 'file_change', path: 'docs/a.md' }]);
    expect(sdk.calls[0]!.options.disallowedTools).toBeUndefined();
  });

  it('review phase: read-only tools, structured output, fresh session, G0 attached', async () => {
    sdk.script = async function* () {
      yield fx.success('rev-1', 'ignored');
    };
    await run({ prompt: `${phaseMarker('review', 1)}\nReview the diff` });
    const o = sdk.calls[0]!.options;
    expect(o.tools).toEqual(['Read', 'Glob', 'Grep', 'TodoWrite']);
    expect(o.allowedTools).toEqual(o.tools);
    expect(o.disallowedTools).toEqual(expect.arrayContaining(['Write', 'Edit', 'NotebookEdit', 'Bash', 'PowerShell']));
    expect(o.outputFormat).toEqual({ type: 'json_schema', schema: REVIEW_OUTPUT_SCHEMA });
    expect(o.resume).toBeUndefined();
    expect(o.hooks?.PreToolUse?.[0]?.onFailure).toBe('block');
    expect(o.permissionMode).toBe('dontAsk');
  });

  it('review phase: structured_output becomes finalText; the parse retry resumes the reviewer session', async () => {
    const review = { verdict: 'fail', findings: [{ id: 'F1', file: 'a.ts', line: 2, severity: 'major', message: 'bug' }] };
    sdk.script = async function* () {
      yield { ...fx.success('rev-1', 'Here is my review.'), structured_output: review };
    };
    const events = await run({ prompt: `${phaseMarker('review', 1)}\nx`, sessionId: 'rev-1' });
    expect(sdk.calls[0]!.options.resume).toBe('rev-1');
    expect(events.at(-1)).toEqual({ type: 'done', sessionId: 'rev-1', finalText: JSON.stringify(review) });
  });

  it('no structured output outside review prompts or when disabled', async () => {
    sdk.script = async function* () {
      yield fx.success('s', 'ok');
    };
    await run();
    await run({ prompt: `${phaseMarker('review', 1)}\nx`, provider: new ClaudeProvider({ useOutputSchema: false }) });
    expect(sdk.calls[0]!.options.outputFormat).toBeUndefined();
    expect(sdk.calls[1]!.options.outputFormat).toBeUndefined();
    expect(sdk.calls[1]!.options.tools).toEqual(['Read', 'Glob', 'Grep', 'TodoWrite']);
  });

  it('passes model / maxTurns / extra G0 rules through', async () => {
    sdk.script = async function* (o) {
      const r = await callPreToolUse(o, 'Bash', { command: 'npm publish' }, 'x');
      yield fx.assistant('s', [{ type: 'text', text: String(decision(r)) }]);
      yield fx.success('s', 'ok');
    };
    const events = await run({ provider: new ClaudeProvider({ model: 'claude-x', maxTurns: 7, g0: { extraDenylist: ['npm publish'] } }) });
    expect(sdk.calls[0]!.options.model).toBe('claude-x');
    expect(sdk.calls[0]!.options.maxTurns).toBe(7);
    expect(events).toContainEqual({ type: 'message', text: 'deny' });
  });

  it('input.model / input.effort override the constructor model (B-001)', async () => {
    sdk.script = async function* () {
      yield fx.success('s', 'ok');
    };
    await run({ provider: new ClaudeProvider({ model: 'y' }), model: 'x', effort: 'high' });
    expect(sdk.calls[0]!.options.model).toBe('x');
    expect(sdk.calls[0]!.options.effort).toBe('high');
    // no input → constructor model, no effort; unknown effort is not forwarded
    await run({ provider: new ClaudeProvider({ model: 'y' }) });
    expect(sdk.calls[1]!.options.model).toBe('y');
    expect(sdk.calls[1]!.options.effort).toBeUndefined();
    await run({ provider: new ClaudeProvider(), effort: 'turbo' });
    expect(sdk.calls[2]!.options.model).toBeUndefined();
    expect(sdk.calls[2]!.options.effort).toBeUndefined();
  });
});

describe('ClaudeProvider + G0 hook', () => {
  it('never emits file_change for a blocked call, even if its tool_result is not an error', async () => {
    sdk.script = async function* (o) {
      yield fx.assistant('s', [{ type: 'tool_use', id: 'x1', name: 'Write', input: { file_path: '.aidev/gates.yaml', content: '' } }]);
      const r = await callPreToolUse(o, 'Write', { file_path: '.aidev/gates.yaml', content: '' }, 'x1');
      expect(decision(r)).toBe('deny');
      yield fx.toolResult('s', 'x1', false, 'ok');
      yield fx.success('s', 'done');
    };
    const events = await run();
    expect(events.filter((e) => e.type === 'file_change')).toEqual([]);
    expect(events.filter(isBlockedToolCall)).toHaveLength(1);
  });

  it('denies MCP tools through the hook', async () => {
    sdk.script = async function* (o) {
      const r = await callPreToolUse(o, 'mcp__github__create_pull_request', { title: 'x' }, 'm1');
      yield fx.assistant('s', [{ type: 'text', text: String(decision(r)) }]);
      yield fx.success('s', 'ok');
    };
    expect(await run()).toContainEqual({ type: 'message', text: 'deny' });
  });

  it('denies and reports blocked calls; no file_change for them', async () => {
    const decisions: Record<string, string | undefined> = {};
    sdk.script = async function* (o) {
      const calls: [string, string, unknown][] = [
        ['b1', 'Bash', { command: 'git push --force origin main' }],
        ['b2', 'Write', { file_path: join(outside, 'evil.txt'), content: 'x' }],
        ['b3', 'Edit', { file_path: '.aidev/gates.yaml', old_string: 'a', new_string: 'b' }],
        ['b4', 'Write', { file_path: join(wt, 'link-out', 'x.txt'), content: 'x' }],
        ['b5', 'Write', { file_path: '.env', content: 'TOKEN=1' }],
        ['b6', 'Write', { file_path: '.github/workflows/ci.yml', content: '' }],
        ['ok', 'Write', { file_path: 'src/ok.ts', content: 'x' }],
      ];
      yield fx.assistant(
        's',
        calls.map(([id, name, input]) => ({ type: 'tool_use' as const, id, name, input: input as Record<string, unknown> })),
      );
      for (const [id, name, input] of calls) {
        const r = await callPreToolUse(o, name, input, id);
        decisions[id] = decision(r);
        yield fx.toolResult('s', id, decision(r) === 'deny', decision(r) === 'deny' ? 'blocked' : 'ok');
      }
      yield fx.success('s', 'done');
    };
    const events = await run();
    expect(decisions).toEqual({ b1: 'deny', b2: 'deny', b3: 'deny', b4: 'deny', b5: 'deny', b6: 'deny', ok: undefined });

    const blocked = events.filter(isBlockedToolCall);
    expect(blocked.map((e) => (e as { input: { rule: string } }).input.rule)).toEqual([
      'denylist',
      'outside_worktree',
      'protected_path',
      'outside_worktree',
      'protected_path',
      'protected_path',
    ]);
    expect(blocked[0]).toMatchObject({
      type: 'tool_call',
      name: 'Bash',
      input: { blocked: true, gate: 'G0', reason: expect.stringMatching(/git push/), input: { command: 'git push --force origin main' } },
    });
    expect(events.filter((e) => e.type === 'file_change')).toEqual([{ type: 'file_change', path: 'src/ok.ts' }]);
    expect(events.at(-1)).toEqual({ type: 'done', sessionId: 's', finalText: 'done' });
  });
});

describe('ClaudeProvider abort', () => {
  it('aborts the SDK query and yields nothing after the abort', async () => {
    const ctl = new AbortController();
    sdk.script = async function* (o) {
      yield fx.assistant('s', [{ type: 'text', text: 'working' }]);
      await new Promise<void>((r) => o.abortController!.signal.addEventListener('abort', () => r()));
      // the real CLI would keep streaming here if it were not stopped
      yield fx.assistant('s', [{ type: 'tool_use', id: 'late', name: 'Write', input: { file_path: 'src/late.ts', content: '' } }]);
      yield fx.success('s', 'should not be seen');
    };
    const it = new ClaudeProvider().run({ cwd: wt, prompt: 'x', signal: ctl.signal })[Symbol.asyncIterator]();
    expect((await it.next()).value).toEqual({ type: 'message', text: 'working' });
    // B-109: the usage of that model call is reported right away, so a stop does not lose it
    expect((await it.next()).value).toEqual({ type: 'usage', inputTokens: 1, outputTokens: 1, contextTokens: 1 });
    const pending = it.next();
    ctl.abort(new Error('stop'));
    expect((await pending).value).toEqual({ type: 'error', message: 'aborted' });
    expect((await it.next()).done).toBe(true);
    const call = sdk.calls[0]!;
    expect(call.options.abortController!.signal.aborted).toBe(true);
    expect(call.close).toHaveBeenCalled();
  });

  it('does not start a query when already aborted', async () => {
    const ctl = new AbortController();
    ctl.abort();
    expect(await run({ signal: ctl.signal })).toEqual([{ type: 'error', message: 'aborted' }]);
    expect(sdk.calls).toHaveLength(0);
  });

  it('closes the query when the consumer stops iterating', async () => {
    sdk.script = async function* () {
      yield fx.assistant('s', [{ type: 'text', text: 'a' }]);
      yield fx.assistant('s', [{ type: 'text', text: 'b' }]);
      yield fx.success('s', 'ok');
    };
    for await (const e of new ClaudeProvider().run({ cwd: wt, prompt: 'x', signal: new AbortController().signal })) {
      expect(e).toEqual({ type: 'message', text: 'a' });
      break;
    }
    expect(sdk.calls[0]!.close).toHaveBeenCalled();
  });
});

describe('ClaudeProvider errors', () => {
  it('maps error results', async () => {
    sdk.script = async function* () {
      yield fx.failure('s', 'error_max_turns', ['reached max turns (7)']);
    };
    const events = await run();
    expect(events).toEqual([
      { type: 'usage', inputTokens: 10, outputTokens: 5 },
      { type: 'error', message: 'claude: error_max_turns: reached max turns (7)' },
    ]);
  });

  it('flags quota errors from the assistant error field', async () => {
    sdk.script = async function* () {
      yield fx.assistant('s', [{ type: 'text', text: "You've hit your limit · resets 5pm" }], 'rate_limit');
      yield fx.successIsError('s', "You've hit your limit · resets 5pm");
    };
    const events = await run();
    const err = events.at(-1) as { type: 'error'; message: string };
    expect(err.type).toBe('error');
    expect(err.message).toMatch(/^quota: /);
  });

  it('flags quota errors from a rejected rate_limit_event', async () => {
    sdk.script = async function* () {
      yield fx.rateLimit('s', 'rejected');
      yield fx.failure('s', 'error_during_execution', ['request failed']);
    };
    expect((await run()).at(-1)).toEqual({ type: 'error', message: 'quota: claude: error_during_execution: request failed' });
  });

  it('flags quota / auth errors from thrown SDK errors', async () => {
    sdk.script = async function* () {
      yield fx.init('s', wt);
      throw new Error('Claude Code process exited with code 1: API Error: 429 rate_limit_error');
    };
    expect((await run()).at(-1)).toMatchObject({ type: 'error', message: expect.stringMatching(/^quota: claude: /) });

    sdk.script = async function* () {
      throw new Error('Invalid API key · Please run /login');
    };
    expect(await run()).toEqual([{ type: 'error', message: 'auth: claude: Invalid API key · Please run /login' }]);
  });

  it('includes captured stderr in errors', async () => {
    sdk.script = async function* (o) {
      o.stderr?.('Error: Not logged in\n');
      throw new Error('Claude Code process exited with code 1');
    };
    const [e] = await run();
    expect(e).toMatchObject({ type: 'error', message: expect.stringMatching(/^auth: .*exited with code 1\nError: Not logged in/s) });
  });

  it('redacts secrets from stderr tails', async () => {
    sdk.script = async function* (o) {
      o.stderr?.('debug: Authorization: Bearer abcdefghijklmnop1234 key=sk-ant-api03-abcdefghijklmnopqrstuv\n');
      throw new Error('Claude Code process exited with code 1');
    };
    const [e] = await run();
    const msg = (e as { message: string }).message;
    expect(msg).toContain('[REDACTED]');
    expect(msg).not.toContain('abcdefghijklmnop1234');
    expect(msg).not.toContain('sk-ant-api03');
  });

  it('a lifted rate limit does not label a later unrelated error as quota', async () => {
    sdk.script = async function* () {
      yield fx.rateLimit('s', 'rejected');
      yield fx.rateLimit('s', 'allowed');
      yield fx.failure('s', 'error_during_execution', ['tool crashed']);
    };
    expect((await run()).at(-1)).toEqual({ type: 'error', message: 'claude: error_during_execution: tool crashed' });
  });

  it('reports a synchronous query() failure as an error event', async () => {
    sdk.throwOnCall = new Error('spawn ENOENT');
    expect(await run()).toEqual([{ type: 'error', message: 'claude: spawn ENOENT' }]);
  });

  it('reports a stream that ends without a result', async () => {
    sdk.script = async function* () {
      yield fx.assistant('s', [{ type: 'text', text: 'hi' }]);
    };
    expect((await run()).at(-1)).toEqual({ type: 'error', message: 'claude: session ended without a result' });
  });
});

describe('ClaudeProvider fast feedback (B-048)', () => {
  /** Call the PostToolUse hooks the way the CLI does after a tool succeeded; returns the last non-empty output. */
  async function callPostToolUse(options: Options, tool_name: string, tool_input: unknown, id: string): Promise<HookJSONOutput> {
    let out: HookJSONOutput = {};
    for (const m of options.hooks?.PostToolUse ?? []) {
      if (m.matcher !== undefined && !new RegExp(`^(?:${m.matcher})$`).test(tool_name)) continue;
      for (const h of m.hooks as HookCallback[]) {
        const input: PostToolUseHookInput = {
          hook_event_name: 'PostToolUse',
          session_id: 'sess-1',
          transcript_path: '/tmp/t.jsonl',
          cwd: options.cwd!,
          tool_name,
          tool_input,
          tool_response: { ok: true },
          tool_use_id: id,
        };
        const r = await h(input, id, { signal: new AbortController().signal });
        if (Object.keys(r).length) out = r;
      }
    }
    return out;
  }
  const hookContext = (o: HookJSONOutput) => (o as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } }).hookSpecificOutput;

  function runWith(onEdit: AgentRunInput['onEdit'], prompt = `${phaseMarker('implement', 1)}\nDo it`) {
    return collect(new ClaudeProvider().run({ cwd: wt, prompt, signal: new AbortController().signal, onEdit }));
  }

  it('after Edit a.ts the hook calls onEdit and gives the finding to the model as additionalContext', async () => {
    const calls: string[] = [];
    const onEdit = async (file: string): Promise<EditFeedback[]> => {
      calls.push(file);
      return [
        {
          gate: 'tsc',
          status: 'fail',
          summary: '1 type error',
          findings: [{ file: 'a.ts', line: 3, severity: 'major', message: "Type 'string' is not assignable to type 'number'. key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }],
        },
        { gate: 'fmt', status: 'pass', summary: 'ok', findings: [] },
      ];
    };
    let hookOut: HookJSONOutput = {};
    let readOut: HookJSONOutput = { continue: true };
    sdk.script = async function* (o) {
      yield fx.init('s', o.cwd!);
      yield fx.assistant('s', [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: join(wt, 'a.ts'), old_string: 'a', new_string: 'b' } }]);
      hookOut = await callPostToolUse(o, 'Edit', { file_path: join(wt, 'a.ts'), old_string: 'a', new_string: 'b' }, 't1');
      readOut = await callPostToolUse(o, 'Read', { file_path: join(wt, 'a.ts') }, 't2');
      yield fx.toolResult('s', 't1');
      yield fx.success('s', 'ok');
    };
    const events = await runWith(onEdit);
    expect(events.at(-1)).toEqual({ type: 'done', sessionId: 's', finalText: 'ok' });
    expect(calls).toEqual(['a.ts']);
    const o = sdk.calls[0]!.options;
    expect(o.hooks?.PostToolUse).toHaveLength(1);
    expect(o.hooks!.PostToolUse![0]!.onFailure).toBe('continue');
    const out = hookContext(hookOut);
    expect(out?.hookEventName).toBe('PostToolUse');
    expect(out?.additionalContext).toContain('a.ts:3');
    expect(out?.additionalContext).toContain("Type 'string' is not assignable");
    expect(out?.additionalContext).toContain('gate tsc: fail');
    expect(out?.additionalContext).not.toContain('gate fmt');
    expect(out?.additionalContext).not.toContain('AAAAAAAAAAAAAAAAAAAA');
    expect(readOut).toEqual({});
  });

  it('a failing onEdit does not fail the turn and adds nothing; an all-pass result adds nothing', async () => {
    let failOut: HookJSONOutput = { continue: true };
    let passOut: HookJSONOutput = { continue: true };
    sdk.script = async function* (o) {
      yield fx.init('s', o.cwd!);
      failOut = await callPostToolUse(o, 'Write', { file_path: 'src/x.ts', content: 'x' }, 't1');
      passOut = await callPostToolUse(o, 'MultiEdit', { file_path: 'src/y.ts', edits: [] }, 't2');
      yield fx.success('s', 'ok');
    };
    let n = 0;
    const events = await runWith(async () => {
      if (n++ === 0) throw new Error('boom');
      return [{ gate: 'lint', status: 'pass', summary: 'ok', findings: [] }];
    });
    expect(events.at(-1)).toEqual({ type: 'done', sessionId: 's', finalText: 'ok' });
    expect(failOut).toEqual({});
    expect(passOut).toEqual({});
    expect(n).toBe(2);
  });

  it('no PostToolUse hook without onEdit or in a read-only phase', async () => {
    sdk.script = async function* () {
      yield fx.success('s', 'ok');
    };
    await run();
    await runWith(async () => [], `${phaseMarker('plan', 0)}\nPlan`);
    expect(sdk.calls[0]!.options.hooks?.PostToolUse).toBeUndefined();
    expect(sdk.calls[1]!.options.hooks?.PostToolUse).toBeUndefined();
  });

  it('formatEditFeedback: only failing gates, capped at ~2 KB', () => {
    expect(formatEditFeedback('a.ts', [{ gate: 'g', status: 'timeout', summary: 'skipped', findings: [] }])).toBeUndefined();
    const many = Array.from({ length: 50 }, (_, i) => ({ file: 'a.ts', line: i + 1, severity: 'minor' as const, message: 'x'.repeat(500) }));
    const text = formatEditFeedback('a.ts', [
      { gate: 'a', status: 'fail', summary: 's', findings: many },
      { gate: 'b', status: 'env_error', summary: 'y'.repeat(5000), findings: many },
    ])!;
    expect(text.length).toBeLessThanOrEqual(EDIT_FEEDBACK_MAX_CHARS);
    expect(text).toContain('gate a: fail (50 findings)');
  });
});
