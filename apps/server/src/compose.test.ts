import { GitWorkspace, JevDecider, FallbackDecider } from '@aidev/core';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import type { AgentProvider, AgentRunInput } from '@aidev/core';
import { applyAgentDefaults, createCheckProvider, createProviderResolver, parseFakeUnavailable, parseReviewer, SettingsAwareClaudeProvider, SettingsAwareCodexProvider, SettingsAwareCopilotProvider } from './providers.js';
import { FakeProvider, fakeScenario, implementerProviderError, UnsupportedProviderError } from '@aidev/core';
import type { SettingsStore } from './settings.js';

const LOCAL = { origin: 'http://localhost:5173' };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
}

function makeRepo(dir: string, files: Record<string, string> = {}): string {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'README.md'), '# test\n');
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, ms = 20000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('composition (fake agents, real gates and git)', () => {
  let tmp: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-cmp-'));
    env = { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp };
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const gateScript = (name: string, extra = '') =>
    `${extra}console.log(JSON.stringify({ gate: '${name}', status: 'pass', summary: '${name} ran', findings: [] }));\n`;

  it('runs committed gates and skill extraGates; gate artifacts never reach the pushed branch', async () => {
    const repo = makeRepo(join(tmp, 'repo'), {
      '.aidev/gates.yaml': ['gates:', '  quick:', '    - { name: quick-script, run: "node gates/quick.js", timeout: 60 }', '  full:', '    - { name: full-script, run: "node gates/full.js", timeout: 60 }', 'loop: { max_iterations: 3 }', ''].join('\n'),
      'gates/quick.js': gateScript('quick-script', "require('fs').writeFileSync('gate-artifact.tmp', 'x');\n"),
      'gates/full.js': gateScript('full-script'),
      'gates/extra.js': gateScript('extra-script'),
    });
    const bare = join(tmp, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', bare]);
    git(repo, 'remote', 'add', 'origin', bare);
    mkdirSync(join(tmp, 'home', 'skills', 'with-gate'), { recursive: true });
    writeFileSync(
      join(tmp, 'home', 'skills', 'with-gate', 'skill.yaml'),
      ['description: skill with an extra gate', 'implementPrompt: do it', 'reviewCriteria: be strict', 'extraGates:', '  - { name: extra-script, run: "node gates/extra.js", timeout: 60 }', ''].join('\n'),
    );
    const { app, ctx } = await buildApp({ env, fakeMode: 'pass', fakeDelayMs: 0, webDist: null });
    try {
      const projectId = (await app.inject({ method: 'POST', url: '/api/projects', payload: { path: repo }, headers: LOCAL })).json().project.id as string;
      const created = await app.inject({ method: 'POST', url: '/api/tasks', payload: { projectId, description: 'gates', skill: 'with-gate' }, headers: LOCAL });
      const id = created.json().task.id as string;
      // queued/created task: effective max iterations comes from the committed gates.yaml
      expect(created.json().task.effectiveMaxIterations).toBe(3);
      const task = await until(() => {
        const t = ctx.tasks.get(id)!;
        return t.state === 'PR_CREATED' || t.state === 'FAILED' ? t : undefined;
      });
      expect(task.state).toBe('PR_CREATED');
      const history = (await app.inject({ method: 'GET', url: `/api/tasks/${id}/history` })).json().events as { type: string; data: any }[];
      const gates = new Set(history.filter((e) => e.type === 'gate_results').flatMap((e) => e.data.results.map((r: { gate: string }) => r.gate)));
      expect(gates).toContain('quick-script');
      expect(gates).toContain('full-script');
      expect(gates).toContain('extra-script');
      expect(gates).toContain('integrity');
      expect(history.some((e) => e.type === 'workspace_restored' && e.data.discarded.some((p: string) => p.includes('gate-artifact.tmp')))).toBe(true);
      const files = git(bare, 'ls-tree', '-r', '--name-only', `aidev/${id}`);
      expect(files).toContain('src/hello.txt');
      expect(files).not.toContain('gate-artifact.tmp');
    } finally {
      await app.close();
    }
  });

  it('shutdown kills the running gate process and the next start marks the task interrupted', async () => {
    const pidFile = join(tmp, 'gate.pid');
    const repo = makeRepo(join(tmp, 'repo'), {
      '.aidev/gates.yaml': ['gates:', '  quick:', `    - { name: slow, run: "node gates/slow.js ${JSON.stringify(pidFile).slice(1, -1)}", timeout: 120 }`, ''].join('\n'),
      'gates/slow.js': "require('fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);\n",
    });
    const first = await buildApp({ env, fakeMode: 'pass', fakeDelayMs: 0, webDist: null });
    const projectId = (await first.app.inject({ method: 'POST', url: '/api/projects', payload: { path: repo }, headers: LOCAL })).json().project.id as string;
    const id = (await first.app.inject({ method: 'POST', url: '/api/tasks', payload: { projectId, description: 'slow gate' }, headers: LOCAL })).json().task.id as string;
    const pid = Number(await until(() => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8') : undefined)));
    expect(alive(pid)).toBe(true);
    await first.app.close();
    await until(() => !alive(pid));

    const second = await buildApp({ env, fakeMode: 'pass', fakeDelayMs: 0, webDist: null });
    try {
      const t = (await second.app.inject({ method: 'GET', url: `/api/tasks/${id}` })).json().task;
      expect(t.state).toBe('FAILED');
      expect(t.endReason).toBe('interrupted');
    } finally {
      await second.app.close();
    }
  });
});

describe('real-mode wiring (no SDK calls)', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-real-'));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('composes Claude + Codex, GitWorkspace and the decider from the environment', async () => {
    const env = { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp };
    const a = await buildApp({ env, fakeMode: null, webDist: null });
    try {
      expect(a.ctx.fakeMode).toBeNull();
      expect(a.ctx.deps.implementer.id).toBe('claude');
      expect(a.ctx.deps.reviewer.id).toBe('codex');
      expect(a.ctx.deps.workspace).toBeInstanceOf(GitWorkspace);
      expect(a.ctx.deps.decider).toBeInstanceOf(FallbackDecider);
    } finally {
      await a.app.close();
    }
    const b = await buildApp({ env: { ...env, TYPESAFE_API_KEY: 'k', TYPESAFE_API_URL: 'https://jev.example.invalid/v1' }, fakeMode: null, webDist: null });
    try {
      expect(b.ctx.deps.decider).toBeInstanceOf(JevDecider);
    } finally {
      await b.app.close();
    }
  });

  it('passes the Settings denylist to the Claude provider G0 hook', async () => {
    const { app, ctx } = await buildApp({ env: { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp }, fakeMode: null, webDist: null });
    try {
      const implementer = ctx.deps.implementer as SettingsAwareClaudeProvider;
      const cwd = join(tmp, 'wt');
      mkdirSync(cwd);
      const check = async (command: string) => {
        const options = implementer.current().buildOptions(
          { cwd, prompt: '<!-- aidev:phase=implement iteration=1 -->\nx', signal: new AbortController().signal },
          { abortController: new AbortController(), onBlocked: () => {}, stderr: () => {} },
        );
        const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
        const out = (await hook(
          { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, tool_use_id: 't1', session_id: 's', transcript_path: '' } as never,
          't1',
          { signal: new AbortController().signal },
        )) as { hookSpecificOutput?: { permissionDecision?: string } };
        return out.hookSpecificOutput?.permissionDecision;
      };
      expect(await check('terraform destroy -auto-approve')).toBeUndefined();
      await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { denylist: ['terraform\\s+destroy'] } });
      expect(await check('terraform destroy -auto-approve')).toBe('deny');
      expect(await check('ls -la')).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

describe('agent defaults wiring (B-002, no SDK calls)', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-def-'));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));
  const input = (extra: Partial<AgentRunInput> = {}): AgentRunInput => ({ cwd: tmp, prompt: 'x', signal: new AbortController().signal, ...extra });

  it('applyAgentDefaults fills only missing fields and only for the matching provider', () => {
    const def = { provider: 'codex' as const, model: 'gpt-5-codex', effort: 'high' };
    expect(applyAgentDefaults(input(), def, 'codex')).toMatchObject({ model: 'gpt-5-codex', effort: 'high' });
    expect(applyAgentDefaults(input({ model: 'm', effort: 'low' }), def, 'codex')).toMatchObject({ model: 'm', effort: 'low' });
    expect(applyAgentDefaults(input(), def, 'claude')).not.toHaveProperty('model');
    const none = applyAgentDefaults(input(), { provider: 'codex' }, 'codex');
    expect(none).not.toHaveProperty('model');
    expect(none).not.toHaveProperty('effort');
  });

  it('the Codex reviewer wrapper passes the current Settings default to the provider on each turn', async () => {
    const { app, ctx } = await buildApp({ env: { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp }, fakeMode: null, webDist: null });
    try {
      const seen: AgentRunInput[] = [];
      const inner: AgentProvider = { id: 'codex', run: async function* (i) { seen.push(i); } };
      const wrapped = new SettingsAwareCodexProvider(ctx.settings, 'reviewer', inner);
      const drain = async (i: AgentRunInput) => { for await (const _ of wrapped.run(i)) void _; };
      await drain(input());
      expect(seen[0]).not.toHaveProperty('model');
      await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { defaultReviewer: { provider: 'codex', model: 'gpt-5-codex' } } });
      await drain(input());
      expect(seen[1]!.model).toBe('gpt-5-codex');
      await drain(input({ model: 'explicit' }));
      expect(seen[2]!.model).toBe('explicit');
      await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { defaultReviewer: { provider: 'codex' } } });
      await drain(input());
      expect(seen[3]).not.toHaveProperty('model');
      // the Claude wrappers read their own role's default
      await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { defaultImplementer: { provider: 'claude', model: 'opus', effort: 'max' } } });
      expect((ctx.deps.implementer as SettingsAwareClaudeProvider).defaults()).toEqual({ provider: 'claude', model: 'opus', effort: 'max' });
    } finally {
      await app.close();
    }
  });
});

