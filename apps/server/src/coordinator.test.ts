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

  it('on: the coordinator runs, its proposals appear (open), a skill is refused, a child that ended wakes turn 2, stop ends it', async () => {
    expect((await put('/api/settings', { coordinatorEnabled: true, coordinatorMaxTurns: 3 })).json()).toMatchObject({ coordinatorEnabled: true, coordinatorMaxTurns: 3 });
    const refused = await post('/api/tasks', { projectId, description: 'epic', kind: 'coordinator', skill: 'node-ts' });
    expect([refused.statusCode, refused.json().error]).toEqual([400, 'a coordinator task takes no skill or dependsOn']);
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
    // B-114: the fixed six stages are called `progress` (not the flow's steps), the line names the session's flow, and the
    // prompt says how to read both.
    expect(prompt).toMatch(/ flow=\S+ .*progress=plan:\w+/);
    expect(prompt).not.toMatch(/steps=/);
    expect(prompt).toContain('Do not report a wrong flow because of "progress"');
    await until(() => ctx.tasks.get(id)!.state === 'AWAITING_PLAN_APPROVAL');
    expect((await post(`/api/tasks/${id}/stop`)).statusCode).toBe(200);
    await until(() => ctx.tasks.get(id)!.state === 'STOPPED');
    for (const k of ctx.orchestrator.children(id)) ctx.orchestrator.stop(k.id);
    await ctx.orchestrator.whenIdle();
  });

  it('B-115: a stopped session of an epic is run again from the start; the new session takes its place', async () => {
    await put('/api/settings', { coordinatorEnabled: true, coordinatorMaxTurns: 3 });
    const id = (await post('/api/tasks', { projectId, description: 'Epic: greeting API', kind: 'coordinator', approvePlan: true })).json().task.id as string;
    await until(async () => (await getJson(`/api/tasks/${id}/proposals`)).proposals.length === 2);
    const { proposals } = await getJson(`/api/tasks/${id}/proposals`);
    expect((await post(`/api/proposals/${proposals[1].id}/approve`)).statusCode).toBe(200);
    const [child] = ctx.orchestrator.children(id);
    await until(() => ctx.tasks.get(child!.id)!.state === 'AWAITING_PLAN_APPROVAL');
    // a running session cannot be run again; the view says so
    const running = await post(`/api/tasks/${child!.id}/rerun`);
    expect([running.statusCode, running.json().code]).toEqual([409, 'not_ended']);
    expect((await getJson(`/api/tasks/${child!.id}`)).task).toMatchObject({ rerunBlocker: 'not_ended', replacedBy: null, rerunOfSeq: null });
    expect((await post(`/api/tasks/${child!.id}/stop`)).statusCode).toBe(200);
    await until(() => ctx.tasks.get(child!.id)!.state === 'STOPPED');
    expect((await getJson(`/api/tasks/${child!.id}`)).task.rerunBlocker).toBeNull();

    const r = await post(`/api/tasks/${child!.id}/rerun`);
    expect(r.statusCode).toBe(201);
    const again = r.json().task;
    expect(again).toMatchObject({ rerunOf: child!.id, rerunOfSeq: child!.seq, parentTaskId: id, description: child!.description, approvePlan: child!.approvePlan, kind: 'session', replacedBy: null });
    expect(again.id).not.toBe(child!.id);
    // the old session is not touched; it names the session that replaced it and cannot be run again a second time
    const old = (await getJson(`/api/tasks/${child!.id}`)).task;
    expect(old).toMatchObject({ state: 'STOPPED', replacedBy: { id: again.id, seq: again.seq }, rerunBlocker: 'already_rerun' });
    const twice = await post(`/api/tasks/${child!.id}/rerun`);
    expect([twice.statusCode, twice.json().code]).toEqual([409, 'already_rerun']);
    expect((await post('/api/tasks/nope/rerun')).statusCode).toBe(404);
    // the epic lists both; the old one is marked, so the board does not count it
    const epic = (await getJson(`/api/tasks/${id}`)).task;
    expect(epic.children.map((c: { id: string; replacedBy?: number }) => [c.id, c.replacedBy ?? null])).toEqual([
      [child!.id, again.seq],
      [again.id, null],
    ]);
    const board = await getJson(`/api/board?projectId=${projectId}`);
    const onBoard = board.coordinators.find((c: { taskId: string }) => c.taskId === id).children;
    expect(onBoard.map((c: { taskId: string; replacedBy?: number }) => [c.taskId, c.replacedBy ?? null])).toEqual([
      [child!.id, again.seq],
      [again.id, null],
    ]);
    // the new session runs like any session of the epic
    await until(() => ctx.tasks.get(again.id)!.state === 'AWAITING_PLAN_APPROVAL');
    const types = ctx.audit.list({ taskId: child!.id }).map((e) => e.type);
    expect(types).toContain('task_rerun');
    expect(ctx.audit.list({ taskId: again.id }).map((e) => e.type)).toContain('task_rerun_of');
    // an epic itself is not run again
    expect((await post(`/api/tasks/${id}/stop`)).statusCode).toBe(200);
    await until(() => ctx.tasks.get(id)!.state === 'STOPPED');
    const epicAgain = await post(`/api/tasks/${id}/rerun`);
    expect([epicAgain.statusCode, epicAgain.json().code]).toEqual([409, 'coordinator']);
    for (const k of ctx.orchestrator.children(id)) ctx.orchestrator.stop(k.id);
    await ctx.orchestrator.whenIdle();
  });

  it('B-110: the flow of an epic is checked at creation, shown on the epic, and becomes the flow of its sessions', async () => {
    await put('/api/settings', { coordinatorEnabled: true, coordinatorMaxTurns: 3 });
    // Checked like the flow of a session: a wrong name, or both forms at once, fails now and creates nothing.
    const unknown = await post('/api/tasks', { projectId, description: 'epic', kind: 'coordinator', flow: 'no-such-flow' });
    expect([unknown.statusCode, unknown.json().error]).toEqual([400, 'flow "no-such-flow" is unknown or invalid']);
    expect((await post('/api/tasks', { projectId, description: 'epic', kind: 'coordinator', flow: 'quick', flowOverride: { name: 'x' } })).statusCode).toBe(400);
    expect(ctx.tasks.list({ projectId })).toHaveLength(0);

    const r = await post('/api/tasks', { projectId, description: 'Epic: greeting API', kind: 'coordinator', approvePlan: true, flow: 'quick' });
    expect(r.statusCode).toBe(201);
    const id = r.json().task.id as string;
    expect(r.json().task).toMatchObject({ kind: 'coordinator', flow: 'quick' });
    expect(ctx.tasks.get(id)).toMatchObject({ flow: 'quick', flowDef: null });
    await until(() => ctx.tasks.get(id)!.state === 'AWAITING_PLAN_APPROVAL');
    // The coordinator ran its own turn (no flow step of `quick`), and was told the flow of its sessions.
    const prompts = ctx.audit.list({ taskId: id }).filter((e) => e.type === 'agent_prompt').map((e) => e.payload as { phase: string; prompt: string });
    expect(prompts.map((p) => p.phase)).toEqual(['coordinate']);
    expect(prompts[0]!.prompt).toContain('The user chose the flow "quick" for the sessions of this epic');
    const board = await getJson(`/api/board?projectId=${projectId}`);
    expect(board.coordinators).toEqual([expect.objectContaining({ taskId: id, sessionFlow: 'quick' })]);

    const { proposals } = await getJson(`/api/tasks/${id}/proposals`);
    for (const p of proposals) expect((await post(`/api/proposals/${p.id}/approve`)).statusCode).toBe(200);
    const kids = ctx.orchestrator.children(id);
    expect(kids.length).toBeGreaterThanOrEqual(2);
    expect(kids.map((k) => [k.flow, k.flowDef])).toEqual(kids.map(() => ['quick', null]));
    const cards = (await getJson(`/api/board?projectId=${projectId}`)).sessions as { taskId: string; flow: string }[];
    expect(kids.map((k) => cards.find((c) => c.taskId === k.id)?.flow)).toEqual(kids.map(() => 'quick'));
    // A session that started ran `quick` (no plan step) without asking the Decider for a flow.
    await until(() => kids.some((k) => ctx.audit.list({ taskId: k.id }).some((e) => e.type === 'agent_prompt')));
    const started = kids.find((k) => ctx.audit.list({ taskId: k.id }).some((e) => e.type === 'agent_prompt'))!;
    expect((ctx.audit.list({ taskId: started.id }).find((e) => e.type === 'agent_prompt')!.payload as { phase: string }).phase).toBe('implement');
    expect(ctx.audit.list({ taskId: started.id }).some((e) => e.type === 'flow_selected')).toBe(false);

    ctx.orchestrator.stop(id);
    for (const k of kids) ctx.orchestrator.stop(k.id);
    await ctx.orchestrator.whenIdle();
  });

  it('B-110: an epic without a flow shows none, and its sessions are created without one (chosen when each starts)', async () => {
    await put('/api/settings', { coordinatorEnabled: true, coordinatorMaxTurns: 3 });
    const r = await post('/api/tasks', { projectId, description: 'Epic: greeting API', kind: 'coordinator', approvePlan: true });
    const id = r.json().task.id as string;
    expect(r.json().task.flow).toBeNull();
    await until(() => ctx.tasks.get(id)!.state === 'AWAITING_PLAN_APPROVAL');
    expect((await getJson(`/api/board?projectId=${projectId}`)).coordinators[0].sessionFlow).toBeNull();
    const { proposals } = await getJson(`/api/tasks/${id}/proposals`);
    expect((await post(`/api/proposals/${proposals[1].id}/approve`)).statusCode).toBe(200);
    const [child] = ctx.orchestrator.children(id);
    expect(child).toMatchObject({ flowDef: null });
    ctx.orchestrator.stop(id);
    for (const k of ctx.orchestrator.children(id)) ctx.orchestrator.stop(k.id);
    await ctx.orchestrator.whenIdle();
  });
});
