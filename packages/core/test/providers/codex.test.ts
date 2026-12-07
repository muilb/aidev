import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodexOptions, ThreadEvent, ThreadOptions, TurnOptions } from '@openai/codex-sdk';
import {
  AuditLog,
  CodexProvider,
  FakeDecider,
  FakeGateRunner,
  FakeProvider,
  FakeWorkspace,
  InMemorySkillRegistry,
  Orchestrator,
  ProjectStore,
  REVIEW_OUTPUT_SCHEMA,
  TaskStore,
  openDatabase,
  phaseMarker,
  reviewJson,
  reviewPrompt,
  type AgentEvent,
} from '../../src/index.js';

type Script = (input: string, turn: TurnOptions) => AsyncGenerator<ThreadEvent>;

const cx = vi.hoisted(() => ({
  script: undefined as unknown as Script,
  ctor: [] as (CodexOptions | undefined)[],
  threads: [] as { mode: 'start' | 'resume'; id?: string; options?: ThreadOptions; runs: { input: string; turn: TurnOptions }[] }[],
}));

vi.mock('@openai/codex-sdk', () => {
  class Codex {
    constructor(options?: CodexOptions) {
      cx.ctor.push(options);
    }
    private thread(mode: 'start' | 'resume', id: string | undefined, options?: ThreadOptions) {
      const t = { mode, id, options, runs: [] as { input: string; turn: TurnOptions }[] };
      cx.threads.push(t);
      return {
        get id() {
          return id ?? null;
        },
        runStreamed: async (input: string, turn: TurnOptions = {}) => {
          t.runs.push({ input, turn });
          return { events: cx.script(input, turn) };
        },
      };
    }
    startThread(options?: ThreadOptions) {
      return this.thread('start', undefined, options);
    }
    resumeThread(id: string, options?: ThreadOptions) {
      return this.thread('resume', id, options);
    }
  }
  return { Codex };
});

const usage = { input_tokens: 300, cached_input_tokens: 100, cache_write_input_tokens: 0, output_tokens: 40, reasoning_output_tokens: 10 };

let cwd: string;
beforeEach(() => {
  cx.ctor = [];
  cx.threads = [];
  cwd = mkdtempSync(join(tmpdir(), 'aidev-codex-'));
});