describe('AIDEV_REVIEWER (no SDK calls)', () => {
  let tmp: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-rev-'));
    env = { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp };
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('parses the variable', () => {
    expect(parseReviewer(undefined)).toBe('codex');
    expect(parseReviewer('')).toBe('codex');
    expect(parseReviewer(' Claude ')).toBe('claude');
    expect(parseReviewer('codex')).toBe('codex');
    expect(() => parseReviewer('gpt')).toThrow(/AIDEV_REVIEWER must be one of: codex, claude \(got "gpt"\)/);
  });

  it('default: Codex reviewer, reported in /api/meta', async () => {
    const { app, ctx } = await buildApp({ env, fakeMode: null, webDist: null });
    try {
      expect(ctx.deps.reviewer.id).toBe('codex');
      expect((await app.inject({ method: 'GET', url: '/api/meta' })).json()).toMatchObject({ fake: false, reviewer: 'codex' });
    } finally {
      await app.close();
    }
  });

  it('claude: a separate Claude reviewer with the Settings denylist, read-only in the review phase', async () => {
    const { app, ctx } = await buildApp({ env: { ...env, AIDEV_REVIEWER: 'claude' }, fakeMode: null, webDist: null });
    try {
      expect(ctx.deps.reviewer.id).toBe('claude');
      expect(ctx.deps.reviewer).not.toBe(ctx.deps.implementer);
      expect((await app.inject({ method: 'GET', url: '/api/meta' })).json()).toMatchObject({ reviewer: 'claude' });
      await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { denylist: ['terraform\\s+destroy'] } });
      const cwd = join(tmp, 'wt');
      mkdirSync(cwd);
      const options = (ctx.deps.reviewer as SettingsAwareClaudeProvider).current().buildOptions(
        { cwd, prompt: '<!-- aidev:phase=review iteration=1 -->\nreview', signal: new AbortController().signal },
        { abortController: new AbortController(), onBlocked: () => {}, stderr: () => {} },
      );
      expect(options.tools).toEqual(['Read', 'Glob', 'Grep', 'TodoWrite']);
      expect(options.disallowedTools).toEqual(expect.arrayContaining(['Bash', 'Write', 'Edit']));
      expect(options.outputFormat?.type).toBe('json_schema');
      const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
      const out = (await hook(
        { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'terraform destroy' }, cwd, tool_use_id: 't1', session_id: 's', transcript_path: '' } as never,
        't1',
        { signal: new AbortController().signal },
      )) as { hookSpecificOutput?: { permissionDecision?: string } };
      expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
    } finally {
      await app.close();
    }
  });

  it('an invalid value is a startup error; fake mode ignores it', async () => {
    await expect(buildApp({ env: { ...env, AIDEV_REVIEWER: 'gpt' }, fakeMode: null, webDist: null })).rejects.toThrow(/AIDEV_REVIEWER/);
    const { app, ctx } = await buildApp({ env: { ...env, AIDEV_REVIEWER: 'gpt' }, fakeMode: 'pass', webDist: null });
    try {
      expect(ctx.reviewer).toBe('fake');
      expect((await app.inject({ method: 'GET', url: '/api/meta' })).json()).toMatchObject({ fake: true, reviewer: 'fake' });
    } finally {
      await app.close();
    }
  });
});

