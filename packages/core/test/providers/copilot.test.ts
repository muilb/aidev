import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  COPILOT_DENY_RULES,
  COPILOT_READ_TOOLS,
  CopilotProvider,
  copilotArgs,
  copilotCommand,
  copilotEnv,
  mapCopilotLine,
  parseReview,
  phaseMarker,
  type AgentEvent,
  type CopilotStreamState,
} from '../../src/index.js';

const FAKE_CLI = fileURLToPath(new URL('./fakeCopilot.mjs', import.meta.url));

/** Flags verified against `copilot --help` of @github/copilot 1.0.118 (B-069 spike). */
const READ_ONLY_FLAGS = [
  '--output-format=json',
  '--no-ask-user',
  '--no-auto-update',
  '--no-color',
  '--disable-builtin-mcps',
  '--disallow-temp-dir',
  '--available-tools=view',
  '--available-tools=glob',
  '--available-tools=grep',
  '--available-tools=rg',
  '--deny-tool=shell',
  '--deny-tool=write',
  '--deny-tool=url',
  '--deny-tool=memory',
];

let dir: string;
let repo: string;
let record: string;

function git(...args: string[]) {
  execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aidev-copilot-test-'));
  repo = join(dir, 'repo');
  record = join(dir, 'record.json');
  execFileSync('git', ['init', '-q', repo]);
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  writeFileSync(join(repo, 'tracked.txt'), 'original\n');
  writeFileSync(join(repo, 'gone.txt'), 'keep me\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  // Uncommitted work of the implementer must survive a restore too.
  writeFileSync(join(repo, 'wip.txt'), 'uncommitted\n');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function provider(mode: string, extra: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}) {
  return new CopilotProvider({
    bin: process.execPath,
    binArgs: [FAKE_CLI],
    env: { ...process.env, FAKE_COPILOT_MODE: mode, FAKE_COPILOT_RECORD: record, ...extra.env },
    ...(extra.timeoutMs ? { timeoutMs: extra.timeoutMs } : {}),
    killGraceMs: 200,
  });
}

async function collect(p: CopilotProvider, prompt: string, signal = new AbortController().signal, sessionId?: string): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of p.run({ cwd: repo, prompt, signal, ...(sessionId ? { sessionId } : {}), model: 'gpt-x', effort: 'high' })) out.push(e);
  return out;
}

const reviewPromptText = `${phaseMarker('review', 1)}\nReview the diff and answer with JSON.`;

