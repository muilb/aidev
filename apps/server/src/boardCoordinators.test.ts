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

  it('B-102 (D-174): POST /api/proposals/:id/ask: the coordinator answers, the proposal stays open, then it can be decided', async () => {
    await put('/api/settings', { coordinatorEnabled: true, maxParallel: 3 });
    const id = (await post('/api/tasks', { projectId, description: 'Epic: greeting API', kind: 'coordinator', approvePlan: true })).json().task.id as string;
    await until(async () => ((await getJson('/api/board')).coordinators[0]?.openProposals.length ?? 0) === 2);
    const [p, other] = (await getJson('/api/board')).coordinators[0].openProposals as { id: number }[];
    expect((await post('/api/proposals/9999/ask', { question: 'x' })).statusCode).toBe(404);
    expect((await post(`/api/proposals/${p!.id}/ask`, { question: ' ' })).statusCode).toBe(400);
    expect((await getJson(`/api/proposals/${p!.id}/asks`)).asks).toEqual([]);
    const res = await post(`/api/proposals/${p!.id}/ask`, { question: 'Why split it this way?' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, askId: 1, asks: [{ askId: 1, kind: 'proposal', question: 'Why split it this way?' }] });
    expect(res.json().asks[0].answer).toBe(res.json().answer);
    // per proposal, and not part of the coordinator task's own thread
    expect((await getJson(`/api/proposals/${other!.id}/asks`)).asks).toEqual([]);
    expect((await getJson(`/api/tasks/${id}/asks`)).asks).toEqual([]);
    const c = (await getJson('/api/board')).coordinators[0];
    expect(c.openProposals).toHaveLength(2);
    expect(c.turn).toBe(1);
    expect((await post(`/api/proposals/${p!.id}/reject`, { reason: 'not now' })).statusCode).toBe(200);
    const late = await post(`/api/proposals/${p!.id}/ask`, { question: 'again?' });
    expect(late.statusCode).toBe(409);
    expect(late.json()).toMatchObject({ code: 'not_waiting' });
    expect((await getJson(`/api/proposals/${p!.id}/asks`)).asks).toHaveLength(1);
  });

  it('B-102 (D-175): POST /api/proposals/:id/revise rejects it with the change and the coordinator proposes again', async () => {
    await put('/api/settings', { coordinatorEnabled: true, maxParallel: 3 });
    await post('/api/tasks', { projectId, description: 'Epic: greeting API', kind: 'coordinator', approvePlan: true });
    await until(async () => ((await getJson('/api/board')).coordinators[0]?.openProposals.length ?? 0) === 2);
    const [p] = (await getJson('/api/board')).coordinators[0].openProposals as { id: number }[];
    expect((await post(`/api/proposals/${p!.id}/revise`, { instruction: ' ' })).statusCode).toBe(400);
    const res = await post(`/api/proposals/${p!.id}/revise`, { instruction: 'split the UI in two' });
    expect(res.statusCode).toBe(200);
    expect(res.json().proposal).toMatchObject({ status: 'rejected', decision: { reason: 'split the UI in two', revise: true } });
    await until(async () => {
      const c = (await getJson('/api/board')).coordinators[0];
      return c.turn === 2 && c.openProposals.some((x: { rationale?: string }) => x.rationale === 'Revised as asked: split the UI in two');
    });
    const again = await post(`/api/proposals/${p!.id}/revise`, { instruction: 'x' });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: 'not_open' });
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
    const stopped = await getJson('/api/board');
    expect(stopped.coordinators).toEqual([]);
    // B-098: children still on the board keep their epic, marked as ended (stopped, not signed off).
    for (const s of stopped.sessions.filter((x: { epic?: unknown }) => x.epic)) expect(s.epic).toEqual({ taskId: id, seq: 1, description: 'Epic: greeting API', ended: 'ended' });
    for (const k of ctx.orchestrator.children(id)) ctx.orchestrator.stop(k.id);
    await ctx.orchestrator.whenIdle();
  });

  it('B-086: split parts, tokens and queued on the card; sign-off rejects open proposals and ends the coordinator, children keep running; 409 terminal', async () => {
    await put('/api/settings', { coordinatorEnabled: true, maxParallel: 3 });
    const id = (await post('/api/tasks', { projectId, description: 'Epic: greeting API', kind: 'coordinator', approvePlan: true })).json().task.id as string;
    await until(async () => ((await getJson('/api/board')).coordinators[0]?.openProposals.length ?? 0) === 2);
    const c = (await getJson('/api/board')).coordinators[0];
    expect(c).toMatchObject({ queued: false, split: [] });
    expect(c.tokensUsed).toBeGreaterThan(0);
    expect((await post(`/api/proposals/${c.openProposals[0].id}/approve`)).statusCode).toBe(200);
    const after = (await getJson('/api/board')).coordinators[0];
    expect(after.split.length).toBe(after.children.length);
    expect(after.split.map((s: { seq: number }) => s.seq)).toEqual(after.children.map((k: { seq: number }) => k.seq));
    expect(after.split.some((s: { after: string[] }) => s.after.length > 0)).toBe(true);
    const kids = ctx.orchestrator.children(id).map((k) => k.id);
    await until(() => kids.every((k) => ctx.tasks.get(k)!.state !== 'CREATED' || ctx.orchestrator.queuedTaskIds().includes(k)));

    expect((await post('/api/coordinators/nope/signoff')).statusCode).toBe(404);
    expect((await post(`/api/coordinators/${kids[0]}/signoff`)).json()).toMatchObject({ code: 'not_coordinator' });
    const open = ctx.deps.proposals!.list({ coordinatorTaskId: id, status: ['open'] }).map((p) => p.id);
    const r = await post(`/api/coordinators/${id}/signoff`);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ openRejected: open, children: kids });
    await until(() => ctx.tasks.get(id)!.state === 'STOPPED');
    expect(ctx.tasks.get(id)).toMatchObject({ endReason: 'coordinator_done', endDetail: 'signed off by user' });
    expect(ctx.deps.proposals!.list({ coordinatorTaskId: id, status: ['open'] })).toEqual([]);
    expect(ctx.audit.list({ taskId: id }).filter((e) => e.type === 'epic_signed_off')).toEqual([expect.objectContaining({ actor: 'user', payload: { children: kids, openRejected: open } })]);
    expect(kids.every((k) => ctx.tasks.get(k)!.state !== 'STOPPED')).toBe(true);
    const signed = await getJson('/api/board');
    expect(signed.coordinators).toEqual([]);
    // B-098: the children still on the board carry the signed-off epic.
    const onBoard = signed.sessions.filter((x: { taskId: string }) => kids.includes(x.taskId));
    expect(onBoard.length).toBeGreaterThan(0);
    for (const s of onBoard) expect(s.epic).toMatchObject({ taskId: id, ended: 'signed_off' });
    const again = await post(`/api/coordinators/${id}/signoff`);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: 'terminal' });
    for (const k of kids) ctx.orchestrator.stop(k);
    await ctx.orchestrator.whenIdle();
  });
});