describe('provider per task (B-006, no SDK calls)', () => {
  let tmp: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-res-'));
    env = { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp };
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('reviewer = task ?? saved Settings default ?? AIDEV_REVIEWER ?? codex; /api/meta reports the default', async () => {
    for (const [reviewerEnv, expected] of [[undefined, 'codex'], ['claude', 'claude'], ['codex', 'codex']] as const) {
      const home = mkdtempSync(join(tmp, 'h-'));
      const { app, ctx } = await buildApp({ env: { ...env, AIDEV_HOME: home, ...(reviewerEnv ? { AIDEV_REVIEWER: reviewerEnv } : {}) }, fakeMode: null, webDist: null });
      try {
        const resolve = ctx.deps.resolveProvider!;
        // Nothing chosen anywhere → the environment default (AIDEV_REVIEWER), also shown by /api/settings and /api/meta.
        expect(resolve('reviewer', undefined).id).toBe(expected);
        expect(resolve('reviewer', undefined)).toBe(ctx.deps.reviewer);
        expect((await app.inject({ method: 'GET', url: '/api/meta' })).json()).toMatchObject({ reviewer: expected });
        expect((await app.inject({ method: 'GET', url: '/api/settings' })).json().defaultReviewer).toEqual({ provider: expected });
        // The task's choice wins.
        expect(resolve('reviewer', 'claude').id).toBe('claude');
        expect(resolve('reviewer', 'codex').id).toBe('codex');
        expect(resolve('reviewer', 'claude')).not.toBe(ctx.deps.implementer);
        // A saved Settings default wins over AIDEV_REVIEWER, and is read per call.
        const other = expected === 'claude' ? 'codex' : 'claude';
        await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { defaultReviewer: { provider: other } } });
        expect(resolve('reviewer', undefined).id).toBe(other);
        expect((await app.inject({ method: 'GET', url: '/api/meta' })).json()).toMatchObject({ reviewer: other });
        expect(resolve('reviewer', expected).id).toBe(expected);
        // Implementer is Claude.
        expect(resolve('implementer', undefined)).toBe(ctx.deps.implementer);
        expect(resolve('implementer', 'claude')).toBe(ctx.deps.implementer);
      } finally {
        await app.close();
      }
    }
  });

  it('implementer other than claude and unknown providers are rejected with clear errors', async () => {
    const { app, ctx } = await buildApp({ env, fakeMode: null, webDist: null });
    try {
      const resolve = ctx.deps.resolveProvider!;
      expect(() => resolve('implementer', 'codex')).toThrow(UnsupportedProviderError);
      expect(() => resolve('implementer', 'codex')).toThrow(implementerProviderError('codex')!);
      // B-069 registered copilot as a reviewer; any other id is still unknown.
      expect(() => resolve('reviewer', 'gemini')).toThrow(/unknown reviewer provider "gemini" \(expected one of: claude, codex, copilot\)/);
      // Settings cannot make Codex the default implementer either (same message).
      const r = await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { defaultImplementer: { provider: 'codex' } } });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toContain(implementerProviderError('codex')!);
    } finally {
      await app.close();
    }
  });

  it('copilot (B-069): reviewer only, Settings default, check provider, auth status', async () => {
    const { app, ctx } = await buildApp({ env, fakeMode: null, webDist: null });
    try {
      const resolve = ctx.deps.resolveProvider!;
      expect(resolve('reviewer', 'copilot')).toBeInstanceOf(SettingsAwareCopilotProvider);
      expect(resolve('reviewer', 'copilot').id).toBe('copilot');
      expect(() => resolve('implementer', 'copilot')).toThrow(implementerProviderError('copilot')!);
      expect(createCheckProvider('copilot', ctx.settings).id).toBe('copilot');
      // Settings: copilot as default reviewer (with its own effort list), never as implementer.
      const ok = await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { defaultReviewer: { provider: 'copilot', model: 'gpt-5.6-sol', effort: 'none' } } });
      expect(ok.statusCode).toBe(200);
      expect(resolve('reviewer', undefined).id).toBe('copilot');
      expect((await app.inject({ method: 'GET', url: '/api/meta' })).json()).toMatchObject({ reviewer: 'copilot' });
      const badEffort = await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { defaultReviewer: { provider: 'copilot', effort: 'ultra' } } });
      expect(badEffort.statusCode).toBe(400);
      const impl = await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { defaultImplementer: { provider: 'copilot' } } });
      expect(impl.statusCode).toBe(400);
      // Settings model/effort reach the copilot run.
      const seen: AgentRunInput[] = [];
      const inner: AgentProvider = { id: 'copilot', async *run(i) { seen.push(i); yield { type: 'done', sessionId: 's', finalText: '' }; } };
      const wrapped = new SettingsAwareCopilotProvider(ctx.settings, 'reviewer', inner);
      for await (const _ of wrapped.run({ cwd: tmp, prompt: 'x', signal: new AbortController().signal })) void _;
      expect(seen[0]).toMatchObject({ model: 'gpt-5.6-sol', effort: 'none' });
      // /api/auth-status reports copilot (never a value).
      const auth = (await app.inject({ method: 'GET', url: '/api/auth-status' })).json();
      expect(auth.copilot.provider).toBe('copilot');
      expect(['ok', 'missing', 'unknown']).toContain(auth.copilot.status);
    } finally {
      await app.close();
    }
  });

  it('Settings model/effort reach a reviewer only when its provider matches the default (D-101)', async () => {
    const { app, ctx } = await buildApp({ env, fakeMode: null, webDist: null });
    try {
      await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { defaultReviewer: { provider: 'codex', model: 'gpt-5-codex', effort: 'high' } } });
      const input: AgentRunInput = { cwd: tmp, prompt: 'x', signal: new AbortController().signal };
      // Task picks Claude as reviewer: the Codex default model must not reach it.
      const claudeRev = ctx.deps.resolveProvider!('reviewer', 'claude') as SettingsAwareClaudeProvider;
      expect(applyAgentDefaults(input, claudeRev.defaults(), claudeRev.id)).not.toHaveProperty('model');
      const codexRev = ctx.deps.resolveProvider!('reviewer', undefined) as SettingsAwareCodexProvider;
      expect(applyAgentDefaults(input, codexRev.defaults(), codexRev.id)).toMatchObject({ model: 'gpt-5-codex', effort: 'high' });
    } finally {
      await app.close();
    }
  });

  it('createProviderResolver works on any registry; fake mode has no resolver (behaviour unchanged)', async () => {
    const { app, ctx } = await buildApp({ env, fakeMode: 'pass', webDist: null });
    try {
      expect(ctx.deps.resolveProvider).toBeUndefined();
      expect(ctx.reviewer).toBe('fake');
      const stub = (id: 'claude' | 'codex'): AgentProvider => ({ id, run: async function* () {} });
      const reg = { implementer: { claude: stub('claude') }, reviewer: { claude: stub('claude'), codex: stub('codex') } };
      const resolve = createProviderResolver(reg, ctx.settings);
      expect(resolve('reviewer', undefined)).toBe(reg.reviewer.codex);
      expect(resolve('reviewer', 'claude')).toBe(reg.reviewer.claude);
      expect(resolve('implementer', undefined)).toBe(reg.implementer.claude);
    } finally {
      await app.close();
    }
  });
});

