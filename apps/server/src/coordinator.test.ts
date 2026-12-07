/** B-064: coordinator tasks over the API (fake mode): off by default (409), on → read-only turns store proposals. */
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

async function until(cond: () => Promise<boolean> | boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('coordinator tasks (B-064)', () => {
  let tmp: string;
  let app: FastifyInstance;
  let ctx: AppContext;
  let projectId: string;
  const post = (url: string, payload?: unknown) => app.inject({ method: 'POST', url, payload: payload as object, headers: LOCAL });
  const put = (url: string, payload: unknown) => app.inject({ method: 'PUT', url, payload: payload as object, headers: LOCAL });
  const getJson = async <T = any>(url: string): Promise<T> => (await app.inject({ method: 'GET', url })).json() as T;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-coordinator-'));
    const repo = makeRepo(join(tmp, 'repo'));
    ({ app, ctx } = await buildApp({ env: { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp }, fakeMode: 'pass', fakeDelayMs: 0, webDist: null, coordinatorDebounceMs: 0 }));
    projectId = (await post('/api/projects', { path: repo })).json().project.id as string;
  });
  afterEach(async () => {
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('off by default: 409 coordinator_disabled, nothing created; settings validate the new keys', async () => {
    expect(await getJson('/api/settings')).toMatchObject({ coordinatorEnabled: false, coordinatorMaxTurns: 5 });
    const r = await post('/api/tasks', { projectId, description: 'epic', kind: 'coordinator' });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: 'coordinator_disabled' });
    expect(ctx.tasks.list()).toEqual([]);
    expect((await put('/api/settings', { coordinatorEnabled: 'yes' })).statusCode).toBe(400);
    expect((await put('/api/settings', { coordinatorMaxTurns: 0 })).statusCode).toBe(400);
  });

  it('B-091 (D-164): no coordinator cap; a waiting coordinator holds no slot — /api/slots and the board say so', async () => {
    await put('/api/settings', { coordinatorEnabled: true, maxParallel: 2 });
    const first = await post('/api/tasks', { projectId, description: 'epic 1', kind: 'coordinator' });
    expect(first.statusCode).toBe(201);
    const second = await post('/api/tasks', { projectId, description: 'epic 2', kind: 'coordinator' });
    expect(second.statusCode).toBe(201); // was 409 coordinator_slots (maxParallel − 1)
    const ids = [first.json().task.id as string, second.json().task.id as string];
    await until(() => ids.every((id) => ctx.tasks.get(id)!.state === 'AWAITING_PLAN_APPROVAL'));
    await until(async () => (await getJson('/api/slots')).waiting === 2);
    expect(await getJson('/api/slots')).toEqual({ running: 0, max: 2, queued: 0, waiting: 2 });
    const board = await getJson(`/api/board?projectId=${projectId}`);
    expect(board.slots).toEqual({ running: 0, max: 2, queued: 0, waiting: 2 });
    expect(board.coordinators.map((c: { slot?: string }) => c.slot)).toEqual(['released', 'released']);
    for (const id of ids) expect((await post(`/api/tasks/${id}/stop`)).statusCode).toBeLessThan(300);
    await until(() => ids.every((id) => ctx.tasks.get(id)!.state === 'STOPPED'));
  });

  it('on: the coordinator runs, its proposals appear (open), a flow is refused, a child that ended wakes turn 2, stop ends it', async () => {
    expect((await put('/api/settings', { coordinatorEnabled: true, coordinatorMaxTurns: 3 })).json()).toMatchObject({ coordinatorEnabled: true, coordinatorMaxTurns: 3 });
    expect((await post('/api/tasks', { projectId, description: 'epic', kind: 'coordinator', flow: 'quick' })).statusCode).toBe(400);
    const r = await post('/api/tasks', { projectId, description: 'Epic: greeting API', kind: 'coordinator', approvePlan: true });
    expect(r.statusCode).toBe(201);
    const id = r.json().task.id as string;
    expect(r.json().task).toMatchObject({ kind: 'coordinator' });
    await until(async () => (await getJson(`/api/tasks/${id}/proposals`)).proposals.length === 2);
    const { proposals } = await getJson(`/api/tasks/${id}/proposals`);
    expect(proposals.map((p: { kind: string; status: string }) => [p.kind, p.status])).toEqual([
      ['split', 'open'],
      ['split', 'open'],
    ]);
    await until(() => ctx.tasks.get(id)!.state === 'AWAITING_PLAN_APPROVAL');
    expect(ctx.audit.list({ taskId: id }).some((e) => e.type === 'proposals_created')).toBe(true);
    // Approving a split creates a child (waits at its plan approval, inherited). B-107: its state changes start no turn;
    // once it ended (stopped here), turn 2 runs with its stepper summary.
    expect((await post(`/api/proposals/${proposals[1].id}/approve`)).statusCode).toBe(200);
    const [child] = ctx.orchestrator.children(id);
    await until(() => ctx.tasks.get(child!.id)!.state === 'AWAITING_PLAN_APPROVAL');
    expect(ctx.audit.list({ taskId: id }).filter((e) => e.type === 'agent_prompt')).toHaveLength(1);
    expect((await post(`/api/tasks/${child!.id}/stop`)).statusCode).toBe(200);
    await until(() => ctx.audit.list({ taskId: id }).filter((e) => e.type === 'agent_prompt').length >= 2);
    const prompt = (ctx.audit.list({ taskId: id }).filter((e) => e.type === 'agent_prompt')[1]!.payload as { prompt: string }).prompt;
    expect(prompt).toMatch(/steps=plan:\w+/);
    await until(() => ctx.tasks.get(id)!.state === 'AWAITING_PLAN_APPROVAL');
    expect((await post(`/api/tasks/${id}/stop`)).statusCode).toBe(200);
    await until(() => ctx.tasks.get(id)!.state === 'STOPPED');
    for (const k of ctx.orchestrator.children(id)) ctx.orchestrator.stop(k.id);
    await ctx.orchestrator.whenIdle();
  });
});
