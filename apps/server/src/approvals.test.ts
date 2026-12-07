/** B-106 (D-177): approvals of an epic's sessions: chosen at the split, changed afterwards, shown on the board. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type AppContext } from './app.js';
import { reduceAuditEvent } from './board.js';
import { buildSummary } from './summary.js';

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

const CHAIN = {
  tasks: [
    { key: 'a', description: 'part A' },
    { key: 'b', description: 'part B', dependsOn: ['a'] },
    { key: 'c', description: 'part C', dependsOn: ['b'] },
  ],
};

describe('approvals of the sessions of an epic (B-106)', () => {
  let tmp: string;
  let app: FastifyInstance;
  let ctx: AppContext;
  let projectId: string;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-approvals-'));
    const repo = makeRepo(join(tmp, 'repo'));
    ({ app, ctx } = await buildApp({ env: { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp }, fakeMode: 'pass', fakeDelayMs: 0, webDist: null }));
    projectId = (await post('/api/projects', { path: repo })).json().project.id as string;
  });
  afterEach(async () => {
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const post = (url: string, payload?: unknown) => app.inject({ method: 'POST', url, payload: payload as object, headers: LOCAL });
  const getJson = async <T = any>(url: string): Promise<T> => (await app.inject({ method: 'GET', url })).json() as T;
  // The coordinator never runs; the first child waits at the plan approval, so nothing touches git.
  const epic = () => ctx.tasks.create({ projectId, description: 'epic', kind: 'coordinator', approvePlan: true, approvePR: true });
  const split = (coordinatorTaskId: string) => ctx.deps.proposals!.create({ coordinatorTaskId, kind: 'split', payload: CHAIN });
  const flagsOf = (id: string) => [ctx.tasks.get(id)!.approvePlan, ctx.tasks.get(id)!.approvePR];
  const boardEpic = async (id: string) => (await getJson('/api/board')).coordinators.find((c: { taskId: string }) => c.taskId === id);

  it('approve a split with approvals per part; a wrong body or part key is refused and the proposal stays open', async () => {
    const c = epic();
    const p = split(c.id);
    expect((await post(`/api/proposals/${p.id}/approve`, { approvals: { a: { plan: 'yes' } } })).statusCode).toBe(400);
    expect((await post(`/api/proposals/${p.id}/approve`, { other: 1 })).statusCode).toBe(400);
    const bad = await post(`/api/proposals/${p.id}/approve`, { approvals: { zzz: { plan: false } } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ code: 'invalid_approvals' });
    expect(ctx.deps.proposals!.get(p.id)!.status).toBe('open');

    const r = await post(`/api/proposals/${p.id}/approve`, { approvals: { b: { plan: false }, c: { plan: false, pr: false } } });
    expect(r.statusCode).toBe(200);
    const [a, b, cc] = r.json().createdTasks as [string, string, string];
    expect([flagsOf(a), flagsOf(b), flagsOf(cc)]).toEqual([
      [true, true],
      [false, true],
      [false, false],
    ]);
    expect(r.json().proposal.decision.approvals).toEqual({ b: { plan: false, pr: true }, c: { plan: false, pr: false } });

    const onBoard = await boardEpic(c.id);
    expect(onBoard).toMatchObject({ approvePlan: true, approvePR: true });
    expect(onBoard.children.map((k: { approvePlan: boolean; approvePR: boolean }) => [k.approvePlan, k.approvePR])).toEqual([
      [true, true],
      [false, true],
      [false, false],
    ]);
  });

  it('POST /api/tasks/:id/approvals: one session, then the whole epic; errors', async () => {
    const c = epic();
    const [a, b, cc] = (await post(`/api/proposals/${split(c.id).id}/approve`)).json().createdTasks as [string, string, string];
    await until(() => ctx.tasks.get(a)!.state === 'AWAITING_PLAN_APPROVAL');

    expect((await post(`/api/tasks/${b}/approvals`, {})).statusCode).toBe(400);
    expect((await post(`/api/tasks/${b}/approvals`, { children: true })).statusCode).toBe(400);
    expect((await post(`/api/tasks/${b}/approvals`, { approvePlan: 'no' })).statusCode).toBe(400);
    expect((await post('/api/tasks/nope/approvals', { approvePlan: false })).statusCode).toBe(404);
    const waiting = await post(`/api/tasks/${a}/approvals`, { approvePlan: false });
    expect(waiting.statusCode).toBe(409);
    expect(waiting.json()).toMatchObject({ code: 'waiting' });

    const one = await post(`/api/tasks/${b}/approvals`, { approvePlan: false });
    expect(one.statusCode).toBe(200);
    expect(one.json()).toMatchObject({ task: { id: b, approvePlan: false, approvePR: true }, changed: [b], skipped: [] });
    expect(ctx.audit.list({ taskId: b }).find((e) => e.type === 'approvals_changed')).toMatchObject({ actor: 'user', payload: { approvePlan: false, approvePR: true, previous: { approvePlan: true, approvePR: true } } });

    const all = await post(`/api/tasks/${c.id}/approvals`, { approvePlan: false, approvePR: false, children: true });
    expect(all.statusCode).toBe(200);
    expect(all.json()).toMatchObject({ task: { id: c.id, approvePlan: false, approvePR: false }, changed: [c.id, a, b, cc], skipped: [{ taskId: a, reason: 'waiting' }] });
    expect([flagsOf(a), flagsOf(b), flagsOf(cc)]).toEqual([
      [true, false],
      [false, false],
      [false, false],
    ]);
    expect((await boardEpic(c.id)).children.map((k: { approvePlan: boolean }) => k.approvePlan)).toEqual([true, false, false]);

    // the chain runs to the end with one approval: the plan `a` was already waiting for
    expect((await post(`/api/tasks/${a}/plan/approve`)).statusCode).toBe(200);
    await until(() => ctx.tasks.get(cc)!.state === 'PR_CREATED', 20_000);
    const done = await post(`/api/tasks/${cc}/approvals`, { approvePR: true });
    expect(done.statusCode).toBe(409);
    expect(done.json()).toMatchObject({ code: 'finished' });
  }, 30_000);

  it('B-107: the task view lists the sessions with their approvals; the epic control still works after the coordinator ended', async () => {
    const c = epic();
    const [a, b] = (await post(`/api/proposals/${split(c.id).id}/approve`, { approvals: { b: { pr: false } } })).json().createdTasks as [string, string, string];
    ctx.tasks.update(c.id, { state: 'STOPPED', endReason: 'coordinator_done' });
    // Off the board (it lists running coordinators only)…
    expect(await boardEpic(c.id)).toBeUndefined();
    // …but its page still has what the control needs.
    const view = (await getJson(`/api/tasks/${c.id}`)).task;
    expect(view.children.map((k: { approvePlan: boolean; approvePR: boolean }) => [k.approvePlan, k.approvePR])).toEqual([[true, true], [true, false], [true, true]]);
    const r = (await post(`/api/tasks/${c.id}/approvals`, { approvePR: false, children: true })).json();
    expect(r.changed).toHaveLength(3); // the coordinator, a and c (b was off already)
    expect(flagsOf(a)).toEqual([true, false]);
    expect(flagsOf(b)).toEqual([true, false]);
  });

  it('B-107: GET /api/audit/types counts the types the other filters leave; ?type= filters the list', async () => {
    const c = epic();
    const [a] = (await post(`/api/proposals/${split(c.id).id}/approve`)).json().createdTasks as [string];
    await post(`/api/tasks/${a}/approvals`, { approvePR: false });
    await post(`/api/tasks/${c.id}/approvals`, { approvePR: false, children: true });
    const all = (await getJson('/api/audit/types')).types as { type: string; count: number }[];
    expect(all.map((t) => t.type)).toEqual([...all.map((t) => t.type)].sort());
    expect(all.find((t) => t.type === 'approvals_changed')?.count).toBe(4); // a, then the coordinator and the two other sessions
    // Narrowed by session; a `type` in the query does not narrow the list of types.
    const ofA = (await getJson(`/api/audit/types?taskId=${a}&type=task_state`)).types as { type: string; count: number }[];
    expect(ofA.find((t) => t.type === 'approvals_changed')?.count).toBe(1);
    const page = await getJson('/api/audit?type=approvals_changed');
    expect(page.total).toBe(4);
    expect(page.events.every((e: { type: string; actor: string }) => e.type === 'approvals_changed' && e.actor === 'user')).toBe(true);
  });

  it('the stepper and the swimlane follow a change (approvals_changed is read like task_created)', () => {
    expect(reduceAuditEvent('approvals_changed', { approvePlan: false, approvePR: true, previous: {} })).toEqual({ approvePlan: false, approvePR: true });
    const ev = (type: string, payload: unknown) => ({ type, payload, ts: '2026-01-01T00:00:00.000Z' }) as Parameters<typeof buildSummary>[0][number];
    const stepOf = (events: Parameters<typeof buildSummary>[0]) => buildSummary(events).steps.find((s) => s.key === 'approval')?.status;
    const created = ev('task_created', { approvePlan: true, approvePR: false });
    expect(stepOf([created, ev('approvals_changed', { approvePlan: false, approvePR: false })])).toBe('skipped');
    expect(stepOf([created])).not.toBe('skipped');
  });
});

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}