describe('B-006 review fixes (no SDK calls)', () => {
  let tmp: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-fix-'));
    env = { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp };
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('a Codex implementer saved before B-006 is ignored: Claude implements, without that model', async () => {
    const { app, ctx } = await buildApp({ env, fakeMode: null, webDist: null });
    try {
      ctx.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('defaultImplementer', JSON.stringify({ provider: 'codex', model: 'gpt-5-codex', effort: 'high' }));
      expect(ctx.settings.get().defaultImplementer).toEqual({ provider: 'claude' });
      expect(ctx.settings.saved().defaultImplementer).toBe(false);
      expect((await app.inject({ method: 'GET', url: '/api/settings' })).json()).toMatchObject({ defaultImplementer: { provider: 'claude' }, defaultImplementerSaved: false });
      const impl = ctx.deps.resolveProvider!('implementer', undefined) as SettingsAwareClaudeProvider;
      expect(impl).toBe(ctx.deps.implementer);
      expect(applyAgentDefaults({ cwd: tmp, prompt: 'x', signal: new AbortController().signal }, impl.defaults(), impl.id)).not.toHaveProperty('model');
    } finally {
      await app.close();
    }
  });

  it('a task runs with Claude when the DB holds an old Codex implementer default', async () => {
    const repo = makeRepo(join(tmp, 'repo'));
    const seen: string[] = [];
    const claude = new FakeProvider({ ...fakeScenario('pass', { delayMs: 0 }), id: 'claude' });
    const codex = new FakeProvider({ ...fakeScenario('pass', { delayMs: 0 }), id: 'codex' });
    // Set right after buildApp; the resolver only runs once a task starts.
    let appSettings: SettingsStore | undefined;
    const { app, ctx } = await buildApp({
      env,
      fakeMode: null,
      webDist: null,
      providers: {
        implementer: claude,
        reviewer: codex,
        fakeMode: 'pass',
        // The real resolver over fakes; it reads the app's own settings through this closure.
        resolve: (role, id) => {
          seen.push(`${role}:${id ?? '-'}`);
          return createProviderResolver({ implementer: { claude }, reviewer: { claude, codex } }, appSettings!)(role, id);
        },
      },
    });
    appSettings = ctx.settings;
    try {
      ctx.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('defaultImplementer', JSON.stringify({ provider: 'codex' }));
      const project = ctx.projects.create({ name: 'r', path: repo });
      const t = ctx.orchestrator.createTask({ projectId: project.id, description: 'add hello' });
      await ctx.orchestrator.whenIdle();
      expect(ctx.tasks.get(t.id)!.state).toBe('PR_CREATED');
      expect(seen).toEqual(['implementer:-', 'reviewer:-']);
      expect(claude.calls.map((c) => c.phase)).toEqual(['plan', 'implement']);
      expect(codex.calls.map((c) => c.phase)).toEqual(['review']);
    } finally {
      await app.close();
    }
  });

  it('GET then PUT of only the denylist does not save defaultReviewer (AIDEV_REVIEWER keeps applying)', async () => {
    const home = join(tmp, 'home');
    const a = await buildApp({ env: { ...env, AIDEV_HOME: home, AIDEV_REVIEWER: 'claude' }, fakeMode: null, webDist: null });
    try {
      const s0 = (await a.app.inject({ method: 'GET', url: '/api/settings' })).json();
      expect(s0).toMatchObject({ defaultReviewer: { provider: 'claude' }, defaultReviewerSaved: false, defaultImplementerSaved: false });
      const r = await a.app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { denylist: ['rm\\s+-rf'] } });
      expect(r.json()).toMatchObject({ defaultReviewerSaved: false });
    } finally {
      await a.app.close();
    }
    // Restart with a different AIDEV_REVIEWER: the new value applies.
    const b = await buildApp({ env: { ...env, AIDEV_HOME: home, AIDEV_REVIEWER: 'codex' }, fakeMode: null, webDist: null });
    try {
      expect(b.ctx.deps.resolveProvider!('reviewer', undefined).id).toBe('codex');
      expect((await b.app.inject({ method: 'GET', url: '/api/meta' })).json()).toMatchObject({ reviewer: 'codex' });
      const put = await b.app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { defaultReviewer: { provider: 'claude' } } });
      expect(put.json()).toMatchObject({ defaultReviewer: { provider: 'claude' }, defaultReviewerSaved: true });
    } finally {
      await b.app.close();
    }
  });
});

