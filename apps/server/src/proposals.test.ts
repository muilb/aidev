/** B-063: coordinator proposals API. Proposals are created through the store (B-064 will have the real path). */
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

describe('coordinator proposals API (B-063)', () => {
  let tmp: string;
  let app: FastifyInstance;
  let ctx: AppContext;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-proposals-'));
    const repo = makeRepo(join(tmp, 'repo'));
    ({ app, ctx } = await buildApp({ env: { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp }, fakeMode: 'pass', fakeDelayMs: 0, webDist: null }));
    projectId = (await post('/api/projects', { path: repo })).json().project.id as string;
  });
  afterEach(async () => {
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  let projectId: string;
  const post = (url: string, payload?: unknown) => app.inject({ method: 'POST', url, payload: payload as object, headers: LOCAL });
  const getJson = async <T = any>(url: string): Promise<T> => (await app.inject({ method: 'GET', url })).json() as T;
  // The coordinator never runs; its children wait at the plan approval (inherited), so nothing touches git.
  const coordinator = () => ctx.tasks.create({ projectId, description: 'epic', kind: 'coordinator', approvePlan: true });
  const propose = (coordinatorTaskId: string, kind: 'split' | 'depends_on' | 'stack' | 'handoff' | 'brief', payload: unknown) => ctx.deps.proposals!.create({ coordinatorTaskId, kind, payload });

  it('lists proposals; approving a split creates the children with dependencies; the audit shows actor user; TaskView has children', async () => {
    const c = coordinator();
    const p = propose(c.id, 'split', {
      tasks: [
        { key: 'a', description: 'part A' },
        { key: 'b', description: 'part B', dependsOn: ['a'] },
        { key: 'c', description: 'part C', dependsOn: ['a', 'b'] },
      ],
    });
    propose(c.id, 'brief', { text: 'read me' });
    const listed = await getJson(`/api/tasks/${c.id}/proposals`);
    expect(listed.proposals.map((x: { id: number; status: string }) => [x.id, x.status])).toEqual([[p.id, 'open'], [p.id + 1, 'open']]);
    expect((await getJson(`/api/tasks/${c.id}/proposals?status=approved`)).proposals).toEqual([]);
    expect((await app.inject({ method: 'GET', url: `/api/tasks/${c.id}/proposals?status=zzz` })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/tasks/nope/proposals' })).statusCode).toBe(404);

    const r = await post(`/api/proposals/${p.id}/approve`);
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.proposal).toMatchObject({ id: p.id, status: 'approved' });
    expect(body.createdTasks).toHaveLength(3);
    const [a, b, cc] = body.createdTasks as string[];

    const view = (await getJson(`/api/tasks/${c.id}`)).task;
    expect(view).toMatchObject({ kind: 'coordinator', parentTaskId: null });
    expect(view.children.map((x: { id: string }) => x.id)).toEqual([a, b, cc]);
    const ta = (await getJson(`/api/tasks/${a}`)).task;
    const tc = (await getJson(`/api/tasks/${cc}`)).task;
    expect(ta).toMatchObject({ parentTaskId: c.id, kind: 'session', dependsOn: [] });
    expect(tc.dependsOn).toEqual([{ dependsOn: a, kind: 'after' }, { dependsOn: b, kind: 'after' }]);

    const audit = ctx.audit.list({ taskId: c.id }).filter((e) => e.type === 'proposal_decided');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: 'user', payload: { proposalId: p.id, kind: 'split', action: 'approve', createdTaskIds: [a, b, cc] } });
    expect(ctx.audit.list({ taskId: b }).some((e) => e.type === 'proposal_decided' && e.actor === 'user')).toBe(true);

    expect((await post(`/api/proposals/${p.id}/approve`)).json()).toMatchObject({ code: 'not_open' });
    expect((await post(`/api/proposals/${p.id}/approve`)).statusCode).toBe(409);
    expect((await post(`/api/proposals/${p.id}/reject`)).statusCode).toBe(409);
    for (const id of [a!, b!, cc!, c.id]) await post(`/api/tasks/${id}/stop`);
  });

  it('reject (with reason) creates nothing; unknown id 404', async () => {
    const c = coordinator();
    const p = propose(c.id, 'split', { tasks: [{ key: 'a', description: 'x' }] });
    const r = await post(`/api/proposals/${p.id}/reject`, { reason: 'not now' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ proposal: { status: 'rejected', decision: { reason: 'not now' } } });
    expect(r.json().createdTasks).toBeUndefined();
    expect((await getJson('/api/tasks')).tasks).toHaveLength(1);
    const ev = ctx.audit.list({ taskId: c.id }).find((e) => e.type === 'proposal_decided')!;
    expect(ev).toMatchObject({ actor: 'user', payload: { action: 'reject', reason: 'not now' } });
    expect((await post('/api/proposals/9999/approve')).statusCode).toBe(404);
    expect((await post('/api/proposals/abc/reject')).statusCode).toBe(404);
    expect((await post(`/api/proposals/${p.id}/reject`, { reason: 5 })).statusCode).toBe(400);
  });

  it('an invalid payload → 400 invalid_payload and the proposal is failed; nothing created', async () => {
    const c = coordinator();
    const p = propose(c.id, 'split', { tasks: [{ key: 'a', description: 'x', dependsOn: ['ghost'] }] });
    const r = await post(`/api/proposals/${p.id}/approve`);
    expect(r.statusCode).toBe(400);
    expect(r.json()).toMatchObject({ code: 'invalid_payload', error: expect.stringContaining('unknown key') });
    expect((await getJson(`/api/tasks/${c.id}/proposals`)).proposals[0]).toMatchObject({ status: 'failed' });
    expect((await getJson('/api/tasks')).tasks).toHaveLength(1);
    expect((await post(`/api/proposals/${p.id}/approve`)).statusCode).toBe(409);
  });

  it('depends_on / stack / brief / handoff', async () => {
    const c = coordinator();
    const x = ctx.tasks.create({ projectId, description: 'x' });
    const y = ctx.tasks.create({ projectId, description: 'y' });
    const dep = propose(c.id, 'depends_on', { taskId: y.id, dependsOn: x.id });
    expect((await post(`/api/proposals/${dep.id}/approve`)).statusCode).toBe(200);
    expect((await getJson(`/api/tasks/${y.id}`)).task.dependsOn).toEqual([{ dependsOn: x.id, kind: 'after' }]);
    const cyc = propose(c.id, 'depends_on', { taskId: x.id, dependsOn: y.id });
    const cr = await post(`/api/proposals/${cyc.id}/approve`);
    expect(cr.statusCode).toBe(400);
    expect(cr.json().code).toBe('cycle');

    const z = ctx.tasks.create({ projectId, description: 'z' });
    const st = propose(c.id, 'stack', { taskId: z.id, on: x.id });
    expect((await post(`/api/proposals/${st.id}/approve`)).statusCode).toBe(200);
    expect((await getJson(`/api/tasks/${z.id}`)).task.dependsOn).toEqual([{ dependsOn: x.id, kind: 'stack' }]);
    // a task that already ended its CREATED state cannot be stacked
    const started = ctx.tasks.create({ projectId, description: 'started' });
    ctx.tasks.update(started.id, { state: 'IMPLEMENTING' });
    const late = propose(c.id, 'stack', { taskId: started.id, on: x.id });
    const lr = await post(`/api/proposals/${late.id}/approve`);
    expect(lr.statusCode).toBe(409);
    expect(lr.json()).toMatchObject({ code: 'stack_started', hint: 'fork' });

    const br = propose(c.id, 'brief', { text: 'fyi' });
    expect((await post(`/api/proposals/${br.id}/approve`)).json().proposal.status).toBe('approved');
    const ho = propose(c.id, 'handoff', { anything: true });
    const hr = await post(`/api/proposals/${ho.id}/approve`);
    expect(hr.statusCode).toBe(409);
    expect(hr.json().code).toBe('unsupported');
    expect((await getJson(`/api/tasks/${c.id}/proposals?status=open`)).proposals.map((p: { id: number }) => p.id)).toEqual([cyc.id, late.id, ho.id]);
  });

  it('proposal_decided goes to the global SSE list events', async () => {
    const c = coordinator();
    const p = propose(c.id, 'brief', { text: 'x' });
    const seen: string[] = [];
    const off = ctx.orchestrator.subscribe((e) => seen.push(e.type));
    await post(`/api/proposals/${p.id}/approve`);
    off();
    expect(seen).toContain('proposal_decided');
  });
});
