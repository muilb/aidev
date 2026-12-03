/** B-064b: GET /api/board coordinators (children with dependency labels, open proposals with their rationale). */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type AppContext } from './app.js';
import { rationalesOf } from './board.js';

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

describe('rationalesOf', () => {
  it('maps proposal ids to their rationale, skipping nulls and malformed events', () => {
    const m = rationalesOf([
      { type: 'proposals_created', payload: { turn: 1, ids: [4, 5, 6], rationales: ['why four', null, '  '] } },
      { type: 'proposals_created', payload: { ids: 'x' } },
      { type: 'task_state', payload: { ids: [9], rationales: ['no'] } },
    ]);
    expect([...m.entries()]).toEqual([[4, 'why four']]);
  });
});

describe('GET /api/board coordinators (B-064b)', () => {
  let tmp: string;
  let app: FastifyInstance;
  let ctx: AppContext;
  let projectId: string;
  const post = (url: string, payload?: unknown) => app.inject({ method: 'POST', url, payload: payload as object, headers: LOCAL });
  const put = (url: string, payload: unknown) => app.inject({ method: 'PUT', url, payload: payload as object, headers: LOCAL });
  const getJson = async <T = any>(url: string): Promise<T> => (await app.inject({ method: 'GET', url })).json() as T;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-board-coord-'));
    const repo = makeRepo(join(tmp, 'repo'));
    ({ app, ctx } = await buildApp({ env: { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp }, fakeMode: 'pass', fakeDelayMs: 0, webDist: null, coordinatorDebounceMs: 0 }));
    projectId = (await post('/api/projects', { path: repo })).json().project.id as string;
  });
  afterEach(async () => {
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('no coordinator: empty list', async () => {
    expect((await getJson('/api/board')).coordinators).toEqual([]);
  });

  it('lists the coordinator (not as a session) with open proposals + rationale, then its child after approve', async () => {
    await put('/api/settings', { coordinatorEnabled: true, maxParallel: 3 });
    const id = (await post('/api/tasks', { projectId, description: 'Epic: greeting API', kind: 'coordinator', approvePlan: true })).json().task.id as string;
    await until(async () => ((await getJson('/api/board')).coordinators[0]?.openProposals.length ?? 0) === 2);
    const b = await getJson('/api/board');
    expect(b.sessions.find((s: { taskId: string }) => s.taskId === id)).toBeUndefined();
    const c = b.coordinators[0];
    expect(c).toMatchObject({ taskId: id, seq: 1, description: 'Epic: greeting API', turn: 1, maxTurns: 5, endReason: null, children: [] });
    expect(c.openProposals.map((p: { kind: string; rationale?: string }) => [p.kind, p.rationale])).toEqual([
      ['split', 'The UI needs the endpoint first.'],
      ['split', 'Docs can go in parallel.'],
    ]);
    expect(c.openProposals[0].payload.tasks.length).toBeGreaterThan(0);
    expect((await getJson(`/api/board?projectId=nope`)).coordinators).toEqual([]);

    expect((await post(`/api/proposals/${c.openProposals[0].id}/approve`)).statusCode).toBe(200);
    const after = (await getJson('/api/board')).coordinators[0];
    expect(after.openProposals.map((p: { id: number }) => p.id)).toEqual([c.openProposals[1].id]);
    expect(after.children.length).toBeGreaterThan(0);
    expect(after.children[0]).toMatchObject({ seq: 2, waitingOn: [] });
    // B-085 / B-090: child sessions carry their epic, log entries of the coordinator and its children their epic id.
    const kid = after.children[0].taskId as string;
    await until(async () => (await getJson('/api/board')).harnessLog.some((e: { taskId: string }) => e.taskId === kid));
    const withKid = await getJson('/api/board');
    for (const s of withKid.sessions) expect(s.epic).toEqual({ taskId: id, seq: 1, description: 'Epic: greeting API' });
    const epics = new Map(withKid.harnessLog.map((e: { taskId: string; epicTaskId: string | null }) => [e.taskId, e.epicTaskId]));
    expect(epics.get(id)).toBe(id);
    expect(epics.get(kid)).toBe(id);

    expect((await post(`/api/tasks/${id}/stop`)).statusCode).toBe(200);
    await until(() => ctx.tasks.get(id)!.state === 'STOPPED');
    expect((await getJson('/api/board')).coordinators).toEqual([]);
    for (const k of ctx.orchestrator.children(id)) ctx.orchestrator.stop(k.id);
    await ctx.orchestrator.whenIdle();
  });
});