describe('AIDEV_FAKE_UNAVAILABLE (B-009, no SDK calls)', () => {
  let tmp: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-unav-'));
    env = { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp };
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('parses a comma-separated list, trimming and dropping empty entries', () => {
    expect(parseFakeUnavailable(undefined)).toEqual([]);
    expect(parseFakeUnavailable('')).toEqual([]);
    expect(parseFakeUnavailable(' gpt-5.4 , ,o3 ,')).toEqual(['gpt-5.4', 'o3']);
  });

  it('is read from the environment and given to both fake roles (fake mode only)', async () => {
    const { app, ctx } = await buildApp({ env: { ...env, AIDEV_FAKE_UNAVAILABLE: ' gpt-5.4, o3 ' }, fakeMode: 'pass', fakeDelayMs: 0, webDist: null });
    try {
      const cwd = join(tmp, 'cwd');
      mkdirSync(cwd, { recursive: true });
      const collect = async (p: AgentProvider, model?: string) => {
        const out: unknown[] = [];
        const input: AgentRunInput = { cwd, prompt: 'hello', signal: new AbortController().signal, model };
        for await (const e of p.run(input)) out.push(e);
        return out;
      };
      for (const role of ['implementer', 'reviewer'] as const) {
        const p = ctx.deps[role];
        expect(await collect(p, 'o3')).toEqual([expect.objectContaining({ type: 'error' })]);
        expect(((await collect(p, 'gpt-5.4'))[0] as { message: string }).message).toMatch(/^model: .*gpt-5\.4/);
        expect(await collect(p, 'gpt-4.1')).toEqual([{ type: 'done', sessionId: expect.any(String), finalText: 'ok' }]);
        expect(await collect(p, undefined)).toEqual([{ type: 'done', sessionId: expect.any(String), finalText: 'ok' }]);
      }
    } finally {
      await app.close();
    }
  });

  it('unset → no model is unavailable', async () => {
    const { app, ctx } = await buildApp({ env, fakeMode: 'pass', fakeDelayMs: 0, webDist: null });
    try {
      const cwd = join(tmp, 'cwd');
      mkdirSync(cwd, { recursive: true });
      const out: unknown[] = [];
      for await (const e of ctx.deps.reviewer.run({ cwd, prompt: 'hello', signal: new AbortController().signal, model: 'gpt-5.4' })) out.push(e);
      expect(out).toEqual([{ type: 'done', sessionId: expect.any(String), finalText: 'ok' }]);
    } finally {
      await app.close();
    }
  });
});