describe('CopilotProvider argv / env', () => {
  it('read-only flags exactly as verified; model, effort and resume', () => {
    expect(COPILOT_READ_TOOLS).toEqual(['view', 'glob', 'grep', 'rg']);
    expect(COPILOT_DENY_RULES).toEqual(['shell', 'write', 'url', 'memory']);
    expect(copilotArgs()).toEqual(READ_ONLY_FLAGS);
    expect(copilotArgs({ model: 'gpt-5.6-sol', effort: 'high', sessionId: 'abc' })).toEqual([...READ_ONLY_FLAGS, '--model=gpt-5.6-sol', '--reasoning-effort=high', '--resume=abc']);
    // No flag that widens permissions, and the prompt never goes on argv (stdin).
    expect(copilotArgs().join(' ')).not.toMatch(/allow-all|yolo|allow-tool|--prompt|-p\b|trust-folder|autopilot/);
  });

  it('invalid effort is dropped; options are the fallback', () => {
    const p = new CopilotProvider({ bin: 'copilot', model: 'm1', effort: 'low', env: {} });
    expect(p.command({ effort: 'ultra' }).args).toEqual([...READ_ONLY_FLAGS, '--model=m1', '--reasoning-effort=low']);
    expect(p.command({ model: 'm2', effort: 'max' }).args).toEqual([...READ_ONLY_FLAGS, '--model=m2', '--reasoning-effort=max']);
  });

  it('binary: AIDEV_COPILOT_BIN, default copilot, gh → gh copilot --', () => {
    expect(copilotCommand({})).toEqual({ command: 'copilot', args: [] });
    expect(copilotCommand({ AIDEV_COPILOT_BIN: '/opt/bin/copilot' })).toEqual({ command: '/opt/bin/copilot', args: [] });
    expect(copilotCommand({ AIDEV_COPILOT_BIN: '/usr/local/bin/gh' })).toEqual({ command: '/usr/local/bin/gh', args: ['copilot', '--'] });
    expect(new CopilotProvider({ env: { AIDEV_COPILOT_BIN: 'gh' } }).command().args.slice(0, 3)).toEqual(['copilot', '--', '--output-format=json']);
  });

  it('env: other vendors keys and permission switches dropped, GitHub token kept', () => {
    const env = copilotEnv({
      PATH: '/bin',
      ANTHROPIC_API_KEY: 'a',
      OPENAI_API_KEY: 'o',
      CODEX_API_KEY: 'c',
      TYPESAFE_API_KEY: 't',
      COPILOT_ALLOW_ALL: 'true',
      COPILOT_ASSISTED_APPROVAL: 'true',
      GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS: 'true',
      GH_TOKEN: 'g',
      COPILOT_GITHUB_TOKEN: 'cg',
    });
    expect(env).toEqual({ PATH: '/bin', GH_TOKEN: 'g', COPILOT_GITHUB_TOKEN: 'cg', COPILOT_AUTO_UPDATE: 'false', NO_COLOR: '1' });
  });
});

describe('mapCopilotLine', () => {
  it('maps messages, tool calls (incl. MCP), errors and the result line', () => {
    const s: CopilotStreamState = { finalText: '' };
    expect(mapCopilotLine(JSON.stringify({ type: 'tool.execution_start', data: { toolCallId: '1', toolName: 'list', mcpServerName: 'srv', mcpToolName: 'ls', arguments: { a: 1 } } }), s)).toEqual([
      { type: 'tool_call', name: 'mcp:srv/ls', input: { a: 1 } },
    ]);
    expect(mapCopilotLine(JSON.stringify({ type: 'assistant.message', agentId: 'x', data: { messageId: 'm', content: 'sub' } }), s)).toEqual([{ type: 'message', text: 'sub' }]);
    expect(s.finalText).toBe('');
    mapCopilotLine(JSON.stringify({ type: 'assistant.message', data: { messageId: 'm', content: 'main' } }), s);
    expect(s.finalText).toBe('main');
    mapCopilotLine(JSON.stringify({ type: 'session.error', data: { errorType: 'authentication', message: 'bad token' } }), s);
    expect(s).toMatchObject({ lastError: 'bad token', hint: 'auth' });
    mapCopilotLine(JSON.stringify({ type: 'result', sessionId: 'sid', exitCode: 0 }), s);
    expect(s).toMatchObject({ sessionId: 'sid', resultExitCode: 0 });
    expect(mapCopilotLine('not json', s)).toEqual([{ type: 'message', text: '[copilot] not json' }]);
    expect(mapCopilotLine(JSON.stringify({ type: 'assistant.message_delta', data: { deltaContent: 'x' } }), s)).toEqual([]);
  });
});

