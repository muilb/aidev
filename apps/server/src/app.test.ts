import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type AppContext } from './app.js';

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

async function until<T>(fn: () => Promise<T | undefined | false>, ms = 15000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('server (fake mode)', () => {
  let tmp: string;
  let app: FastifyInstance;
  let ctx: AppContext;
  let repo: string;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-srv-'));
    repo = makeRepo(join(tmp, 'repo'));
    ({ app, ctx } = await buildApp({
      env: { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp },
      fakeMode: 'pass',
      fakeDelayMs: 0,
      webDist: null,
    }));
  });
  afterEach(async () => {
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const post = (url: string, payload?: unknown) => app.inject({ method: 'POST', url, payload: payload as object, headers: LOCAL });
  const getJson = async <T = any>(url: string): Promise<T> => (await app.inject({ method: 'GET', url })).json() as T;

  async function registerProject(): Promise<string> {
    const r = await post('/api/projects', { path: repo });
    expect(r.statusCode).toBe(201);
    return r.json().project.id as string;
  }

  it('meta reports fake mode', async () => {
    expect(await getJson('/api/meta')).toMatchObject({ fake: true, fakeMode: 'pass' });
  });

  it('validates project paths and lists skills', async () => {
    expect((await post('/api/projects', { path: join(tmp, 'nope') })).statusCode).toBe(400);
    mkdirSync(join(tmp, 'plain'));
    expect((await post('/api/projects', { path: join(tmp, 'plain') })).statusCode).toBe(400);
    mkdirSync(join(repo, 'sub'));
    expect((await post('/api/projects', { path: join(repo, 'sub') })).statusCode).toBe(400);
    const id = await registerProject();
    expect((await post('/api/projects', { path: repo })).statusCode).toBe(409);
    const list = await getJson('/api/projects');
    expect(list.projects).toHaveLength(1);
    const skills = await getJson('/api/skills');
    expect(skills.skills.map((s: { name: string }) => s.name).sort()).toEqual(['fix-bug', 'implement-feature']);
    expect((await app.inject({ method: 'DELETE', url: `/api/projects/${id}`, headers: LOCAL })).statusCode).toBe(204);
    expect((await getJson('/api/projects')).projects).toHaveLength(0);
  });

  it('runs a task with both approvals to PR_CREATED, with history and SSE replay', async () => {
    const projectId = await registerProject();
    const created = await post('/api/tasks', { projectId, description: 'Add a hello file', skill: 'auto', approvePlan: true, approvePR: true });
    expect(created.statusCode).toBe(201);
    const id = created.json().task.id as string;

    await until(async () => (await getJson(`/api/tasks/${id}`)).task.pendingApproval === 'plan');
    expect((await getJson(`/api/tasks/${id}`)).task.state).toBe('AWAITING_PLAN_APPROVAL');
    // approving the wrong kind is a conflict
    expect((await post(`/api/tasks/${id}/pr/approve`)).statusCode).toBe(409);
    // reject needs a comment
    expect((await post(`/api/tasks/${id}/plan/reject`, {})).statusCode).toBe(400);
    expect((await post(`/api/tasks/${id}/plan/approve`)).statusCode).toBe(200);

    await until(async () => (await getJson(`/api/tasks/${id}`)).task.pendingApproval === 'pr');
    const diff = (await getJson(`/api/tasks/${id}/diff`)).diff;
    expect(diff.files).toContain('src/hello.txt');
    expect(diff.patch).toContain('+hello');
    expect((await post(`/api/tasks/${id}/pr/approve`)).statusCode).toBe(200);

    const done = await until(async () => {
      const t = (await getJson(`/api/tasks/${id}`)).task;
      return t.state === 'PR_CREATED' ? t : undefined;
    });
    expect(done.prUrl).toBeTruthy();
    expect(done.prKind).toBe('compare');
    expect(done.resolvedSkill).toBeTruthy();
    expect((await post(`/api/tasks/${id}/stop`)).statusCode).toBe(409);

    const history = (await getJson(`/api/tasks/${id}/history`)).events as { id: number; type: string }[];
    const types = history.map((e) => e.type);
    expect(types[0]).toBe('task_created');
    expect(types).toContain('agent_event');
    expect(types).toContain('gate_results');
    expect(types).toContain('review');
    expect(types).toContain('approval');
    expect(types.at(-1)).toBe('task_finished');
    const ids = history.map((e) => e.id);
    expect([...ids].sort((a, b) => a - b)).toEqual(ids);

    // SSE: full replay from audit, and resume with Last-Event-ID.
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address() as { port: number };
    const readSse = async (headers: Record<string, string> = {}, query = ''): Promise<{ id: number; type: string }[]> => {
      const ctl = new AbortController();
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/tasks/${id}/events${query}`, { headers, signal: ctl.signal });
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      const out: { id: number; type: string }[] = [];
      while (!out.some((e) => e.type === 'task_finished')) {
        const { value, done: d } = await reader.read();
        if (d) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const line = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (line) out.push(JSON.parse(line.slice(6)));
        }
      }
      ctl.abort();
      return out;
    };
    const full = await readSse();
    expect(full.map((e) => e.id)).toEqual(ids);
    const half = ids[Math.floor(ids.length / 2)]!;
    const rest = await readSse({ 'last-event-id': String(half) });
    expect(rest.map((e) => e.id)).toEqual(ids.filter((i) => i > half));
    const viaQuery = await readSse({}, `?since=${half}`);
    expect(viaQuery.map((e) => e.id)).toEqual(rest.map((e) => e.id));

    // Audit export + verify
    const exp = await app.inject({ method: 'GET', url: `/api/audit/export?taskId=${id}` });
    expect(exp.headers['content-disposition']).toContain('attachment');
    const lines = exp.body.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.id)).toEqual(ids);
    expect((await getJson('/api/audit/verify')).ok).toBe(true);
    const page = await getJson(`/api/audit?taskId=${id}&limit=5&offset=0`);
    expect(page.total).toBe(ids.length);
    expect(page.events).toHaveLength(5);
    expect(page.events[0].id).toBe(ids.at(-1));
    expect((await getJson(`/api/audit?projectId=${projectId}&limit=500`)).total).toBe(ids.length);
    expect((await getJson(`/api/audit?from=2999-01-01T00:00:00Z`)).total).toBe(0);
    expect((await app.inject({ method: 'GET', url: '/api/audit?from=garbage' })).statusCode).toBe(400);

    // project with tasks cannot be removed
    expect((await app.inject({ method: 'DELETE', url: `/api/projects/${projectId}`, headers: LOCAL })).statusCode).toBe(409);
  });

  it('rejecting a plan returns to planning; stop ends a waiting task', async () => {
    const projectId = await registerProject();
    const id = (await post('/api/tasks', { projectId, description: 'x', approvePlan: true })).json().task.id as string;
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.pendingApproval === 'plan');
    expect((await post(`/api/tasks/${id}/plan/reject`, { comment: 'smaller please' })).statusCode).toBe(200);
    await until(async () => {
      const ev = (await getJson(`/api/tasks/${id}/history`)).events as { type: string }[];
      return ev.filter((e) => e.type === 'awaiting_approval').length === 2;
    });
    expect((await post(`/api/tasks/${id}/stop`)).statusCode).toBe(200);
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.state === 'STOPPED');
  });

  it('validates task input', async () => {
    const projectId = await registerProject();
    expect((await post('/api/tasks', { projectId, description: '   ' })).statusCode).toBe(400);
    expect((await post('/api/tasks', { projectId: 'nope', description: 'x' })).statusCode).toBe(400);
    expect((await post('/api/tasks', { projectId, description: 'x', skill: 'missing' })).statusCode).toBe(400);
    expect((await post('/api/tasks', { projectId, description: 'x', maxIterations: 0 })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/tasks/unknown' })).statusCode).toBe(404);
  });

  it('rejects non-local origins on state-changing requests (D-15) and foreign hosts', async () => {
    const evil = await app.inject({ method: 'POST', url: '/api/projects', payload: { path: repo }, headers: { origin: 'https://evil.example' } });
    expect(evil.statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: { defaultMaxIterations: 3 }, headers: { origin: 'http://localhost.evil.com' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/projects', payload: { path: repo }, headers: { origin: 'http://127.0.0.1:4317' } })).statusCode).toBe(201);
    // reads from other origins carry no state change; a foreign Host is refused (DNS rebinding)
    expect((await app.inject({ method: 'GET', url: '/api/meta', headers: { host: 'evil.example' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/meta', headers: { origin: 'https://evil.example' } })).statusCode).toBe(200);
  });

  it('settings round-trip and validation; API keys are presence only', async () => {
    const s0 = await getJson('/api/settings');
    expect(s0).toMatchObject({ defaultMaxIterations: 5, denylist: [] });
    expect(s0.apiKeys.map((k: { name: string }) => k.name)).toEqual(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'TYPESAFE_API_KEY']);
    expect(JSON.stringify(s0)).not.toMatch(/sk-/);
    const put = await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { defaultMaxIterations: 3, denylist: ['\\bterraform\\s+destroy\\b', ' ', 'kubectl delete'] } });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ defaultMaxIterations: 3, denylist: ['\\bterraform\\s+destroy\\b', 'kubectl delete'] });
    expect(await getJson('/api/settings')).toMatchObject({ defaultMaxIterations: 3 });
    expect((await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { defaultMaxIterations: 0 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { denylist: ['('] } })).statusCode).toBe(400);
    expect(ctx.settings.get().denylist).toHaveLength(2);
    const auth = await getJson('/api/auth-status');
    expect(['ok', 'missing', 'unknown']).toContain(auth.claude.status);
    expect(auth.codex.provider).toBe('codex');
  });
});