async function collect(it: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

const review = (n = 1) => reviewPrompt({ task: 't', plan: 'p', iteration: n, diff: 'diff --git a b' });
const run = (opts: { prompt?: string; sessionId?: string; signal?: AbortSignal; provider?: CodexProvider; model?: string; effort?: string } = {}) =>
  collect(
    (opts.provider ?? new CodexProvider({ env: {} })).run({
      cwd,
      prompt: opts.prompt ?? review(),
      sessionId: opts.sessionId,
      signal: opts.signal ?? new AbortController().signal,
      model: opts.model,
      effort: opts.effort,
    }),
  );

describe('CodexProvider', () => {
  it('input.model / input.effort override the constructor options; invalid effort is ignored (B-001)', async () => {
    cx.script = async function* () {
      yield { type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'ok' } };
      yield { type: 'turn.completed', usage };
    };
    await run({ provider: new CodexProvider({ env: {}, model: 'y', modelReasoningEffort: 'low' }), model: 'x', effort: 'high' });
    expect(cx.threads[0]!.options).toMatchObject({ model: 'x', modelReasoningEffort: 'high' });
    await run({ provider: new CodexProvider({ env: {}, model: 'y', modelReasoningEffort: 'low' }) });
    expect(cx.threads[1]!.options).toMatchObject({ model: 'y', modelReasoningEffort: 'low' });
    await run({ provider: new CodexProvider({ env: {}, modelReasoningEffort: 'low' }), effort: 'turbo' });
    expect(cx.threads[2]!.options).toMatchObject({ modelReasoningEffort: 'low' });
    expect(cx.threads[2]!.options).not.toHaveProperty('model');
  });

  it('maps a streamed turn and returns the review JSON as finalText', async () => {
    const json = reviewJson('fail', [{ file: 'src/a.ts', line: 3, severity: 'major', message: 'bug' }]);
    cx.script = async function* () {
      yield { type: 'thread.started', thread_id: 'th-1' };
      yield { type: 'turn.started' };
      yield { type: 'item.started', item: { id: 'r1', type: 'reasoning', text: 'thinking' } };
      yield { type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'git diff', aggregated_output: '', status: 'in_progress' } };
      yield { type: 'item.updated', item: { id: 'c1', type: 'command_execution', command: 'git diff', aggregated_output: '...', status: 'in_progress' } };
      yield { type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'git diff', aggregated_output: '...', exit_code: 0, status: 'completed' } };
      yield { type: 'item.completed', item: { id: 'w1', type: 'web_search', query: 'x' } };
      yield { type: 'item.completed', item: { id: 'e1', type: 'error', message: 'minor hiccup' } };
      yield { type: 'item.completed', item: { id: 'f1', type: 'file_change', changes: [{ path: join(cwd, 'src', 'x.ts'), kind: 'update' }], status: 'completed' } };
      yield { type: 'item.completed', item: { id: 'f2', type: 'file_change', changes: [{ path: 'y.ts', kind: 'add' }], status: 'failed' } };
      yield { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: json } };
      yield { type: 'turn.completed', usage };
    };
    expect(await run()).toEqual([
      { type: 'tool_call', name: 'command_execution', input: { command: 'git diff' } },
      { type: 'tool_call', name: 'web_search', input: { query: 'x' } },
      { type: 'message', text: '[codex warning] minor hiccup' },
      { type: 'file_change', path: 'src/x.ts' },
      { type: 'message', text: json },
      { type: 'usage', inputTokens: 300, outputTokens: 40, cacheReadTokens: 100 },
      { type: 'done', sessionId: 'th-1', finalText: json },
    ]);
  });

  it('runs read-only, unattended, in the worktree, with the review output schema', async () => {
    cx.script = async function* () {
      yield { type: 'thread.started', thread_id: 'th-1' };
      yield { type: 'turn.completed', usage };
    };
    await run();
    const t = cx.threads[0]!;
    expect(t.mode).toBe('start');
    expect(t.options).toMatchObject({ workingDirectory: cwd, sandboxMode: 'read-only', approvalPolicy: 'never', networkAccessEnabled: false, webSearchMode: 'disabled' });
    expect(t.runs[0]!.turn.outputSchema).toBe(REVIEW_OUTPUT_SCHEMA);
    expect(t.runs[0]!.turn.signal).toBeInstanceOf(AbortSignal);
    expect(t.runs[0]!.input).toContain('strict code reviewer');
  });

  it('uses no output schema outside the review phase', async () => {
    cx.script = async function* () {
      yield { type: 'turn.completed', usage };
    };
    await run({ prompt: `${phaseMarker('implement', 1)}\nx` });
    expect(cx.threads[0]!.runs[0]!.turn.outputSchema).toBeUndefined();
    await run({ prompt: 'no marker' });
    expect(cx.threads[1]!.runs[0]!.turn.outputSchema).toBeUndefined();
    await run({ provider: new CodexProvider({ env: {}, useOutputSchema: false }) });
    expect(cx.threads[2]!.runs[0]!.turn.outputSchema).toBeUndefined();
  });

  it('review JSON schema matches SPEC §4 and is strict-mode compatible', () => {
    expect(REVIEW_OUTPUT_SCHEMA.required).toEqual(['verdict', 'findings']);
    expect(REVIEW_OUTPUT_SCHEMA.additionalProperties).toBe(false);
    const item = REVIEW_OUTPUT_SCHEMA.properties.findings.items;
    expect([...item.required].sort()).toEqual(Object.keys(item.properties).sort());
    expect(item.properties.severity.enum).toEqual(['critical', 'major', 'minor']);
  });

  it('resumes a thread by sessionId', async () => {
    cx.script = async function* () {
      yield { type: 'turn.completed', usage };
    };
    const events = await run({ sessionId: 'th-7' });
    expect(cx.threads[0]).toMatchObject({ mode: 'resume', id: 'th-7', options: { sandboxMode: 'read-only' } });
    expect(events.at(-1)).toEqual({ type: 'done', sessionId: 'th-7', finalText: '' });
  });

  it('auth: OPENAI_API_KEY from env is passed as apiKey, otherwise the CLI login is used', async () => {
    cx.script = async function* () {
      yield { type: 'turn.completed', usage };
    };
    await run({ provider: new CodexProvider({ env: { OPENAI_API_KEY: 'sk-test' } }) });
    await run({ provider: new CodexProvider({ env: {} }) });
    expect(cx.ctor[0]).toMatchObject({ apiKey: 'sk-test' });
    expect(cx.ctor[1]).not.toHaveProperty('apiKey');
  });

  it("read-only also as a config override (holds on resume) and a scrubbed env", async () => {
    cx.script = async function* () {
      yield { type: 'turn.completed', usage };
    };
    const env = {
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'sk-test',
      ANTHROPIC_API_KEY: 'a',
      ANTHROPIC_AUTH_TOKEN: 'b',
      CLAUDE_CODE_OAUTH_TOKEN: 'c',
      TYPESAFE_API_KEY: 'd',
      TYPESAFE_API_URL: 'e',
      GH_TOKEN: 'f',
      GITHUB_TOKEN: 'g',
    };
    await run({ provider: new CodexProvider({ env }), sessionId: 'th-1' });
    const o = cx.ctor[0]!;
    expect(o.config).toMatchObject({ sandbox_mode: 'read-only', approval_policy: 'never' });
    expect(o.env).toEqual({ PATH: '/usr/bin', OPENAI_API_KEY: 'sk-test' });
    expect(cx.threads[0]).toMatchObject({ mode: 'resume', options: { sandboxMode: 'read-only' } });
  });

  it('maps turn.failed / error events / thrown errors, flagging quota and auth', async () => {
    cx.script = async function* () {
      yield { type: 'thread.started', thread_id: 'th-1' };
      yield { type: 'turn.failed', error: { message: "You've hit your usage limit. Try again later." } };
    };
    expect((await run()).at(-1)).toEqual({ type: 'error', message: "quota: codex: You've hit your usage limit. Try again later." });

    // top-level `error` events are transient (the CLI retries); only the end of the turn decides
    cx.script = async function* () {
      yield { type: 'thread.started', thread_id: 'th-1' };
      yield { type: 'error', message: 'Reconnecting... 1/5 (stream disconnected)' };
      yield { type: 'item.completed', item: { id: 'm', type: 'agent_message', text: '{"verdict":"pass","findings":[]}' } };
      yield { type: 'turn.completed', usage };
    };
    expect(await run()).toEqual([
      { type: 'message', text: '[codex] Reconnecting... 1/5 (stream disconnected)' },
      { type: 'message', text: '{"verdict":"pass","findings":[]}' },
      { type: 'usage', inputTokens: 300, outputTokens: 40, cacheReadTokens: 100 },
      { type: 'done', sessionId: 'th-1', finalText: '{"verdict":"pass","findings":[]}' },
    ]);

    cx.script = async function* () {
      yield { type: 'error', message: 'stream disconnected: 429 Too Many Requests' };
    };
    expect((await run()).at(-1)).toEqual({ type: 'error', message: 'quota: codex: stream disconnected: 429 Too Many Requests' });

    cx.script = async function* () {
      throw new Error('Codex Exec exited with code 1: Error: Not logged in');
    };
    expect(await run()).toEqual([{ type: 'error', message: 'auth: codex: Codex Exec exited with code 1: Error: Not logged in' }]);

    cx.script = async function* () {
      yield { type: 'thread.started', thread_id: 'th-1' };
    };
    expect(await run()).toEqual([{ type: 'error', message: 'codex: turn ended without turn.completed' }]);
  });

  it('abort: the signal reaches the SDK turn and the run ends with an aborted error', async () => {
    const ctl = new AbortController();
    cx.script = async function* (_input, turn) {
      yield { type: 'thread.started', thread_id: 'th-1' };
      yield { type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'sleep 100', aggregated_output: '', status: 'in_progress' } };
      // the SDK spawns the CLI with this signal; aborting kills the process and the stream throws
      await new Promise<void>((_, rej) => turn.signal!.addEventListener('abort', () => rej(new Error('The operation was aborted'))));
    };
    const it = new CodexProvider({ env: {} }).run({ cwd, prompt: review(), signal: ctl.signal })[Symbol.asyncIterator]();
    expect((await it.next()).value).toMatchObject({ type: 'tool_call' });
    const next = it.next();
    ctl.abort();
    expect((await next).value).toEqual({ type: 'error', message: 'aborted' });
    expect((await it.next()).done).toBe(true);
  });

  it('works as the reviewer inside the Orchestrator (review JSON parsed, resume on retry)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aidev-codex-orch-'));
    const db = openDatabase({ path: join(home, 'aidev.db') });
    const audit = new AuditLog(db);
    const tasks = new TaskStore(db);
    const projects = new ProjectStore(db);
    let reviewCalls = 0;
    cx.script = async function* () {
      reviewCalls++;
      yield { type: 'thread.started', thread_id: 'th-review' };
      // first answer is not JSON → orchestrator retries once on the same thread
      const text = reviewCalls === 1 ? 'Looks good to me!' : reviewJson('pass');
      yield { type: 'item.completed', item: { id: `m${reviewCalls}`, type: 'agent_message', text } };
      yield { type: 'turn.completed', usage };
    };
    const orch = new Orchestrator(
      {
        tasks,
        projects,
        audit,
        implementer: new FakeProvider({ phases: { plan: { finalText: '1. do it' }, implement: { files: { 'a.txt': 'a\n' }, finalText: 'done' } } }),
        reviewer: new CodexProvider({ env: {} }),
        gates: new FakeGateRunner(),
        workspace: new FakeWorkspace({ rootDir: join(home, 'wt') }),
        decider: new FakeDecider(),
        skills: new InMemorySkillRegistry([]),
      },
      { agentTimeoutMs: 5_000 },
    );
    const project = projects.create({ name: 'p', path: join(home, 'repo') });
    const t = orch.createTask({ projectId: project.id, description: 'x' });
    await orch.whenIdle();
    expect(tasks.get(t.id)!.state).toBe('PR_CREATED');
    expect(cx.threads.map((th) => th.mode)).toEqual(['start', 'resume']);
    expect(cx.threads[1]!.id).toBe('th-review');
    expect(cx.threads.every((th) => th.options?.sandboxMode === 'read-only')).toBe(true);
    expect(cx.threads.every((th) => th.runs[0]!.turn.outputSchema === REVIEW_OUTPUT_SCHEMA)).toBe(true);
    const reviews = audit.list({ taskId: t.id }).filter((e) => e.type === 'review');
    expect(reviews).toHaveLength(2);
    db.close();
  });
});