describe('CopilotProvider contract (fake CLI)', () => {
  it('review turn: argv, stdin prompt, cwd, scrubbed env; JSON review parses', async () => {
    const events = await collect(provider('review', { env: { ANTHROPIC_API_KEY: 'sk-ant-x', GH_TOKEN: 'gh-x' } }), reviewPromptText);
    expect(events).toContainEqual({ type: 'tool_call', name: 'view', input: { path: 'src/a.ts' } });
    const done = events.at(-1);
    expect(done).toMatchObject({ type: 'done', sessionId: '0cb916db-26aa-40f2-86b5-1ba81b225fd2' });
    const review = parseReview((done as { finalText: string }).finalText);
    expect(review.ok && review.review.verdict).toBe('fail');
    expect(events.filter((e) => e.type === 'error')).toEqual([]);

    const rec = JSON.parse(readFileSync(record, 'utf8')) as { argv: string[]; stdin: string; cwd: string; env: Record<string, string> };
    expect(rec.argv).toEqual([...READ_ONLY_FLAGS, '--model=gpt-x', '--reasoning-effort=high']);
    expect(rec.stdin).toBe(reviewPromptText);
    expect(rec.cwd).toBe(repo);
    expect(rec.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(rec.env.GH_TOKEN).toBe('gh-x');
    expect(rec.env.COPILOT_AUTO_UPDATE).toBe('false');
  });

  it('resume passes the session id', async () => {
    await collect(provider('review'), reviewPromptText, undefined, 'prev-session');
    expect((JSON.parse(readFileSync(record, 'utf8')) as { argv: string[] }).argv.at(-1)).toBe('--resume=prev-session');
  });

  it('implement phase is refused before anything runs', async () => {
    const events = await collect(provider('review'), `${phaseMarker('implement', 1)}\nWrite code.`);
    expect(events).toEqual([{ type: 'error', message: expect.stringContaining('copilot is read-only') }]);
    expect(existsSync(record)).toBe(false);
  });

  it.each([
    ['auth', /^auth: copilot: Error: No authentication information found/],
    ['quota', /^quota: copilot: Plan: 100% used/],
    ['model', /^model: copilot: The requested model `gpt-x` does not exist/],
    ['crash', /^copilot: boom$/],
  ])('CLI failure %s → classified error', async (mode, re) => {
    const events = await collect(provider(mode), reviewPromptText);
    const last = events.at(-1);
    expect(last?.type).toBe('error');
    expect((last as { message: string }).message).toMatch(re);
  });

  it('a CLI that writes files: turn fails and the worktree is restored', async () => {
    const events = await collect(provider('write'), reviewPromptText);
    const last = events.at(-1) as { type: string; message: string };
    expect(last.type).toBe('error');
    expect(last.message).toContain('read-only turn changed files in the worktree: gone.txt, new-file.txt, tracked.txt');
    expect(last.message).toContain('restored');
    expect(readFileSync(join(repo, 'tracked.txt'), 'utf8')).toBe('original\n');
    expect(readFileSync(join(repo, 'gone.txt'), 'utf8')).toBe('keep me\n');
    expect(existsSync(join(repo, 'new-file.txt'))).toBe(false);
    expect(readFileSync(join(repo, 'wip.txt'), 'utf8')).toBe('uncommitted\n');
    // The real index was not touched by the restore.
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' })).toBe('?? wip.txt\n');
  });

  it('abort kills the CLI and yields aborted', async () => {
    const ctl = new AbortController();
    const out: AgentEvent[] = [];
    for await (const e of provider('hang').run({ cwd: repo, prompt: reviewPromptText, signal: ctl.signal })) {
      out.push(e);
      if (e.type === 'message') ctl.abort();
    }
    expect(out.at(-1)).toEqual({ type: 'error', message: 'aborted' });
  });

  it('timeout kills the CLI', async () => {
    const events = await collect(provider('hang', { timeoutMs: 500 }), reviewPromptText);
    expect(events.at(-1)).toEqual({ type: 'error', message: 'copilot: turn timed out after 500 ms' });
  });

  it('missing binary → clear error', async () => {
    const p = new CopilotProvider({ bin: join(dir, 'no-such-copilot'), env: {} });
    const events: AgentEvent[] = [];
    for await (const e of p.run({ cwd: repo, prompt: 'x', signal: new AbortController().signal })) events.push(e);
    expect(events).toEqual([{ type: 'error', message: expect.stringContaining('CLI not found') }]);
  });
});
