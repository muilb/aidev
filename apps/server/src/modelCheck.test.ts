import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent, AgentProvider } from '@aidev/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type AppContext } from './app.js';
import { ModelChecker } from './modelCheck.js';

const LOCAL = { origin: 'http://localhost:5173' };

function makeRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  run('init', '-q', '-b', 'main');
  run('config', 'user.email', 't@example.com');
  run('config', 'user.name', 't');
  run('config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'README.md'), '# test\n');
  run('add', '-A');
  run('commit', '-q', '-m', 'init');
  return dir;
}

const scripted = (events: AgentEvent[]): AgentProvider => ({
  id: 'fake',
  async *run() {
    yield* events;
  },
});

describe('ModelChecker classification (B-010, Q6)', () => {
  const ref = { provider: 'codex', model: 'm' } as const;
  const checker = (p: AgentProvider, extra: object = {}) => new ModelChecker({ provider: () => p, ...extra });

  it('done → available; model error → unavailable; quota/auth/other → unchecked with error', async () => {
    expect((await checker(scripted([{ type: 'done', sessionId: 's', finalText: 'ok' }])).check([ref]))[0]).toMatchObject({ status: 'available', error: null });
    expect((await checker(scripted([{ type: 'error', message: 'model: codex: does not have access to model `m`' }])).check([ref]))[0]).toMatchObject({ status: 'unavailable' });
    for (const message of ['quota: rate limit hit', 'auth: not logged in', 'boom']) {
      const r = (await checker(scripted([{ type: 'error', message }])).check([ref]))[0]!;
      expect(r.status).toBe('unchecked');
      expect(r.error).toBe(message);
    }
  });

  it('a turn that never answers times out as unchecked', async () => {
    const hang: AgentProvider = {
      id: 'fake',
      async *run(input) {
        await new Promise((r) => input.signal.addEventListener('abort', r, { once: true }));
        yield { type: 'error', message: 'aborted' };
      },
    };
    const r = (await checker(hang, { timeoutMs: 20 }).check([ref]))[0]!;
    expect(r).toMatchObject({ status: 'unchecked', error: 'timeout after 0s' });
  });
});

describe('model check API (fake mode, AIDEV_FAKE_UNAVAILABLE)', () => {
  let tmp: string;
  let app: Awaited<ReturnType<typeof buildApp>>['app'];
  let ctx: AppContext;
  let clock: number;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-mc-'));
    clock = Date.UTC(2026, 0, 1);
    ({ app, ctx } = await buildApp({
      env: { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp, AIDEV_FAKE_UNAVAILABLE: 'gpt-5.4' },
      fakeMode: 'pass',
      fakeDelayMs: 0,
      webDist: null,
      now: () => clock,
    }));
  });
  afterEach(async () => {
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const post = (url: string, payload?: unknown) => app.inject({ method: 'POST', url, payload: payload as object, headers: LOCAL });
  const models = async () => (await app.inject({ method: 'GET', url: '/api/models' })).json() as { provider: string; model: string; enabled: boolean; status: string; checkedAt: string | null; error?: string }[];
  const row = async (model: string) => (await models()).find((m) => m.model === model)!;

  async function project(): Promise<string> {
    const r = await post('/api/projects', { path: makeRepo(join(tmp, 'repo')) });
    return r.json().project.id as string;
  }

  it('check one model → gpt-5.4 unavailable, creating a task with it is 422 with suggestions; other models still work', async () => {
    const projectId = await project();
    expect(await row('gpt-5.4')).toMatchObject({ status: 'unchecked', checkedAt: null });
    expect((await row('gpt-5.4')).error).toBeUndefined();
    // enable a same-provider alternative so it shows up as a suggestion
    expect((await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { enabledModels: [{ provider: 'codex', model: 'gpt-5-codex' }] } })).statusCode).toBe(200);

    const r = await post('/api/models/check', { provider: 'codex', model: 'gpt-5.4' });
    expect(r.statusCode).toBe(200);
    expect(r.json().checked).toEqual([expect.objectContaining({ provider: 'codex', model: 'gpt-5.4', status: 'unavailable' })]);
    expect(await row('gpt-5.4')).toMatchObject({ status: 'unavailable', checkedAt: new Date(clock).toISOString() });
    expect((await row('gpt-5.4')).error).toMatch(/gpt-5\.4/);

    const blocked = await post('/api/tasks', { projectId, description: 'x', reviewer: { model: 'gpt-5.4' } });
    expect(blocked.statusCode).toBe(422);
    expect(blocked.json()).toMatchObject({ provider: 'codex', model: 'gpt-5.4', role: 'reviewer', suggestions: ['gpt-5-codex'] });
    expect(ctx.tasks.list()).toHaveLength(0);

    // unchecked models never block; neither does a different model.
    expect((await post('/api/tasks', { projectId, description: 'x', reviewer: { model: 'gpt-5-codex' } })).statusCode).toBe(201);
    expect((await post('/api/tasks', { projectId, description: 'x', implementer: { model: 'claude-x' } })).statusCode).toBe(201);
  });

  it('empty body checks every enabled model; the default reviewer model (Settings) is blocked too', async () => {
    const projectId = await project();
    await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { defaultReviewer: { provider: 'codex', model: 'gpt-5.4' }, enabledModels: [{ provider: 'claude', model: 'claude-sonnet-5' }] } });
    const r = await post('/api/models/check', {});
    const checked = r.json().checked as { model: string; status: string }[];
    expect(checked.map((c) => c.model).sort()).toEqual(['claude-sonnet-5', 'gpt-5.4']);
    expect(Object.fromEntries(checked.map((c) => [c.model, c.status]))).toEqual({ 'claude-sonnet-5': 'available', 'gpt-5.4': 'unavailable' });
    expect((await row('gpt-5-codex')).status).toBe('unchecked');
    const res = await post('/api/tasks', { projectId, description: 'x' });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ model: 'gpt-5.4', provider: 'codex' });
  });

  it('validates the body', async () => {
    expect((await post('/api/models/check', { model: 'gpt-5.4' })).statusCode).toBe(400);
    expect((await post('/api/models/check', { provider: 'gemini', model: 'x' })).statusCode).toBe(400);
  });

  it('the cache expires after 10 minutes: status goes back to unchecked and the 422 stops', async () => {
    const projectId = await project();
    await post('/api/models/check', { provider: 'codex', model: 'gpt-5.4' });
    clock += 10 * 60 * 1000 - 1;
    expect((await row('gpt-5.4')).status).toBe('unavailable');
    expect((await post('/api/tasks', { projectId, description: 'x', reviewer: { model: 'gpt-5.4' } })).statusCode).toBe(422);
    clock += 1;
    expect(await row('gpt-5.4')).toEqual(expect.objectContaining({ status: 'unchecked', checkedAt: null }));
    expect((await row('gpt-5.4')).error).toBeUndefined();
    expect((await post('/api/tasks', { projectId, description: 'x', reviewer: { model: 'gpt-5.4' } })).statusCode).toBe(201);
  });
});
