import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { implementerProviderError } from '@aidev/core';
import { buildApp, type AppContext } from './app.js';
import { skillFs } from './skills.js';
import { isLocalRemote } from './workspace.js';

const LOCAL = { origin: 'http://localhost:5173' };
const SECRETS = {
  ANTHROPIC_API_KEY: 'sk-ant-SECRETVALUE-aaaa1111',
  OPENAI_API_KEY: 'sk-openai-SECRETVALUE-bbbb2222',
  TYPESAFE_API_KEY: 'ts-SECRETVALUE-cccc3333',
};

/** Read an SSE response until it ends or `stop` returns true; returns the parsed `data:` payloads. */
async function readSse(url: string, opts: { headers?: Record<string, string>; stop?: (e: { id: number; type: string }) => boolean } = {}) {
  const ctl = new AbortController();
  const res = await fetch(url, { headers: opts.headers, signal: ctl.signal });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const out: { id: number; type: string }[] = [];
  let ended = false;
  let endEvent = false;
  outer: for (;;) {
    const { value, done } = await reader.read();
    if (done) {
      ended = true;
      break;
    }
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const line = chunk.split('\n').find((l) => l.startsWith('data: '));
      // B-107: the server's own "this stream is complete" message; it is not an audit event
      if (chunk.split('\n').includes('event: end')) endEvent = true;
      else if (line) {
        const e = JSON.parse(line.slice(6));
        out.push(e);
        if (opts.stop?.(e)) break outer;
      }
    }
  }
  ctl.abort();
  return { events: out, ended, endEvent };
}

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
      env: { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp, ...SECRETS },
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

  it('B-031: skill approvals/agents/maxIterations fill in what the task body does not give', async () => {
    const projectId = await registerProject();
    const dir = join(tmp, 'home', 'skills', 'strict');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'skill.yaml'),
      'description: d\nimplementPrompt: i\nreviewCriteria: r\nmaxIterations: 2\napprovals: { plan: true, pr: true }\nagents:\n  reviewer: { model: rv-skill, effort: low }\n  implementer: { model: im-skill }\n',
    );
    const create = (extra: object) => post('/api/tasks', { projectId, description: 'x', ...extra });
    // Body omits approvals/agents: the explicitly chosen skill supplies them, with their source.
    const a = (await create({ skill: 'strict' })).json().task;
    expect(a).toMatchObject({ approvePlan: true, approvePR: true, maxIterations: null, effectiveMaxIterations: 2 });
    expect(a.effectiveAgents.reviewer).toMatchObject({ model: 'rv-skill', effort: 'low', source: { model: 'skill', effort: 'skill' } });
    expect(a.effectiveAgents.implementer).toMatchObject({ provider: 'claude', model: 'im-skill', source: { model: 'skill' } });
    // A field the client sent wins, even `false`; the reviewer model given by the task wins over the skill's, effort stays the skill's.
    const b = (await create({ skill: 'strict', approvePlan: false, maxIterations: 5, reviewer: { model: 'rv-task' } })).json().task;
    expect(b).toMatchObject({ approvePlan: false, approvePR: true, effectiveMaxIterations: 5 });
    expect(b.effectiveAgents.reviewer).toMatchObject({ model: 'rv-task', effort: 'low', source: { model: 'task', effort: 'skill' } });
    // `auto` skill is chosen at run time: approvals cannot come from it.
    const c = (await create({ skill: 'auto' })).json().task;
    expect(c).toMatchObject({ approvePlan: false, approvePR: false });
    expect(c.effectiveAgents.reviewer.source.model).toBe('default');
  });

  describe('B-058: task dependencies + cross-event decisions', () => {
    const del = (url: string) => app.inject({ method: 'DELETE', url, headers: LOCAL });
    const state = async (id: string) => (await getJson(`/api/tasks/${id}`)).task.state as string;
    const awaitingPr = (id: string) => until(async () => (await getJson(`/api/tasks/${id}`)).task.pendingApproval === 'pr');

    it('POST /api/tasks dependsOn: B waits (waitingOn) until A is PR_CREATED; deps API; cycle 400, unknown 400/404, stack on a started task 409', async () => {
      const projectId = await registerProject();
      const a = (await post('/api/tasks', { projectId, description: 'a', approvePR: true })).json().task;
      await awaitingPr(a.id);
      const rb = await post('/api/tasks', { projectId, description: 'b', dependsOn: [{ taskId: a.id, kind: 'after' }] });
      expect(rb.statusCode).toBe(201);
      const b = rb.json().task;
      expect(b).toMatchObject({ state: 'CREATED', queued: true, paused: false, dependsOn: [{ dependsOn: a.id, kind: 'after' }] });
      expect(b.waitingOn).toEqual([{ taskId: a.id, seq: a.seq, state: 'AWAITING_PR_APPROVAL', kind: 'after' }]);

      // Errors.
      const cyc = await post(`/api/tasks/${a.id}/deps`, { dependsOn: b.id });
      expect(cyc.statusCode).toBe(400);
      expect(cyc.json()).toMatchObject({ code: 'cycle' });
      expect((await post(`/api/tasks/${a.id}/deps`, { dependsOn: 'nope' })).json()).toMatchObject({ code: 'unknown_dependency' });
      expect((await post(`/api/tasks/nope/deps`, { dependsOn: a.id })).statusCode).toBe(404);
      expect((await post(`/api/tasks/${b.id}/deps`, { dependsOn: a.id, kind: 'later' })).statusCode).toBe(400);
      const bad = await post('/api/tasks', { projectId, description: 'c', dependsOn: [{ taskId: 'nope', kind: 'after' }] });
      expect(bad.statusCode).toBe(400);
      expect(bad.json()).toMatchObject({ code: 'unknown_dependency' });
      const stack = await post(`/api/tasks/${a.id}/deps`, { dependsOn: b.id, kind: 'stack' });
      expect(stack.statusCode).toBe(400); // cycle is checked first
      const c = (await post('/api/tasks', { projectId, description: 'c', dependsOn: [{ taskId: b.id, kind: 'after' }] })).json().task;
      const d = (await post('/api/tasks', { projectId, description: 'd', dependsOn: [{ taskId: b.id, kind: 'after' }] })).json().task;
      const started = await post(`/api/tasks/${a.id}/deps`, { dependsOn: d.id, kind: 'stack' });
      expect(started.statusCode).toBe(400); // d → b → a: cycle
      const e = (await post('/api/tasks', { projectId, description: 'e', approvePlan: true })).json().task;
      const st = await post(`/api/tasks/${a.id}/deps`, { dependsOn: e.id, kind: 'stack' });
      expect(st.statusCode).toBe(409);
      expect(st.json()).toMatchObject({ code: 'stack_started', hint: 'fork' });

      // Add / remove through the API.
      const added = await post(`/api/tasks/${c.id}/deps`, { dependsOn: a.id });
      expect(added.statusCode).toBe(200);
      expect(added.json().deps).toEqual([{ dependsOn: b.id, kind: 'after' }, { dependsOn: a.id, kind: 'after' }]);
      const removed = await del(`/api/tasks/${c.id}/deps/${b.id}`);
      expect(removed.json()).toMatchObject({ deps: [{ dependsOn: a.id, kind: 'after' }] });
      expect((await del(`/api/tasks/${c.id}/deps/${b.id}`)).json()).toMatchObject({ code: 'not_a_dependency' });
      expect((await del(`/api/tasks/${c.id}/deps/${b.id}`)).statusCode).toBe(404);
      const hist = (await getJson(`/api/tasks/${c.id}/history`)).events.map((x: any) => x.type);
      expect(hist.filter((t: string) => t === 'deps_changed')).toHaveLength(3);

      expect((await post(`/api/tasks/${a.id}/pr/approve`)).statusCode).toBe(200);
      await until(async () => (await state(b.id)) === 'PR_CREATED' && (await state(c.id)) === 'PR_CREATED' && (await state(d.id)) === 'PR_CREATED');
      expect((await getJson(`/api/tasks/${b.id}`)).task.waitingOn).toEqual([]);
      expect((await post(`/api/tasks/${b.id}/deps`, { dependsOn: a.id })).json()).toMatchObject({ code: 'already_finished' });
      await post(`/api/tasks/${e.id}/stop`);
    });

    it('GET /api/cross-events filters; decide ignore / sequence / errors', async () => {
      const projectId = await registerProject();
      const a = (await post('/api/tasks', { projectId, description: 'a' })).json().task;
      const b = (await post('/api/tasks', { projectId, description: 'b' })).json().task;
      await until(async () => (await state(a.id)) === 'PR_CREATED' && (await state(b.id)) === 'PR_CREATED');
      const store = ctx.deps.crossEvents!;
      const r1 = store.create({ kind: 'overlap', taskIds: [a.id, b.id], payload: { projectId, files: ['x.ts'] } });
      const r2 = store.create({ kind: 'handoff', taskIds: [b.id, 'zz'], payload: {} });
      expect((await getJson('/api/cross-events')).crossEvents.map((r: any) => r.id)).toEqual([r1.id, r2.id]);
      expect((await getJson('/api/cross-events?kind=overlap')).crossEvents.map((r: any) => r.id)).toEqual([r1.id]);
      expect((await getJson(`/api/cross-events?taskId=${a.id}`)).crossEvents.map((r: any) => r.id)).toEqual([r1.id]);
      expect((await app.inject({ method: 'GET', url: '/api/cross-events?status=bogus' })).statusCode).toBe(400);

      expect((await post(`/api/cross-events/${r1.id}/decide`, { action: 'merge' })).statusCode).toBe(400);
      expect((await post(`/api/cross-events/999/decide`, { action: 'ignore' })).statusCode).toBe(404);
      expect((await post(`/api/cross-events/abc/decide`, { action: 'ignore' })).statusCode).toBe(404);
      const ign = await post(`/api/cross-events/${r2.id}/decide`, { action: 'ignore' });
      expect(ign.statusCode).toBe(200);
      expect(ign.json().crossEvent).toMatchObject({ status: 'dismissed', decision: { action: 'ignore' } });
      const again = await post(`/api/cross-events/${r2.id}/decide`, { action: 'ignore' });
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ code: 'not_open' });
      expect((await post(`/api/cross-events/${r1.id}/decide`, { action: 'sequence', first: 'nope' })).json()).toMatchObject({ code: 'invalid_decision' });
      // Both finished: the sequence dependency is already met; a PR_CREATED task cannot get one → 409, row stays open.
      const seq = await post(`/api/cross-events/${r1.id}/decide`, { action: 'sequence', first: a.id });
      expect(seq.statusCode).toBe(409);
      expect(seq.json()).toMatchObject({ code: 'already_finished' });
      expect((await getJson('/api/cross-events?status=open')).crossEvents.map((r: any) => r.id)).toEqual([r1.id]);
    });

    it('B-060: decide approve / reject on a handoff (and approve on an overlap is invalid)', async () => {
      const projectId = await registerProject();
      const a = (await post('/api/tasks', { projectId, description: 'a' })).json().task;
      const b = (await post('/api/tasks', { projectId, description: 'b' })).json().task;
      await until(async () => (await state(a.id)) === 'PR_CREATED' && (await state(b.id)) === 'PR_CREATED');
      const store = ctx.deps.crossEvents!;
      const payload = { projectId, from: a.id, to: b.id, files: ['x.ts'], findings: [{ file: 'x.ts', line: 1, severity: 'major', message: 'm' }] };
      const h1 = store.create({ kind: 'handoff', taskIds: [a.id, b.id], payload });
      const h2 = store.create({ kind: 'handoff', taskIds: [a.id, b.id], payload });
      const ov = store.create({ kind: 'overlap', taskIds: [a.id, b.id], payload: { projectId, files: ['x.ts'] } });
      const ok = await post(`/api/cross-events/${h1.id}/decide`, { action: 'approve' });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().crossEvent).toMatchObject({ status: 'resolved', decision: { action: 'approve' } });
      const rej = await post(`/api/cross-events/${h2.id}/decide`, { action: 'reject' });
      expect(rej.json().crossEvent).toMatchObject({ status: 'dismissed', decision: { action: 'reject' } });
      expect((await post(`/api/cross-events/${h1.id}/decide`, { action: 'reject' })).json()).toMatchObject({ code: 'not_open' });
      expect((await post(`/api/cross-events/${ov.id}/decide`, { action: 'approve' })).json()).toMatchObject({ code: 'invalid_decision' });
      const types = (await getJson(`/api/tasks/${b.id}/history`)).events.map((x: any) => x.type);
      expect(types).toContain('cross_event_decided');
    });

    it('decide sequence on two running tasks: the later one pauses at its next step until the first is PR_CREATED', async () => {
      expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: { maxPerProject: 2 }, headers: LOCAL })).statusCode).toBe(200);
      const projectId = await registerProject();
      const a = (await post('/api/tasks', { projectId, description: 'a', approvePR: true })).json().task;
      await awaitingPr(a.id);
      const b = (await post('/api/tasks', { projectId, description: 'b', approvePlan: true })).json().task;
      await until(async () => (await getJson(`/api/tasks/${b.id}`)).task.pendingApproval === 'plan');
      const row = ctx.deps.crossEvents!.create({ kind: 'overlap', taskIds: [a.id, b.id], payload: { projectId, files: ['x.ts'] } });
      const r = await post(`/api/cross-events/${row.id}/decide`, { action: 'sequence' });
      expect(r.statusCode).toBe(200);
      expect(r.json().crossEvent).toMatchObject({ status: 'resolved', decision: { action: 'sequence', first: a.id, second: b.id, kind: 'after' } });
      expect((await post(`/api/tasks/${b.id}/plan/approve`)).statusCode).toBe(200);
      const paused = await until(async () => {
        const t = (await getJson(`/api/tasks/${b.id}`)).task;
        return t.paused ? t : undefined;
      });
      expect(paused.waitingOn).toEqual([{ taskId: a.id, seq: a.seq, state: 'AWAITING_PR_APPROVAL', kind: 'after' }]);
      expect((await post(`/api/tasks/${a.id}/pr/approve`)).statusCode).toBe(200);
      await until(async () => (await state(b.id)) === 'PR_CREATED');
      const types = (await getJson(`/api/tasks/${b.id}/history`)).events.map((x: any) => x.type);
      expect(types).toEqual(expect.arrayContaining(['deps_changed', 'cross_event_decided', 'task_paused', 'task_unpaused']));
    });
  });

  describe('B-054: flows', () => {
    const OVERRIDE = {
      name: 'mine',
      description: 'standard shape with a named g1 list',
      steps: [
        { id: 'plan', kind: 'plan' },
        { id: 'plan-gate', kind: 'gate', gates: ['plan'] },
        { id: 'implement', kind: 'implement' },
        { id: 'checks', kind: 'gate', gates: ['quick', 'integrity'], on_fail: 'implement' },
        { id: 'slow', kind: 'gate', stage: 'g2', gates: ['full'], on_fail: 'implement' },
        { id: 'review', kind: 'review', on_fail: 'implement' },
        { id: 'verdict', kind: 'gate', gates: ['verdict'], on_fail: 'implement' },
        { id: 'diff-size', kind: 'gate', gates: ['diff-size'], on_fail: 'implement' },
        { id: 'approve-pr', kind: 'approval', point: 'pr' },
        { id: 'pr', kind: 'pr' },
      ],
    };
    const BROKEN = 'name: broken\ndescription: x\nsteps:\n  - { id: pr, kind: pr }\n';
    const writeFlow = (name: string, text: string) => {
      mkdirSync(join(repo, '.aidev', 'flows'), { recursive: true });
      writeFileSync(join(repo, '.aidev', 'flows', `${name}.yaml`), text);
    };
    const done = (id: string) => until(async () => (await getJson(`/api/tasks/${id}`)).task.state === 'PR_CREATED');
    /** Commit everything in the repo (a session runs on the last commit, B-111). */
    const commitAll = (message: string) => {
      execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-q', '-m', message], { cwd: repo, stdio: 'ignore' });
    };

    it('B-111: a flow, its agents or a skill that is only in the working directory is refused at creation with "commit .aidev"; once committed it runs', async () => {
      const projectId = await registerProject();
      const mk = (extra: object) => post('/api/tasks', { projectId, description: 'x', ...extra });
      const yaml = (name: string, agent?: string) =>
        `name: ${name}\ndescription: project flow\nsteps:\n${OVERRIDE.steps.map((x) => `  - ${JSON.stringify(agent && x.kind === 'implement' ? { ...x, agent } : x)}`).join('\n')}\n`;
      const listed = async (name: string) => ((await getJson(`/api/flows?projectId=${projectId}`)).flows as { name: string; source: string; uncommitted?: string }[]).find((f) => f.name === name);

      // 1. The flow file itself is not committed: listed (so the form can show it) but flagged, and creation says what to do.
      writeFlow('mine', yaml('mine'));
      expect(await listed('mine')).toMatchObject({ source: 'project', uncommitted: 'new' });
      expect(await listed('standard')).not.toHaveProperty('uncommitted');
      const early = await mk({ flow: 'mine' });
      expect(early.statusCode).toBe(400);
      expect(early.json()).toEqual({ error: expect.stringMatching(/^flow "mine" is not committed yet: .*a session runs on the last commit\. Commit the \.aidev folder \(git add \.aidev, then git commit\) and create the session again\.$/), code: 'not_committed' });
      // An epic is checked the same way: its sessions would all fail otherwise.
      await app.inject({ method: 'PUT', url: '/api/settings', payload: { coordinatorEnabled: true }, headers: LOCAL });
      expect((await mk({ kind: 'coordinator', flow: 'mine' })).json()).toMatchObject({ code: 'not_committed' });
      expect((await getJson('/api/tasks')).tasks).toHaveLength(0);
      // The edited definition itself (flowOverride) travels with the session: it needs no commit.
      expect((await mk({ flowOverride: { ...OVERRIDE, name: 'mine' } })).statusCode).toBe(201);
      commitAll('flow');
      expect(await listed('mine')).not.toHaveProperty('uncommitted');
      const ok = await mk({ flow: 'mine' });
      expect(ok.statusCode).toBe(201);
      await done(ok.json().task.id);

      // 2. Edited after the commit: flagged `changed`, still accepted; the session runs the committed version.
      writeFlow('mine', yaml('mine').replace('project flow', 'edited'));
      expect(await listed('mine')).toMatchObject({ uncommitted: 'changed' });
      expect((await mk({ flow: 'mine' })).statusCode).toBe(201);
      // An edit that breaks the working copy is the existing error (nothing to do with commits).
      writeFlow('mine', BROKEN);
      expect((await mk({ flow: 'mine' })).json()).not.toHaveProperty('code');
      writeFlow('mine', yaml('mine'));

      // 3. The flow is committed but the agents.yaml it needs is not.
      writeFlow('agentic', yaml('agentic', 'ghost'));
      commitAll('agentic');
      writeFileSync(join(repo, '.aidev', 'agents.yaml'), 'agents:\n  ghost: { provider: claude, access: write }\n');
      expect(await getJson(`/api/agents?projectId=${projectId}`)).toMatchObject({ uncommitted: 'new' });
      const noAgents = await mk({ flow: 'agentic' });
      expect(noAgents.statusCode).toBe(400);
      expect(noAgents.json()).toMatchObject({ code: 'not_committed', error: expect.stringMatching(/agents that are not committed yet/) });
      commitAll('agents');
      expect(await getJson(`/api/agents?projectId=${projectId}`)).not.toHaveProperty('uncommitted');
      const withAgents = await mk({ flow: 'agentic' });
      expect(withAgents.statusCode).toBe(201);
      await done(withAgents.json().task.id);

      // 4. A project skill that is not committed (a global skill of that name would run instead, so that one is fine).
      const skillDir = (name: string) => join(repo, '.aidev', 'skills', name);
      for (const name of ['repo-only', 'fix-bug']) {
        mkdirSync(skillDir(name), { recursive: true });
        writeFileSync(join(skillDir(name), 'skill.yaml'), 'description: project skill\nimplementPrompt: i\nreviewCriteria: r\n');
      }
      const noSkill = await mk({ skill: 'repo-only' });
      expect(noSkill.statusCode).toBe(400);
      expect(noSkill.json()).toMatchObject({ code: 'not_committed', error: expect.stringMatching(/^skill "repo-only" is not committed yet/) });
      expect((await mk({ skill: 'fix-bug' })).statusCode).toBe(201);
      commitAll('skills');
      expect((await mk({ skill: 'repo-only' })).statusCode).toBe(201);
    });

    it('GET /api/flows lists built-in + project flows with step summaries, and the invalid files as errors', async () => {
      const projectId = await registerProject();
      writeFlow('mine', `name: mine\ndescription: project flow\nsteps:\n${OVERRIDE.steps.map((x) => `  - ${JSON.stringify(x)}`).join('\n')}\n`);
      writeFlow('broken', BROKEN);
      const plain = await getJson('/api/flows');
      expect(plain.flows.map((f: any) => [f.name, f.source])).toEqual([['bugfix', 'builtin'], ['docs', 'builtin'], ['quick', 'builtin'], ['standard', 'builtin']]);
      expect(plain.errors).toEqual([]);
      const r = await getJson(`/api/flows?projectId=${projectId}`);
      expect(r.flows.map((f: any) => [f.name, f.source])).toEqual([['bugfix', 'builtin'], ['docs', 'builtin'], ['mine', 'project'], ['quick', 'builtin'], ['standard', 'builtin']]);
      const std = r.flows.find((f: any) => f.name === 'standard');
      expect(std.description).toMatch(/SPEC/);
      expect(std.steps[0]).toEqual({ id: 'plan', kind: 'plan' });
      expect(std.steps.find((x: any) => x.id === 'g1')).toEqual({ id: 'g1', kind: 'gate', stage: 'g1', gates: ['quick', 'integrity'], on_fail: 'implement' });
      expect(std.steps.find((x: any) => x.id === 'approve-pr')).toEqual({ id: 'approve-pr', kind: 'approval', point: 'pr' });
      expect(r.errors.length).toBeGreaterThan(0);
      expect(r.errors[0]).toMatchObject({ file: expect.stringContaining('broken.yaml'), path: expect.any(String), message: expect.any(String) });
      expect((await app.inject({ method: 'GET', url: '/api/flows?projectId=nope' })).statusCode).toBe(404);
    });

    it('POST /api/tasks: no flow (standard, chosen at run time), a flow by name, a flow override', async () => {
      const projectId = await registerProject();
      const mk = (extra: object) => post('/api/tasks', { projectId, description: 'x', ...extra });
      const none = await mk({});
      expect(none.json().task).toMatchObject({ flow: 'standard', flowDef: null });
      await done(none.json().task.id);
      const named = await mk({ flow: 'standard' });
      expect(named.statusCode).toBe(201);
      expect(named.json().task).toMatchObject({ flow: 'standard' });
      await done(named.json().task.id);
      const over = await mk({ flowOverride: OVERRIDE });
      expect(over.statusCode).toBe(201);
      expect(over.json().task).toMatchObject({ flow: 'override' });
      expect(JSON.parse(over.json().task.flowDef)).toEqual(OVERRIDE);
      await done(over.json().task.id);
    });

    it('POST /api/tasks: unknown or broken flow, bad override, both fields, review none, unknown gate -> 400', async () => {
      const projectId = await registerProject();
      writeFlow('broken', BROKEN);
      const mk = (extra: object) => post('/api/tasks', { projectId, description: 'x', ...extra });
      const unknown = await mk({ flow: 'nope' });
      expect(unknown.statusCode).toBe(400);
      expect(unknown.json().issues[0].message).toMatch(/unknown flow "nope"/);
      const broken = await mk({ flow: 'broken' });
      expect(broken.statusCode).toBe(400);
      expect(broken.json().issues.length).toBeGreaterThan(0);
      const bad = await mk({ flowOverride: { ...OVERRIDE, steps: [{ id: 'pr', kind: 'pr' }, { id: 'x', kind: 'nope' }] } });
      expect(bad.statusCode).toBe(400);
      expect(bad.json()).toMatchObject({ error: expect.any(String), issues: expect.arrayContaining([expect.objectContaining({ path: expect.any(String), message: expect.any(String) })]) });
      const both = await mk({ flow: 'standard', flowOverride: OVERRIDE });
      expect(both.statusCode).toBe(400);
      expect(both.json().error).toMatch(/not both/);
      // `review: none` needs the Settings switch (D-121c).
      const noReview = { ...OVERRIDE, review: 'none', steps: OVERRIDE.steps.filter((x) => x.kind !== 'review') };
      expect((await mk({ flowOverride: noReview })).statusCode).toBe(400);
      // Gate names must be known: gates.yaml, built-ins, the skill's extra gates.
      const withGate = (name: string) => ({ ...OVERRIDE, steps: OVERRIDE.steps.map((x) => (x.id === 'checks' ? { ...x, gates: [name, 'integrity'] } : x)) });
      const strange = await mk({ flowOverride: withGate('lint-ghost') });
      expect(strange.statusCode).toBe(400);
      expect(strange.json().issues[0]).toMatchObject({ path: 'steps.3.gates.0', message: expect.stringMatching(/unknown gate "lint-ghost"/) });
      mkdirSync(join(repo, '.aidev'), { recursive: true });
      writeFileSync(join(repo, '.aidev', 'gates.yaml'), 'gates:\n  quick:\n    - { name: lint-ghost, run: "true" }\n');
      expect((await mk({ flowOverride: withGate('lint-ghost') })).statusCode).toBe(201);
    });

    it('POST /api/tasks: a step agent must be in the roster (Settings defaults, tester/builder, agents.yaml) -> else 400 (B-066)', async () => {
      const projectId = await registerProject();
      const mk = (extra: object) => post('/api/tasks', { projectId, description: 'x', ...extra });
      const withAgent = (agent: string) => ({ ...OVERRIDE, steps: OVERRIDE.steps.map((x) => (x.kind === 'implement' ? { ...x, agent } : x)) });
      const ghost = await mk({ flowOverride: withAgent('ghost') });
      expect(ghost.statusCode).toBe(400);
      expect(ghost.json()).toMatchObject({ error: expect.stringMatching(/agents/), issues: [expect.objectContaining({ path: expect.stringMatching(/^steps\.\d+\.agent$/), message: expect.stringMatching(/unknown agent "ghost"/) })] });
      const slug = await mk({ flowOverride: withAgent('Not A Slug') });
      expect(slug.statusCode).toBe(400);
      expect(slug.json().issues[0].path).toMatch(/agent$/);
      for (const known of ['implementer', 'builder']) {
        const ok = await mk({ flowOverride: withAgent(known) });
        expect(ok.statusCode).toBe(201);
        await done(ok.json().task.id);
      }
      mkdirSync(join(repo, '.aidev'), { recursive: true });
      writeFileSync(join(repo, '.aidev', 'agents.yaml'), 'agents:\n  ghost: { provider: claude, access: write }\n');
      // B-111 (D-182): the run reads the roster of the last commit, where ghost is not yet. This used to be accepted and the
      // session then failed at its first step (config_error); now creation says that only a commit is missing.
      const early = await mk({ flowOverride: withAgent('ghost') });
      expect(early.statusCode).toBe(400);
      expect(early.json()).toMatchObject({ code: 'not_committed', error: expect.stringMatching(/agents that are not committed yet.*Commit the \.aidev folder/), issues: [expect.objectContaining({ message: expect.stringMatching(/unknown agent "ghost"/) })] });
      commitAll('agents');
      const now = await mk({ flowOverride: withAgent('ghost') });
      expect(now.statusCode).toBe(201);
      await done(now.json().task.id);
      expect((await getJson(`/api/tasks/${now.json().task.id}`)).task.endReason).not.toBe('config_error');
      // An edit that is not committed does not count either way: the committed roster (with ghost) is the one that runs.
      writeFileSync(join(repo, '.aidev', 'agents.yaml'), 'agents:\n  ghost: { provider: nope, access: write }\n');
      expect((await mk({ flowOverride: withAgent('ghost') })).statusCode).toBe(201);
      commitAll('broken agents');
      const broken = await mk({ flowOverride: withAgent('ghost') });
      expect(broken.statusCode).toBe(400);
      expect(broken.json()).not.toHaveProperty('code');
      expect(broken.json().issues[0]).toMatchObject({ path: 'agents.ghost.provider' });
      // A broken agents.yaml only matters to a flow that names agents.
      expect((await mk({ flowOverride: OVERRIDE })).statusCode).toBe(201);
      // Fixed in the working directory but not committed: the message says a commit is what is missing.
      writeFileSync(join(repo, '.aidev', 'agents.yaml'), 'agents:\n  ghost: { provider: claude, access: write }\n');
      expect((await mk({ flowOverride: withAgent('ghost') })).json()).toMatchObject({ code: 'not_committed', error: expect.stringMatching(/committed version of \.aidev\/agents\.yaml is not valid/) });
      writeFileSync(join(repo, '.aidev', 'agents.yaml'), 'agents: {}\n');
      commitAll('empty agents');
      // The built-in bugfix flow names tester/builder: accepted by name.
      expect((await mk({ flow: 'bugfix' })).statusCode).toBe(201);
    });

    it('allowFlowsWithoutReview is a boolean Settings switch (default off)', async () => {
      expect((await getJson('/api/settings')).allowFlowsWithoutReview).toBe(false);
      expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: { allowFlowsWithoutReview: 'yes' }, headers: LOCAL })).statusCode).toBe(400);
      const on = await app.inject({ method: 'PUT', url: '/api/settings', payload: { allowFlowsWithoutReview: true }, headers: LOCAL });
      expect(on.json().allowFlowsWithoutReview).toBe(true);
      expect((await getJson('/api/settings')).allowFlowsWithoutReview).toBe(true);
    });

    it('B-056: GET /api/flows/:name returns the full definition, source and yaml', async () => {
      const projectId = await registerProject();
      writeFlow('mine', `name: mine\ndescription: project flow\nsteps:\n${OVERRIDE.steps.map((x) => `  - ${JSON.stringify(x)}`).join('\n')}\n`);
      const std = await getJson('/api/flows/standard');
      expect(std.source).toBe('builtin');
      expect(std.yaml).toMatch(/name: standard/);
      expect(std.flow.steps.find((x: any) => x.id === 'g1')).toEqual({ id: 'g1', kind: 'gate', stage: 'g1', gates: ['quick', 'integrity'], on_fail: 'implement' });
      expect(std.flow.source).toBeUndefined();
      expect((await app.inject({ method: 'GET', url: '/api/flows/mine' })).statusCode).toBe(404);
      const mine = await getJson(`/api/flows/mine?projectId=${projectId}`);
      expect(mine).toMatchObject({ source: 'project', flow: { name: 'mine', steps: OVERRIDE.steps } });
      expect((await app.inject({ method: 'GET', url: '/api/flows/standard?projectId=nope' })).statusCode).toBe(404);
    });

    it('B-056: POST /api/flows writes ~/.aidev/flows atomically; 409 on a taken name; 400 with issues; review none needs the switch', async () => {
      const dir = join(tmp, 'home', 'flows');
      const custom = { ...OVERRIDE, name: 'custom' };
      const ok = await post('/api/flows', { flow: custom });
      expect(ok.statusCode).toBe(201);
      expect(ok.json()).toMatchObject({ source: 'global', flow: { name: 'custom' } });
      expect(readdirSync(dir)).toEqual(['custom.yaml']); // no tmp file left behind
      expect((await post('/api/flows', { flow: custom })).statusCode).toBe(409);
      expect((await getJson('/api/flows')).flows.map((f: any) => [f.name, f.source])).toEqual([['bugfix', 'builtin'], ['custom', 'global'], ['docs', 'builtin'], ['quick', 'builtin'], ['standard', 'builtin']]);
      // YAML text is kept verbatim (comments survive).
      const text = '# mine\n' + readFileSync(join(dir, 'custom.yaml'), 'utf8').replace('name: "custom"', 'name: "custom2"').replace('"name": "custom"', '"name": "custom2"');
      const y = await post('/api/flows', { yaml: text });
      expect(y.statusCode).toBe(201);
      expect(readFileSync(join(dir, 'custom2.yaml'), 'utf8').startsWith('# mine')).toBe(true);
      // Invalid: field issues, nothing written.
      const bad = await post('/api/flows', { flow: { ...custom, name: 'bad', steps: [{ id: 'pr', kind: 'pr' }] } });
      expect(bad.statusCode).toBe(400);
      expect(bad.json()).toMatchObject({ error: expect.any(String), issues: expect.arrayContaining([expect.objectContaining({ path: expect.any(String), message: expect.any(String) })]) });
      expect(existsSync(join(dir, 'bad.yaml'))).toBe(false);
      expect((await post('/api/flows', { yaml: 'a: [' })).statusCode).toBe(400);
      expect((await post('/api/flows', {})).statusCode).toBe(400);
      expect((await post('/api/flows', { flow: custom, yaml: 'x' })).statusCode).toBe(400);
      const noReview = { ...custom, name: 'norev', review: 'none', steps: custom.steps.filter((x) => x.kind !== 'review' && x.id !== 'verdict') };
      expect((await post('/api/flows', { flow: noReview })).statusCode).toBe(400);
      await app.inject({ method: 'PUT', url: '/api/settings', payload: { allowFlowsWithoutReview: true }, headers: LOCAL });
      expect((await post('/api/flows', { flow: noReview })).statusCode).toBe(201);
    });

    it('a skill defaultFlow is shown by the skill API and must be a slug', async () => {
      const dir = join(tmp, 'home', 'skills', 'quicky');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'skill.yaml'), 'description: d\nimplementPrompt: i\nreviewCriteria: r\ndefaultFlow: quick\n');
      expect((await getJson('/api/skills/quicky')).skill.defaultFlow).toBe('quick');
      const bad = await post('/api/skills', { name: 'bad-flow', description: 'd', implementPrompt: 'i', reviewCriteria: 'r', defaultFlow: 'Not A Slug' });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().issues[0]).toMatchObject({ field: 'defaultFlow' });
    });

    it('B-055: summary and task list steps follow the task flow (standard keeps the six)', async () => {
      const projectId = await registerProject();
      const quickShape = {
        name: 'quickish',
        description: 'implement, g1, review, verdict, pr',
        steps: [
          { id: 'implement', kind: 'implement' },
          { id: 'g1', kind: 'gate', stage: 'g1', gates: ['quick', 'integrity'], on_fail: 'implement' },
          { id: 'review', kind: 'review', on_fail: 'implement' },
          { id: 'verdict', kind: 'gate', gates: ['verdict'], on_fail: 'implement' },
          { id: 'approve-pr', kind: 'approval', point: 'pr' },
          { id: 'pr', kind: 'pr' },
        ],
      };
      const keys = (steps: { key: string }[]) => steps.map((s) => s.key);
      const std = await post('/api/tasks', { projectId, description: 'x' });
      const stdId = std.json().task.id as string;
      await done(stdId);
      expect(keys((await getJson(`/api/tasks/${stdId}/summary`)).steps)).toEqual(['plan', 'approval', 'implement', 'gates', 'review', 'pr']);
      // An override is parsed from the task itself.
      const over = await post('/api/tasks', { projectId, description: 'x', flowOverride: quickShape });
      expect(over.statusCode).toBe(201);
      const overId = over.json().task.id as string;
      expect(keys((await getJson(`/api/tasks/${overId}/summary`)).steps)).toEqual(['implement', 'gates', 'review', 'pr']);
      expect(keys((await getJson(`/api/tasks/${overId}`)).task.steps)).toEqual(['implement', 'gates', 'review', 'pr']);
      expect(keys((await getJson('/api/tasks')).tasks.find((t: any) => t.id === overId).steps)).toEqual(['implement', 'gates', 'review', 'pr']);
      // A named flow of the project: it must be committed (B-111), because the session reads the last commit.
      writeFlow('quickish', `name: quickish\ndescription: d\nsteps:\n${quickShape.steps.map((x) => `  - ${JSON.stringify(x)}`).join('\n')}\n`);
      commitAll('quickish');
      const named = await post('/api/tasks', { projectId, description: 'x', flow: 'quickish' });
      expect(named.statusCode).toBe(201);
      expect(keys((await getJson(`/api/tasks/${named.json().task.id}/summary`)).steps)).toEqual(['implement', 'gates', 'review', 'pr']);
    });
  });

  it('B-032: GET /api/skills?projectId= merges the repo working-directory skills over the global ones', async () => {
    const projectId = await registerProject();
    const dir = join(repo, '.aidev', 'skills', 'fix-bug');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'skill.yaml'), 'description: project fix\nimplementPrompt: i\nreviewCriteria: r\n');
    const other = join(repo, '.aidev', 'skills', 'repo-only');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'skill.yaml'), 'description: only here\nimplementPrompt: i\nreviewCriteria: r\ndraft: true\n');
    const plain = (await getJson('/api/skills')).skills as { name: string; source: string; kind: string; description: string }[];
    expect(plain.map((s) => [s.name, s.source, s.kind])).toEqual([['fix-bug', 'global', 'built-in'], ['implement-feature', 'global', 'built-in']]);
    const merged = (await getJson(`/api/skills?projectId=${projectId}`)).skills as typeof plain;
    expect(merged.map((s) => [s.name, s.source, s.kind])).toEqual([['fix-bug', 'project', 'custom'], ['implement-feature', 'global', 'built-in'], ['repo-only', 'project', 'draft']]);
    expect(merged[0]!.description).toBe('project fix');
    expect((await app.inject({ method: 'GET', url: '/api/skills?projectId=nope' })).statusCode).toBe(404);
    // an explicit project-only skill is accepted when creating a task, once it is committed (B-111: a session reads the last commit)
    expect((await post('/api/tasks', { projectId, description: 'x', skill: 'repo-only' })).json()).toMatchObject({ code: 'not_committed' });
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-q', '-m', 'skills'], { cwd: repo, stdio: 'ignore' });
    expect((await post('/api/tasks', { projectId, description: 'x', skill: 'repo-only' })).statusCode).toBe(201);
  });

  it('B-007: task implementer/reviewer are stored, validated and reported as effectiveAgents', async () => {
    const projectId = await registerProject();
    const put = (payload: unknown) => app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: payload as object });
    const create = (extra: object) => post('/api/tasks', { projectId, description: 'x', ...extra });

    // Bad input: unknown provider, non-Claude implementer (B-006 message), bad effort.
    expect((await create({ reviewer: { provider: 'gemini' } })).statusCode).toBe(400);
    const codexImpl = await create({ implementer: { provider: 'codex' } });
    expect(codexImpl.statusCode).toBe(400);
    expect(codexImpl.json().error ?? codexImpl.body).toContain(implementerProviderError('codex'));
    expect((await create({ reviewer: { provider: 'codex', effort: 'bogus' } })).statusCode).toBe(400);

    // Case 1: nothing saved, nothing chosen -> defaults (reviewer codex from the built-in).
    const r1 = await create({});
    expect(r1.statusCode).toBe(201);
    expect(r1.json().task.effectiveAgents).toEqual({
      implementer: { provider: 'claude', model: null, effort: null, source: { provider: 'default', model: 'default', effort: 'default' } },
      reviewer: { provider: 'codex', model: null, effort: null, source: { provider: 'default', model: 'default', effort: 'default' } },
    });

    // Case 2: task values win and are readable via GET.
    const r2 = await create({ implementer: { model: 'claude-x', effort: 'high' }, reviewer: { provider: 'codex', model: 'gpt-5.4', effort: 'low' } });
    expect(r2.statusCode).toBe(201);
    const id2 = r2.json().task.id as string;
    const t2 = (await getJson(`/api/tasks/${id2}`)).task;
    expect(t2.reviewerModel).toBe('gpt-5.4');
    expect(t2.effectiveAgents.reviewer).toEqual({ provider: 'codex', model: 'gpt-5.4', effort: 'low', source: { provider: 'task', model: 'task', effort: 'task' } });
    expect(t2.effectiveAgents.implementer).toMatchObject({ provider: 'claude', model: 'claude-x', effort: 'high', source: { provider: 'default', model: 'task', effort: 'task' } });

    // Case 3: Settings default fills in only when its provider matches the effective one.
    expect((await put({ defaultReviewer: { provider: 'codex', model: 'gpt-5-codex', effort: 'medium' }, defaultImplementer: { provider: 'claude', model: 'claude-def' } })).statusCode).toBe(200);
    const r3 = (await create({ reviewer: { model: 'gpt-5.4' } })).json().task.effectiveAgents;
    expect(r3.reviewer).toEqual({ provider: 'codex', model: 'gpt-5.4', effort: 'medium', source: { provider: 'settings', model: 'task', effort: 'settings' } });
    expect(r3.implementer).toMatchObject({ model: 'claude-def', source: { model: 'settings' } });
    const r4 = (await create({ reviewer: { provider: 'claude' } })).json().task.effectiveAgents;
    expect(r4.reviewer).toEqual({ provider: 'claude', model: null, effort: null, source: { provider: 'task', model: 'default', effort: 'default' } });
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
    const base = `http://127.0.0.1:${addr.port}/api/tasks/${id}/events`;
    const read = async (headers: Record<string, string> = {}, query = '') => {
      const r = await readSse(base + query, { headers });
      // the server ends the stream by itself once the task is finished, and says so (B-107: `event: end`)
      expect(r.ended).toBe(true);
      expect(r.endEvent).toBe(true);
      return r.events;
    };
    const full = await read();
    expect(full.map((e) => e.id)).toEqual(ids);
    const half = ids[Math.floor(ids.length / 2)]!;
    const rest = await read({ 'last-event-id': String(half) });
    expect(rest.map((e) => e.id)).toEqual(ids.filter((i) => i > half));
    const viaQuery = await read({}, `?since=${half}`);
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

  it('summary: waiting for plan approval, then all steps done with usage matching task_finished', async () => {
    const projectId = await registerProject();
    expect((await app.inject({ method: 'GET', url: '/api/tasks/nope/summary' })).statusCode).toBe(404);
    const id = (await post('/api/tasks', { projectId, description: 'Add a hello file', approvePlan: true })).json().task.id as string;
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.pendingApproval === 'plan');
    const waiting = await getJson(`/api/tasks/${id}/summary`);
    expect(waiting.state).toBe('AWAITING_PLAN_APPROVAL');
    expect(Object.fromEntries(waiting.steps.map((s: { key: string; status: string }) => [s.key, s.status]))).toMatchObject({
      plan: 'done',
      approval: 'waiting',
      implement: 'pending',
      pr: 'pending',
    });
    expect((await post(`/api/tasks/${id}/plan/approve`)).statusCode).toBe(200);
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.state === 'PR_CREATED');
    const s = await getJson(`/api/tasks/${id}/summary`);
    expect(s.steps.map((x: { status: string }) => x.status)).toEqual(['done', 'done', 'done', 'done', 'done', 'done']);
    const history = (await getJson(`/api/tasks/${id}/history`)).events as { type: string; data: any }[];
    const usage = history.find((e) => e.type === 'task_finished')!.data.usage;
    expect(s.tokens.byRole).toEqual(usage);
    // byTurn sums to the same totals as task_finished.usage
    const sumTurns = (role: string, k: 'inputTokens' | 'outputTokens') =>
      s.tokens.byTurn.filter((t: { role: string }) => t.role === role).reduce((a: number, t: any) => a + t[k], 0);
    expect(sumTurns('implementer', 'inputTokens')).toBe(usage.implementer.inputTokens);
    expect(sumTurns('reviewer', 'outputTokens')).toBe(usage.reviewer.outputTokens);
    expect(s.diff.files).toBeGreaterThan(0);
    expect(s.diff.additions).toBeGreaterThan(0);
    expect(s.iterations).toBe(1);
  });

  it('harness gate stats: real run counts, hand-built flaky and never-failed gates', async () => {
    const projectId = await registerProject();
    expect((await app.inject({ method: 'GET', url: '/api/harness/gates?projectId=nope' })).statusCode).toBe(404);
    const id = (await post('/api/tasks', { projectId, description: 'Add a hello file' })).json().task.id as string;
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.state === 'PR_CREATED');
    const real = await getJson(`/api/harness/gates?projectId=${projectId}`);
    expect(real.minRuns).toBe(20);
    expect(real.gates.length).toBeGreaterThan(0);
    for (const g of real.gates) expect(g).toMatchObject({ projectId, flaky: false, neverFailed: false });
    expect(real.gates.find((g: { gate: string }) => g.gate === 'integrity')?.runs).toBeGreaterThan(0);

    const gr = (gate: string, status: string, n = 1) => ({
      stage: 'g1',
      iteration: 9,
      attempt: n,
      results: [{ gate, status, summary: '', findings: [], scriptHash: 'h1', durationMs: 100 * n }],
    });
    ctx.audit.append({ taskId: id, actor: 'system', type: 'commit', payload: { iteration: 9, sha: 'abc123' } });
    ctx.audit.append({ taskId: id, actor: 'gate', type: 'gate_results', payload: gr('flakygate', 'pass') });
    ctx.audit.append({ taskId: id, actor: 'gate', type: 'gate_results', payload: gr('flakygate', 'fail', 2) });
    for (let i = 0; i < 20; i++) ctx.audit.append({ taskId: id, actor: 'gate', type: 'gate_results', payload: gr('steadygate', 'pass') });
    const s = await getJson(`/api/harness/gates?projectId=${projectId}`);
    const flaky = s.gates.find((g: { gate: string }) => g.gate === 'flakygate');
    expect(flaky).toMatchObject({ runs: 2, pass: 1, fail: 1, flaky: true, flakyCount: 1, neverFailed: false, avgDurationMs: 150, recent: ['pass', 'fail'] });
    expect(s.gates.find((g: { gate: string }) => g.gate === 'steadygate')).toMatchObject({ runs: 20, neverFailed: true, flaky: false });
    expect((await getJson(`/api/harness/gates?minRuns=21`)).gates.find((g: { gate: string }) => g.gate === 'steadygate').neverFailed).toBe(false);
  });

  it('gate self-test API: no_fixtures, ok, failed, 404', async () => {
    const projectId = await registerProject();
    const url = (name: string) => `/api/projects/${projectId}/gates/${name}/test`;
    expect((await post('/api/projects/nope/gates/g/test')).statusCode).toBe(404);
    expect((await post(url('g'))).statusCode).toBe(404); // no gates.yaml => gate not defined
    mkdirSync(join(repo, '.aidev/gates/fixtures/g/pass'), { recursive: true });
    mkdirSync(join(repo, '.aidev/gates/fixtures/g/fail'), { recursive: true });
    writeFileSync(join(repo, '.aidev/gates.yaml'), 'gates:\n  quick:\n    - name: g\n      run: node .aidev/gates/g.cjs\n    - name: h\n      run: node .aidev/gates/g.cjs\n');
    writeFileSync(join(repo, '.aidev/gates/g.cjs'), "process.exit(require('fs').existsSync('bad.txt')?1:0)");
    writeFileSync(join(repo, '.aidev/gates/fixtures/g/fail/bad.txt'), 'x');
    writeFileSync(join(repo, '.aidev/gates/fixtures/g/pass/good.txt'), 'x');
    const ok = (await post(url('g'))).json();
    expect(ok).toMatchObject({ gate: 'g', status: 'ok', missing: [] });
    expect(ok.cases.map((c: { kind: string; ok: boolean }) => [c.kind, c.ok])).toEqual([['pass', true], ['fail', true]]);
    expect((await post(url('h'))).json()).toMatchObject({ gate: 'h', status: 'no_fixtures', cases: [] });
    rmSync(join(repo, '.aidev/gates/fixtures/g/fail/bad.txt'));
    writeFileSync(join(repo, '.aidev/gates/fixtures/g/fail/other.txt'), 'x');
    expect((await post(url('g'))).json()).toMatchObject({ status: 'failed' });
  });

  it('B-065: GET /api/agents = settings defaults ∪ project agents.yaml; invalid file → 422 with issues', async () => {
    const projectId = await registerProject();
    expect((await app.inject({ method: 'GET', url: '/api/agents?projectId=nope' })).statusCode).toBe(404);
    const base = await getJson('/api/agents');
    // B-070: the built-in flow agents (D-149) are listed too, below Settings defaults and files.
    expect(base.agents.map((a: any) => [a.name, a.provider, a.access, a.source])).toEqual([
      ['tester', 'claude', 'write', 'default'],
      ['builder', 'claude', 'write', 'default'],
      ['implementer', 'claude', 'write', 'default'],
      ['reviewer', ctx.reviewer === 'fake' ? 'codex' : ctx.reviewer, 'read', 'default'],
    ]);
    expect((await getJson(`/api/agents?projectId=${projectId}`)).agents).toHaveLength(4);

    mkdirSync(join(repo, '.aidev'), { recursive: true });
    writeFileSync(join(repo, '.aidev/agents.yaml'), 'agents:\n  tester: { provider: claude, access: write, allow_write: ["tests/**"] }\n  reviewer: { provider: claude, model: opus, access: read }\n');
    const withFile = await getJson(`/api/agents?projectId=${projectId}`);
    const by = Object.fromEntries(withFile.agents.map((a: any) => [a.name, a]));
    expect(Object.keys(by).sort()).toEqual(['builder', 'implementer', 'reviewer', 'tester']);
    expect(by.builder.source).toBe('default');
    expect(by.tester).toMatchObject({ source: 'project', allow_write: ['tests/**'] });
    expect(by.reviewer).toMatchObject({ source: 'project', provider: 'claude', model: 'opus' });
    expect((await getJson('/api/agents')).agents).toHaveLength(4); // no projectId → file ignored

    writeFileSync(join(repo, '.aidev/agents.yaml'), 'agents:\n  a: { provider: gemini, access: read }\n  b: { provider: codex, access: write }\n');
    const bad = await app.inject({ method: 'GET', url: `/api/agents?projectId=${projectId}` });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().issues.map((i: any) => i.path).sort()).toEqual(['agents.a.provider', 'agents.b.access']);
    expect(bad.json().error).toContain('agents.yaml');
  });

  it('B-047b: GET /api/projects/:id/gates lists gates.yaml (kind, stage, fixtures, hash); 404 / empty / 422', async () => {
    const projectId = await registerProject();
    const url = `/api/projects/${projectId}/gates`;
    expect((await app.inject({ method: 'GET', url: '/api/projects/nope/gates' })).statusCode).toBe(404);
    expect(await getJson(url)).toEqual({ gates: [] }); // no gates.yaml
    mkdirSync(join(repo, '.aidev/gates/fixtures/lint/pass'), { recursive: true });
    writeFileSync(
      join(repo, '.aidev/gates.yaml'),
      [
        'gates:',
        '  quick:',
        '    - name: lint',
        '      run: .aidev/gates/lint.cjs',
        '      runtime: node',
        '    - name: scope',
        '      use: builtin/scope',
        '      with: { allow_write: ["src/**"] }',
        '  full:',
        '    - name: lint',
        '      run: node somewhere-else.cjs',
        '    - name: slow',
        '      run: echo hi',
        '',
      ].join('\n'),
    );
    writeFileSync(join(repo, '.aidev/gates/lint.cjs'), 'process.exit(0)');
    const r = await getJson(url);
    expect(r.gates.map((g: { name: string }) => g.name)).toEqual(['lint', 'scope', 'slow']); // `lint` in quick and full: listed once
    expect(r.gates[0]).toMatchObject({ name: 'lint', stage: 'g1', kind: 'script', run: '.aidev/gates/lint.cjs', runtime: 'node', hasFixtures: { pass: true, fail: false } });
    expect(r.gates[1]).toMatchObject({ name: 'scope', stage: 'g1', kind: 'builtin', use: 'builtin/scope', hasFixtures: { pass: false, fail: false } });
    expect(r.gates[1].run).toBeUndefined();
    expect(r.gates[2]).toMatchObject({ name: 'slow', stage: 'g2', kind: 'script', runtime: 'shell', hasFixtures: { pass: false, fail: false } });
    for (const g of r.gates) expect(g.scriptHash).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(join(repo, '.aidev/gates/lint.cjs'), 'process.exit(1)');
    expect((await getJson(url)).gates[0].scriptHash).not.toBe(r.gates[0].scriptHash); // hash covers the script content
    writeFileSync(join(repo, '.aidev/gates.yaml'), 'gates: [');
    const bad = await app.inject({ method: 'GET', url, headers: LOCAL });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error).toContain('.aidev/gates.yaml');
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
    // localhost on an unrelated port is another local app, not ours
    for (const origin of ['http://localhost:9999', 'http://127.0.0.1:80', 'http://[::1]:3000', 'file://', 'null']) {
      expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: { defaultMaxIterations: 3 }, headers: { origin } })).statusCode).toBe(403);
    }
    expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: { defaultMaxIterations: 3 }, headers: { origin: 'http://[::1]:5173' } })).statusCode).toBe(200);
    // reads from other origins carry no state change; a foreign Host is refused (DNS rebinding)
    expect((await app.inject({ method: 'GET', url: '/api/meta', headers: { host: 'evil.example' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/meta', headers: { origin: 'https://evil.example' } })).statusCode).toBe(200);
  });

  it('agent defaults: round-trip, trimming, empty = unset, validation (B-002)', async () => {
    const s0 = await getJson('/api/settings');
    expect(s0.defaultImplementer).toEqual({ provider: 'claude' });
    expect(s0.defaultReviewer).toEqual({ provider: 'codex' });
    const put = async (payload: unknown) => app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: payload as object });
    const r = await put({ defaultReviewer: { provider: 'codex', model: ' gpt-5-codex ', effort: 'high' }, defaultImplementer: { provider: 'claude', model: 'claude-opus-4-1', effort: 'xhigh' } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ defaultReviewer: { provider: 'codex', model: 'gpt-5-codex', effort: 'high' }, defaultImplementer: { provider: 'claude', model: 'claude-opus-4-1', effort: 'xhigh' } });
    expect((await getJson('/api/settings')).defaultReviewer).toEqual({ provider: 'codex', model: 'gpt-5-codex', effort: 'high' });
    expect(ctx.settings.get().defaultMaxIterations).toBe(5);
    // empty strings clear model/effort
    const cleared = await put({ defaultReviewer: { provider: 'codex', model: '', effort: '  ' } });
    expect(cleared.json().defaultReviewer).toEqual({ provider: 'codex' });
    // validation
    expect((await put({ defaultReviewer: { provider: 'gemini' } })).statusCode).toBe(400);
    expect((await put({ defaultReviewer: 'codex' })).statusCode).toBe(400);
    expect((await put({ defaultImplementer: { provider: 'claude', effort: 'ultra' } })).statusCode).toBe(400);
    expect((await put({ defaultReviewer: { provider: 'codex', effort: 'ultra' } })).statusCode).toBe(200);
    expect((await put({ defaultReviewer: { provider: 'codex', model: 'a b' } })).statusCode).toBe(400);
    expect((await put({ defaultReviewer: { provider: 'codex', model: 'x'.repeat(201) } })).statusCode).toBe(400);
    expect((await put({ defaultReviewer: { provider: 'codex', model: 5 } })).statusCode).toBe(400);
  });

  it('GET /api/models: catalog ∪ enabledModels ∪ defaults; free-form models round-trip (B-008)', async () => {
    const put = async (payload: unknown) => app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: payload as object });
    type Row = { provider: string; model: string; enabled: boolean; source: string; status: string; checkedAt: string | null };
    const list = async () => (await getJson('/api/models')) as Row[];
    expect((await getJson('/api/settings')).enabledModels).toEqual([]);
    const base = await list();
    expect(base.length).toBeGreaterThan(0);
    expect(base.every((r) => r.status === 'unchecked' && r.checkedAt === null && !r.enabled && r.source === 'catalog')).toBe(true);
    expect(base.some((r) => r.provider === 'claude') && base.some((r) => r.provider === 'codex')).toBe(true);
    const cat = base[0]!;
    // user-added model, plus enabling a catalog one (duplicates and spacing are normalised)
    const r = await put({ enabledModels: [{ provider: 'codex', model: ' my-private-model ' }, { provider: 'codex', model: 'my-private-model' }, { provider: cat.provider, model: cat.model }] });
    expect(r.statusCode).toBe(200);
    expect(r.json().enabledModels).toEqual([{ provider: 'codex', model: 'my-private-model' }, { provider: cat.provider, model: cat.model }]);
    let rows = await list();
    expect(rows.find((x) => x.model === 'my-private-model')).toEqual({ provider: 'codex', model: 'my-private-model', enabled: true, source: 'custom', status: 'unchecked', checkedAt: null });
    expect(rows.find((x) => x.model === cat.model)).toMatchObject({ enabled: true, source: 'catalog' });
    expect(rows.filter((x) => x.model === cat.model)).toHaveLength(1);
    // a default model outside the catalog and enabledModels still shows up, enabled
    await put({ defaultReviewer: { provider: 'codex', model: 'only-a-default' } });
    rows = await list();
    expect(rows.find((x) => x.model === 'only-a-default')).toMatchObject({ provider: 'codex', enabled: true, source: 'default' });
    // removing from enabledModels removes the custom row again
    await put({ enabledModels: [] });
    rows = await list();
    expect(rows.some((x) => x.model === 'my-private-model')).toBe(false);
    // validation
    for (const bad of ['x', [{ provider: 'gemini', model: 'm' }], [{ provider: 'codex' }], [{ provider: 'codex', model: 'a b' }], [{ provider: 'codex', model: 5 }]]) {
      expect((await put({ enabledModels: bad })).statusCode).toBe(400);
    }
    expect((await put({ enabledModels: Array.from({ length: 201 }, (_, i) => ({ provider: 'codex', model: `m${i}` })) })).statusCode).toBe(400);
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
    expect((await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { denylist: ['a'.repeat(201)] } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { denylist: Array.from({ length: 101 }, (_, i) => `x${i}`) } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { denylist: Array.from({ length: 100 }, (_, i) => `x${i}`) } })).statusCode).toBe(200);
    await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { denylist: ['a', 'b'] } });
    expect(ctx.settings.get().denylist).toHaveLength(2);
    const auth = await getJson('/api/auth-status');
    expect(['ok', 'missing', 'unknown']).toContain(auth.claude.status);
    expect(auth.codex.provider).toBe('codex');
  });

  it('never exposes API key values (D-11)', async () => {
    const projectId = await registerProject();
    const id = (await post('/api/tasks', { projectId, description: 'x' })).json().task.id as string;
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.state === 'PR_CREATED');
    const urls = [
      '/api/meta', '/api/projects', '/api/skills', '/api/tasks', `/api/tasks/${id}`, `/api/tasks/${id}/history`, `/api/tasks/${id}/diff`,
      '/api/settings', '/api/auth-status', '/api/audit?limit=500', '/api/audit/export', '/api/audit/verify',
    ];
    for (const url of urls) {
      const body = (await app.inject({ method: 'GET', url })).body;
      for (const v of Object.values(SECRETS)) expect(body, url).not.toContain(v);
    }
    const settings = await getJson('/api/settings');
    expect(settings.apiKeys.every((k: { present: boolean }) => k.present)).toBe(true);
    const auth = await getJson('/api/auth-status');
    expect(auth.claude.status).toBe('ok');
    expect(auth.claude.detail).not.toContain('SECRETVALUE');
  });

  it('streams live events after replay, in order and without duplicates; the server ends the stream', async () => {
    const projectId = await registerProject();
    const id = (await post('/api/tasks', { projectId, description: 'live', approvePlan: true })).json().task.id as string;
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.pendingApproval === 'plan');
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    let approved = false;
    const promise = readSse(`http://127.0.0.1:${port}/api/tasks/${id}/events`, {
      stop: (e) => {
        // after the replay of everything so far, approve; the rest must arrive live
        if (e.type === 'awaiting_approval' && !approved) {
          approved = true;
          void post(`/api/tasks/${id}/plan/approve`);
        }
        return false;
      },
    });
    const { events, ended, endEvent } = await promise;
    expect(ended).toBe(true);
    expect(endEvent).toBe(true);
    const ids = events.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort((a, b) => a - b)).toEqual(ids);
    const types = events.map((e) => e.type);
    expect(types.indexOf('awaiting_approval')).toBeLessThan(types.indexOf('approval'));
    expect(types.at(-1)).toBe('task_finished');
    const history = (await getJson(`/api/tasks/${id}/history`)).events as { id: number }[];
    expect(ids).toEqual(history.map((e) => e.id));
  });

  it('closes quickly while SSE connections are open', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const ctl = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: ctl.signal });
    await res.body!.getReader().read();
    const t0 = Date.now();
    await app.close();
    expect(Date.now() - t0).toBeLessThan(3000);
    ctl.abort();
  });

  it('fake scenarios replay identically for every task', async () => {
    const fresh = await buildApp({ env: { AIDEV_HOME: join(tmp, 'home2'), PATH: process.env.PATH, HOME: tmp }, fakeMode: 'fix-then-pass', fakeDelayMs: 0, webDist: null });
    try {
      const p = (await fresh.app.inject({ method: 'POST', url: '/api/projects', payload: { path: repo }, headers: LOCAL })).json().project.id as string;
      for (let n = 0; n < 2; n++) {
        const id = (await fresh.app.inject({ method: 'POST', url: '/api/tasks', payload: { projectId: p, description: `t${n}` }, headers: LOCAL })).json().task.id as string;
        const task = await until(async () => {
          const t = fresh.ctx.tasks.get(id)!;
          return t.state === 'PR_CREATED' || t.state === 'FAILED' ? t : undefined;
        });
        expect(task.state).toBe('PR_CREATED');
        expect(task.iteration).toBe(2);
      }
    } finally {
      await fresh.ctx.orchestrator.whenIdle();
      await fresh.app.close();
    }
  });

  it('fake mode: no gh, fallback decider, no push to network remotes, push to local bare remotes', async () => {
    const projectId = await registerProject();
    // network remote: push must be skipped
    execFileSync('git', ['remote', 'add', 'origin', 'https://example.invalid/acme/app.git'], { cwd: repo });
    const a = (await post('/api/tasks', { projectId, description: 'net' })).json().task.id as string;
    const ta = await until(async () => (ctx.tasks.get(a)!.state === 'PR_CREATED' ? ctx.tasks.get(a) : undefined));
    expect(ta.prKind).toBe('compare');
    expect(ta.prUrl).toMatch(/^file:\/\//);
    // local bare remote: pushed
    const bare = join(tmp, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', bare]);
    execFileSync('git', ['remote', 'set-url', 'origin', bare], { cwd: repo });
    const b = (await post('/api/tasks', { projectId, description: 'local' })).json().task.id as string;
    const tb = await until(async () => (ctx.tasks.get(b)!.state === 'PR_CREATED' ? ctx.tasks.get(b) : undefined));
    expect(tb.prKind).toBe('compare');
    expect(execFileSync('git', ['branch', '--list', `aidev/${b}`], { cwd: bare }).toString()).toContain(`aidev/${b}`);
    const events = (await getJson(`/api/tasks/${b}/history`)).events as { type: string; data: any }[];
    expect(events.find((e) => e.type === 'pr_created')!.data.pr.kind).toBe('compare');
  });

  it('classifies local and network git remotes', () => {
    for (const u of ['/srv/git/x.git', '../x.git', 'C:\\repos\\x.git', 'file:///srv/x.git', 'relative/x.git']) expect(isLocalRemote(u), u).toBe(true);
    for (const u of ['https://github.com/a/b.git', 'git@github.com:a/b.git', 'ssh://git@host/a/b', 'git://host/x', 'host:path/x.git', '']) expect(isLocalRemote(u), u).toBe(false);
  });

  it('warns when .aidev/ has uncommitted changes (and records it in the audit log)', async () => {
    const projectId = await registerProject();
    const clean = await post('/api/tasks', { projectId, description: 'clean' });
    expect(clean.json().warnings).toEqual([]);
    await until(async () => (await getJson(`/api/tasks/${clean.json().task.id}`)).task.state === 'PR_CREATED');
    mkdirSync(join(repo, '.aidev'));
    writeFileSync(join(repo, '.aidev', 'gates.yaml'), 'gates:\n  quick: []\n');
    const dirty = await post('/api/tasks', { projectId, description: 'dirty' });
    const body = dirty.json();
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0]).toContain('uncommitted');
    const history = (await getJson(`/api/tasks/${body.task.id}/history`)).events as { type: string; data: { warnings?: string[] } }[];
    expect(history[0]!.type).toBe('task_created');
    expect(history[1]).toMatchObject({ type: 'task_warning', data: { warnings: body.warnings } });
    // committed .aidev/ gives no warning
    await until(async () => (await getJson(`/api/tasks/${body.task.id}`)).task.state === 'PR_CREATED');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'gates'], { cwd: repo });
    expect((await post('/api/tasks', { projectId, description: 'committed' })).json().warnings).toEqual([]);
  });

  it('B-026: scheduler settings (defaults, validation, applied live), GET /api/slots, slots_changed on /api/events', async () => {
    expect(await getJson('/api/settings')).toMatchObject({ maxParallel: 2, maxPerProject: 1, providerConcurrency: {} });
    expect(await getJson('/api/slots')).toEqual({ running: 0, max: 2, queued: 0, waiting: 0 });
    const put = (payload: unknown) => app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: payload as object });
    for (const bad of [{ maxParallel: 0 }, { maxParallel: 17 }, { maxPerProject: 1.5 }, { providerConcurrency: { claude: 0 } }, { providerConcurrency: { 'Bad Id': 1 } }, { providerConcurrency: [] }]) {
      expect((await put(bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    const ok = await put({ maxParallel: 3, maxPerProject: 2, providerConcurrency: { claude: 1, codex: null } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ maxParallel: 3, maxPerProject: 2, providerConcurrency: { claude: 1 } });
    expect(ctx.settings.get()).toMatchObject({ maxParallel: 3, maxPerProject: 2, providerConcurrency: { claude: 1 } });
    expect(await getJson('/api/slots')).toEqual({ running: 0, max: 3, queued: 0, waiting: 0 });

    const projectId = await registerProject();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const { events } = await readSse(`http://127.0.0.1:${port}/api/events`, {
      stop: (e) => {
        if (e.type === 'hello') void post('/api/tasks', { projectId, description: 'slots' });
        return e.type === 'slots_changed';
      },
    });
    expect(events.at(-1)).toEqual({ type: 'slots_changed', running: 1, max: 3, queued: 0, waiting: 0 });
    await until(async () => (await getJson('/api/slots')).running === 0);
  });
  it('B-061: GET /api/board lists the active sessions with their step, open cross events, locks and the harness log', async () => {
    expect((await app.inject({ method: 'PUT', url: '/api/settings', headers: LOCAL, payload: { maxParallel: 2, maxPerProject: 2 } })).statusCode).toBe(200);
    const projectId = await registerProject();
    expect(await getJson(`/api/board?projectId=${projectId}`)).toMatchObject({ slots: { running: 0, max: 2, queued: 0, waiting: 0 }, sessions: [], events: [], locks: [], harnessLog: [] });

    const ids: string[] = [];
    for (const d of ['first', 'second']) ids.push((await post('/api/tasks', { projectId, description: d, approvePlan: true })).json().task.id as string);
    await until(async () => (await getJson(`/api/board?projectId=${projectId}`)).sessions.every((s: { pendingApproval?: string }) => s.pendingApproval === 'plan') && ids.length === 2);
    const board = await getJson(`/api/board?projectId=${projectId}`);
    expect(board.sessions).toHaveLength(2);
    expect(board.sessions.map((s: { taskId: string }) => s.taskId)).toEqual(ids);
    expect(board.sessions[0]).toMatchObject({ projectId, description: 'first', flow: 'standard', currentStep: 'approval', pendingApproval: 'plan', queued: false });
    // B-104: the plan waiting for approval comes with the session; nothing has ended yet
    expect(typeof board.sessions[0].plan).toBe('string');
    expect(board.sessions[0].plan.length).toBeGreaterThan(0);
    expect(board.finished).toEqual([]);
    expect(board.sessions[0].steps.map((s: { key: string }) => s.key)).toEqual(['plan', 'approval', 'implement', 'gates', 'review', 'pr']);
    expect(board.sessions[0].agents).toMatchObject({ implementer: { provider: 'claude' }, reviewer: { provider: expect.any(String) } });
    expect(board.locks).toEqual([]);
    expect(board.events).toEqual([]);
    expect(board.harnessLog.map((e: { type: string }) => e.type)).toContain('awaiting_approval');
    expect(board.harnessLog.length).toBeLessThanOrEqual(50);
    // another project sees nothing
    expect((await getJson('/api/board?projectId=nope')).sessions).toEqual([]);

    // an open overlap shows up under `events`; a resolved one does not
    const row = ctx.deps.crossEvents!.create({ kind: 'overlap', taskIds: ids, payload: { projectId, files: ['api.ts'] } });
    const done = ctx.deps.crossEvents!.create({ kind: 'overlap', taskIds: ids, payload: { projectId, files: ['b.ts'] }, status: 'resolved' });
    expect(done.status).toBe('resolved');
    const withEvent = await getJson(`/api/board?projectId=${projectId}`);
    expect(withEvent.events).toEqual([{ id: row.id, kind: 'overlap', taskIds: [...ids].sort(), payload: { projectId, files: ['api.ts'] }, createdAt: row.createdAt, source: 'harness_detected' }]);

    for (const id of ids) await post(`/api/tasks/${id}/stop`);
    await until(async () => (await getJson(`/api/board?projectId=${projectId}`)).sessions.length === 0);
    // B-104: the stopped sessions stay on the board as finished ones (no epic: for 24 hours), by #seq
    const after = await getJson(`/api/board?projectId=${projectId}`);
    expect(after.finished.map((f: { taskId: string }) => f.taskId)).toEqual(ids);
    expect(after.finished[0]).toMatchObject({ finished: true, projectId, description: 'first', state: 'STOPPED', flow: 'standard', prUrl: null });
    expect(after.finished[0].epic).toBeUndefined();
  });

  it('B-102 (D-176): POST /api/tasks/:id/pr/request-changes sends the change back; the task returns to the PR approval', async () => {
    const projectId = await registerProject();
    const id = (await post('/api/tasks', { projectId, description: 'change me', approvePR: true })).json().task.id as string;
    expect((await post(`/api/tasks/${id}/pr/request-changes`, { comment: 'too early' })).statusCode).toBe(409);
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.pendingApproval === 'pr');
    expect((await post(`/api/tasks/${id}/pr/request-changes`, { comment: '  ' })).statusCode).toBe(400);
    expect((await post(`/api/tasks/${id}/pr/request-changes`, { comment: 'rename the file' })).statusCode).toBe(200);
    await until(async () => {
      const t = (await getJson(`/api/tasks/${id}`)).task;
      return t.pendingApproval === 'pr' && t.iteration === 2;
    });
    const approvals = ctx.audit.list({ taskId: id, types: ['approval'] }).map((e) => e.payload);
    expect(approvals).toMatchObject([{ kind: 'pr', approved: false, changes: true, comment: 'rename the file' }]);
    expect((await post(`/api/tasks/${id}/pr/approve`)).statusCode).toBe(200);
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.state === 'PR_CREATED');
  });

  it('B-102: POST /api/tasks/:id/ask answers at the plan approval and leaves the task as it was', async () => {
    const projectId = await registerProject();
    const id = (await post('/api/tasks', { projectId, description: 'ask me', approvePlan: true })).json().task.id as string;
    // not waiting yet / unknown task / empty question
    expect((await post('/api/tasks/nope/ask', { question: 'x' })).statusCode).toBe(404);
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.pendingApproval === 'plan');
    expect((await post(`/api/tasks/${id}/ask`, { question: '   ' })).statusCode).toBe(400);
    expect((await getJson(`/api/tasks/${id}/asks`)).asks).toEqual([]);
    const before = (await getJson(`/api/tasks/${id}`)).task;

    const res = await post(`/api/tasks/${id}/ask`, { question: 'Why this plan?' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, askId: 1 });
    expect(res.json().answer).toContain('Why this plan?');
    expect(res.json().asks).toMatchObject([{ askId: 1, kind: 'plan', question: 'Why this plan?', answer: res.json().answer }]);
    expect((await getJson(`/api/tasks/${id}/asks`)).asks).toHaveLength(1);
    const after = (await getJson(`/api/tasks/${id}`)).task;
    expect(after).toMatchObject({ state: 'AWAITING_PLAN_APPROVAL', pendingApproval: 'plan', plan: before.plan, iteration: before.iteration });
    // the board's swimlane data does not take the answering turn for a step
    const board = await getJson(`/api/board?projectId=${projectId}`);
    expect(board.sessions[0].audit.some((e: { type: string; data: { phase?: string } }) => e.type === 'agent_prompt' && e.data.phase === 'ask')).toBe(false);

    await post(`/api/tasks/${id}/stop`);
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.state === 'STOPPED');
    // D-173: a stopped session can still be asked about; the questions start a new thread and the session stays stopped
    const late = await post(`/api/tasks/${id}/ask`, { question: 'Why did it stop?' });
    expect(late.statusCode).toBe(200);
    expect(late.json().asks).toMatchObject([{ askId: 1, kind: 'ended', question: 'Why did it stop?' }]);
    expect((await getJson(`/api/tasks/${id}`)).task).toMatchObject({ state: 'STOPPED', endReason: 'user_stop' });
  });

  it('B-107: a question to an ended session is announced on /api/events; its task stream sends the turn, then `end`', async () => {
    const projectId = await registerProject();
    const id = (await post('/api/tasks', { projectId, description: 'ask after stop', approvePlan: true })).json().task.id as string;
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.pendingApproval === 'plan');
    await post(`/api/tasks/${id}/stop`);
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.state === 'STOPPED');
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;

    // the stream of the stopped task: complete after task_finished
    const before = await readSse(`${base}/api/tasks/${id}/events`);
    expect(before).toMatchObject({ ended: true, endEvent: true });
    expect(before.events.at(-1)!.type).toBe('task_finished');
    const lastId = before.events.at(-1)!.id;

    // what the session page does: it watches the global stream, and on a message for this task it reconnects from the
    // last event it has. The question is such a message.
    const global = readSse(`${base}/api/events`, { stop: (e) => e.type === 'agent_question' });
    const asked = post(`/api/tasks/${id}/ask`, { question: 'Why did it stop?' });
    const seen = (await global).events as unknown as { type: string; taskId?: string }[];
    expect(seen.at(-1)).toEqual({ type: 'agent_question', taskId: id });
    const turn = await readSse(`${base}/api/tasks/${id}/events?since=${lastId}`);
    expect((await asked).statusCode).toBe(200);
    // the whole answering turn arrives (question, prompt, usage, answer), then the server says the stream is complete
    expect(turn).toMatchObject({ ended: true, endEvent: true });
    const types = turn.events.map((e) => e.type);
    expect(types[0]).toBe('agent_question');
    expect(types).toContain('agent_prompt');
    expect(types.at(-1)).toBe('agent_answer');
    expect(turn.events.every((e) => e.id > lastId)).toBe(true);
    // and a reload replays everything up to the answer, then ends
    const reload = await readSse(`${base}/api/tasks/${id}/events`);
    expect(reload).toMatchObject({ ended: true, endEvent: true });
    expect(reload.events.at(-1)!.type).toBe('agent_answer');
    expect((await getJson(`/api/tasks/${id}`)).task.state).toBe('STOPPED');
  });

  it('B-107: an answer at an approval does not end the task stream', async () => {
    const projectId = await registerProject();
    const id = (await post('/api/tasks', { projectId, description: 'ask while waiting', approvePlan: true })).json().task.id as string;
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.pendingApproval === 'plan');
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    let step = 0;
    const { events, endEvent } = await readSse(`${base}/api/tasks/${id}/events`, {
      stop: (e) => {
        if (e.type === 'awaiting_approval' && step === 0) {
          step = 1;
          void post(`/api/tasks/${id}/ask`, { question: 'Why this plan?' });
        }
        // the stream is still open after the answer: the approval and the rest of the run arrive on it
        if (e.type === 'agent_answer' && step === 1) {
          step = 2;
          void post(`/api/tasks/${id}/plan/approve`);
        }
        return false;
      },
    });
    const types = events.map((e) => e.type);
    expect(types.indexOf('agent_answer')).toBeLessThan(types.indexOf('approval'));
    expect(types.at(-1)).toBe('task_finished');
    expect(endEvent).toBe(true);
  });

  describe('B-033: skills CRUD', () => {
    const put = (url: string, payload: unknown) => app.inject({ method: 'PUT', url, payload: payload as object, headers: LOCAL });
    const del = (url: string) => app.inject({ method: 'DELETE', url, headers: LOCAL });
    const skillsDirOf = () => join(tmp, 'home', 'skills');
    const registerProject = async (): Promise<string> => (await post('/api/projects', { path: repo })).json().project.id as string;
    const body = (extra: object = {}) => ({ description: 'd', implementPrompt: 'impl\nline 2', reviewCriteria: 'rev', ...extra });

    it('POST then GET return the same content; the list shows it', async () => {
      const full = body({ whenToUse: 'w', outputFormat: 'o', maxIterations: 4, approvals: { pr: true }, agents: { reviewer: { provider: 'codex', effort: 'high' } }, tools: { writeAllow: ['docs/**'] }, extraGates: [{ name: 'lint', run: 'npm run lint' }] });
      const r = await post('/api/skills', { name: 'my-skill', ...full });
      expect(r.statusCode).toBe(201);
      const got = await getJson('/api/skills/my-skill');
      expect(got.skill).toMatchObject({ name: 'my-skill', source: 'global', kind: 'custom', ...full });
      expect(r.json().skill).toEqual(got.skill);
      expect(got.yaml).toContain('implementPrompt');
      expect(got.warnings).toEqual([]);
      expect((await getJson('/api/skills')).skills.map((s: { name: string }) => s.name)).toContain('my-skill');
      // the file on disk is a loadable skill.yaml and no tmp file stays
      expect(readdirSync(join(skillsDirOf(), 'my-skill'))).toEqual(['skill.yaml']);
      // a GET result can be PUT back (name/source/kind ignored); kind draft -> draft: true
      const back = await put('/api/skills/my-skill', { ...got.skill, kind: 'draft' });
      expect(back.statusCode).toBe(200);
      expect(back.json().skill.kind).toBe('draft');
      expect(readFileSync(join(skillsDirOf(), 'my-skill', 'skill.yaml'), 'utf8')).toContain('draft: true');
    });

    it('POST/PUT accept {yaml}; a taken name is 409; yaml and fields cannot be mixed', async () => {
      const yaml = 'description: from yaml\nimplementPrompt: i\nreviewCriteria: r\n';
      expect((await post('/api/skills', { name: 'y1', yaml })).statusCode).toBe(201);
      expect((await getJson('/api/skills/y1')).skill.description).toBe('from yaml');
      const dup = await post('/api/skills', { name: 'y1', ...body() });
      expect(dup.statusCode).toBe(409);
      expect((await getJson('/api/skills/y1')).skill.description).toBe('from yaml');
      expect((await put('/api/skills/y1', { yaml: yaml.replace('from yaml', 'edited') })).statusCode).toBe(200);
      expect((await getJson('/api/skills/y1')).skill.description).toBe('edited');
      const mixed = await post('/api/skills', { name: 'y2', yaml, description: 'x' });
      expect(mixed.statusCode).toBe(400);
      const syntax = await post('/api/skills', { name: 'y2', yaml: 'description: [unclosed\n' });
      expect(syntax.statusCode).toBe(400);
      expect(syntax.json().issues).toEqual([{ field: 'yaml', message: expect.stringContaining('invalid YAML') }]);
      expect(existsSync(join(skillsDirOf(), 'y2'))).toBe(false);
    });

    it('PUT with a wrong schema is 400 with the field path and changes nothing', async () => {
      await post('/api/skills', { name: 'keep', ...body() });
      const before = readFileSync(join(skillsDirOf(), 'keep', 'skill.yaml'), 'utf8');
      const r = await put('/api/skills/keep', body({ agents: { reviewer: { effort: 'nope' } }, maxIterations: 99, bogus: 1 }));
      expect(r.statusCode).toBe(400);
      const fields = (r.json().issues as { field: string; message: string }[]).map((i) => i.field).sort();
      expect(fields).toEqual(['agents.reviewer.effort', 'bogus', 'maxIterations']);
      expect(readFileSync(join(skillsDirOf(), 'keep', 'skill.yaml'), 'utf8')).toBe(before);
      const missing = await put('/api/skills/keep', { description: 'd' });
      expect((missing.json().issues as { field: string }[]).map((i) => i.field).sort()).toEqual(['implementPrompt', 'reviewCriteria']);
      // body name differing from the URL
      expect((await put('/api/skills/keep', { name: 'other', ...body() })).statusCode).toBe(400);
    });

    it('rejects names outside [a-z0-9-] (path traversal) with 400', async () => {
      for (const name of ['../x', '..', 'a/b', 'A', 'a.b', '', 'x'.repeat(65)]) {
        const r = await post('/api/skills', { name, ...body() });
        expect(r.statusCode, name).toBe(400);
        expect(r.json().issues[0].field).toBe('name');
      }
      expect((await put('/api/skills/..%2Fx', body())).statusCode).toBe(400);
      expect((await del('/api/skills/..%2Fx')).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: '/api/skills/..%2Fx' })).statusCode).toBe(400);
      expect(existsSync(join(tmp, 'home', 'x'))).toBe(false);
      expect((await put('/api/skills/nope', body())).statusCode).toBe(404);
      expect((await del('/api/skills/nope')).statusCode).toBe(404);
    });

    it('a skill that only exists in the project is read-only: PUT/DELETE -> 409', async () => {
      const projectId = await registerProject();
      const dir = join(repo, '.aidev', 'skills', 'proj-only');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'skill.yaml'), 'description: p\nimplementPrompt: i\nreviewCriteria: r\n');
      const put409 = await put(`/api/skills/proj-only?projectId=${projectId}`, body());
      expect(put409.statusCode).toBe(409);
      expect(put409.json().error).toContain('only exists in the project');
      expect((await del(`/api/skills/proj-only?projectId=${projectId}`)).statusCode).toBe(409);
      expect(existsSync(join(dir, 'skill.yaml'))).toBe(true);
      // reading it works and says where it came from
      expect((await getJson(`/api/skills/proj-only?projectId=${projectId}`)).skill).toMatchObject({ source: 'project', description: 'p' });
      expect((await app.inject({ method: 'GET', url: '/api/skills/proj-only' })).statusCode).toBe(404);
    });

    it('a failure half way through a save leaves the old file and no tmp file', async () => {
      await post('/api/skills', { name: 'atomic', ...body({ description: 'old' }) });
      const file = join(skillsDirOf(), 'atomic', 'skill.yaml');
      const before = readFileSync(file, 'utf8');
      const { writeTemp, rename } = skillFs;
      try {
        // 1) the tmp file is written only partly, then the write fails
        skillFs.writeTemp = async (path, data) => {
          writeFileSync(path, data.slice(0, 10));
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        };
        expect((await put('/api/skills/atomic', body({ description: 'new' }))).statusCode).toBe(500);
        expect(readFileSync(file, 'utf8')).toBe(before);
        expect(readdirSync(join(skillsDirOf(), 'atomic'))).toEqual(['skill.yaml']);
        skillFs.writeTemp = writeTemp;
        // 2) the rename fails
        skillFs.rename = async () => {
          throw Object.assign(new Error('boom'), { code: 'EIO' });
        };
        expect((await put('/api/skills/atomic', body({ description: 'new' }))).statusCode).toBe(500);
        expect(readFileSync(file, 'utf8')).toBe(before);
        expect(readdirSync(join(skillsDirOf(), 'atomic'))).toEqual(['skill.yaml']);
        // 3) a failed create does not leave an empty/broken skill directory
        expect((await post('/api/skills', { name: 'fresh', ...body() })).statusCode).toBe(500);
        expect(existsSync(join(skillsDirOf(), 'fresh'))).toBe(false);
        // 4) EPERM (Windows overwrite) is retried
        let calls = 0;
        skillFs.rename = async (a, b) => {
          if (++calls < 3) throw Object.assign(new Error('locked'), { code: 'EPERM' });
          return rename(a, b);
        };
        expect((await put('/api/skills/atomic', body({ description: 'retried' }))).statusCode).toBe(200);
        expect(calls).toBe(3);
        expect((await getJson('/api/skills/atomic')).skill.description).toBe('retried');
      } finally {
        skillFs.writeTemp = writeTemp;
        skillFs.rename = rename;
      }
    });

    it('DELETE removes a built-in for real and it is not seeded again (D-34, Q9a)', async () => {
      expect((await getJson('/api/skills')).skills.find((s: { name: string }) => s.name === 'fix-bug').kind).toBe('built-in');
      expect((await del('/api/skills/fix-bug')).statusCode).toBe(204);
      expect(existsSync(join(skillsDirOf(), 'fix-bug'))).toBe(false);
      expect((await getJson('/api/skills')).skills.map((s: { name: string }) => s.name)).toEqual(['implement-feature']);
      expect(JSON.parse(readFileSync(join(skillsDirOf(), '.seeded.json'), 'utf8'))).toContain('fix-bug');
      expect((await app.inject({ method: 'GET', url: '/api/skills/fix-bug' })).statusCode).toBe(404);
      // editing a built-in turns it into custom
      expect((await put('/api/skills/implement-feature', body())).json().skill.kind).toBe('custom');
    });
  });

  describe('B-034: skill dry-run and stats', () => {
    it('dry-run returns the final plan/implement/review prompts of the skill without running anything', async () => {
      await post('/api/skills', { name: 'strict', description: 'd', implementPrompt: 'IMPL-RULES-X', reviewCriteria: 'REVIEW-RULES-Y', outputFormat: 'FORMAT-Z' });
      const r = await post('/api/skills/strict/dry-run', { taskDescription: 'add a button' });
      expect(r.statusCode).toBe(200);
      const j = r.json();
      expect(j.skill).toMatchObject({ name: 'strict', source: 'global', kind: 'custom' });
      expect(j.prompts.plan).toContain('add a button');
      expect(j.prompts.implement).toContain('IMPL-RULES-X');
      expect(j.prompts.implement).toContain('FORMAT-Z');
      expect(j.prompts.implement).toContain('add a button');
      expect(j.prompts.review).toContain('REVIEW-RULES-Y');
      expect(j.prompts.review).toContain(j.placeholders.diff);
      expect(ctx.tasks.list({})).toHaveLength(0);
      expect((await post('/api/skills/strict/dry-run', { taskDescription: '  ' })).statusCode).toBe(400);
      expect((await post('/api/skills/nope/dry-run', { taskDescription: 'x' })).statusCode).toBe(404);
      expect((await post('/api/skills/strict/dry-run', { taskDescription: 'x', projectId: 'nope' })).statusCode).toBe(404);
      // a project skill is found with projectId
      const projectId = (await post('/api/projects', { path: repo })).json().project.id as string;
      const dir = join(repo, '.aidev', 'skills', 'proj-s');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'skill.yaml'), 'description: p\nimplementPrompt: PROJ-IMPL\nreviewCriteria: r\n');
      expect((await post('/api/skills/proj-s/dry-run', { taskDescription: 'x' })).statusCode).toBe(404);
      expect((await post('/api/skills/proj-s/dry-run', { taskDescription: 'x', projectId })).json().prompts.implement).toContain('PROJ-IMPL');
    });

    it('GET /api/skills carries stats per resolved_skill (sessions, PR rate, rounds, tokens)', async () => {
      const projectId = (await post('/api/projects', { path: repo })).json().project.id as string;
      const before = (await getJson('/api/skills')).skills as { name: string; stats: Record<string, unknown> }[];
      expect(before.find((s) => s.name === 'fix-bug')!.stats).toEqual({ sessions: 0, finished: 0, prCreated: 0, prRate: null, avgIterations: null, avgTokens: null });
      const ids: string[] = [];
      for (const d of ['one', 'two']) {
        const r = await post('/api/tasks', { projectId, description: d, skill: 'fix-bug' });
        expect(r.statusCode).toBe(201);
        ids.push(r.json().task.id);
      }
      for (const id of ids) await until(async () => (await getJson(`/api/tasks/${id}`)).task.state === 'PR_CREATED');
      // a third task of another skill that ends differently must not leak into fix-bug
      const tasks = ids.map((id) => ctx.tasks.get(id)!);
      const finished = ctx.audit.list({ taskId: ids[0] }).filter((e) => e.type === 'task_finished');
      expect(finished.length).toBe(1);
      const usage = (finished[0]!.payload as { usage: Record<'implementer' | 'reviewer', { inputTokens: number; outputTokens: number }> }).usage;
      const total = (u: typeof usage) => u.implementer.inputTokens + u.implementer.outputTokens + u.reviewer.inputTokens + u.reviewer.outputTokens;
      const expectedTotal = Math.round(ids.reduce((n, id) => n + total((ctx.audit.list({ taskId: id }).find((e) => e.type === 'task_finished')!.payload as { usage: typeof usage }).usage), 0) / 2);
      const stats = ((await getJson('/api/skills')).skills as { name: string; stats: any }[]).find((s) => s.name === 'fix-bug')!.stats;
      expect(stats).toMatchObject({ sessions: 2, finished: 2, prCreated: 2, prRate: 1, avgIterations: tasks.reduce((n, t) => n + t.iteration, 0) / 2 });
      expect(stats.avgTokens.tasks).toBe(2);
      expect(stats.avgTokens.total).toBeGreaterThan(0);
      expect(stats.avgTokens.total).toBe(stats.avgTokens.input + stats.avgTokens.output);
      expect(Math.abs(stats.avgTokens.total - expectedTotal)).toBeLessThanOrEqual(1);
      const other = ((await getJson('/api/skills')).skills as { name: string; stats: any }[]).find((s) => s.name === 'implement-feature')!.stats;
      expect(other.sessions).toBe(0);
    });
  });

});

describe('POST /api/tasks/:id/resume (B-021)', () => {
  let tmp: string;
  let app: FastifyInstance;
  let repo: string;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-res-'));
    repo = makeRepo(join(tmp, 'repo'));
    ({ app } = await buildApp({
      env: { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp, AIDEV_FAKE_UNAVAILABLE: 'gpt-5.4' },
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

  async function failedAtReview(): Promise<string> {
    const projectId = (await post('/api/projects', { path: repo })).json().project.id as string;
    const id = (await post('/api/tasks', { projectId, description: 'x', reviewer: { provider: 'codex', model: 'gpt-5.4' } })).json().task.id as string;
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.state === 'FAILED');
    return id;
  }

  it('B-116: the task view names the flow step a resume from implement starts at (flows other than standard)', async () => {
    const projectId = (await post('/api/projects', { path: repo })).json().project.id as string;
    const flowOverride = {
      name: 'two-writes',
      description: 'two writing steps',
      steps: [
        { id: 'code', kind: 'implement' },
        { id: 'notes', kind: 'implement', prompt: 'Write the notes.' },
        { id: 'checks', kind: 'gate', gates: ['quick', 'integrity'], on_fail: 'code' },
        { id: 'review', kind: 'review', on_fail: 'code' },
        { id: 'verdict', kind: 'gate', gates: ['verdict'], on_fail: 'code' },
        { id: 'approve-pr', kind: 'approval', point: 'pr' },
        { id: 'pr', kind: 'pr' },
      ],
    };
    const made = await post('/api/tasks', { projectId, description: 'x', flowOverride, reviewer: { provider: 'codex', model: 'gpt-5.4' } });
    expect(made.json()).toMatchObject({ task: { description: 'x' } });
    const id = made.json().task.id as string;
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.state === 'FAILED');
    // The review turn failed after `checks` passed: no writing step follows it, so the last one of the flow.
    expect((await getJson(`/api/tasks/${id}`)).task.resumable).toEqual({ reviewing: null, implementing: null, implementingStep: 'notes' });
  });

  it('review model_unavailable → resume with another model → PR_CREATED; error codes; resumable; SSE', async () => {
    const id = await failedAtReview();
    const failed = (await getJson(`/api/tasks/${id}`)).task;
    expect(failed.endReason).toBe('model_unavailable');
    expect(failed.resumable).toEqual({ reviewing: null, implementing: null });
    // B-030: `steps` in the task view (no audit read; the failed step of a FAILED task is inferred)
    expect(failed.steps.map((s: { key: string; status: string }) => `${s.key}:${s.status}`)).toEqual(['plan:done', 'approval:skipped', 'implement:done', 'gates:done', 'review:failed', 'pr:pending']);

    expect((await post('/api/tasks/nope/resume', { from: 'REVIEWING' })).statusCode).toBe(404);
    expect((await post(`/api/tasks/${id}/resume`, { from: 'NOPE' })).statusCode).toBe(400);
    expect((await post(`/api/tasks/${id}/resume`, { from: 'REVIEWING', reviewer: { provider: 'gemini' } })).statusCode).toBe(400);
    // B-020 opened IMPLEMENTING (no longer `unsupported`); bad note / cap are the caller's input → 400
    const longNote = await post(`/api/tasks/${id}/resume`, { from: 'IMPLEMENTING', note: 'x'.repeat(4001) });
    expect(longNote.statusCode).toBe(400);
    expect(longNote.json()).toMatchObject({ code: 'invalid_note' });
    const badCap = await post(`/api/tasks/${id}/resume`, { from: 'IMPLEMENTING', maxIterations: 1 });
    expect(badCap.statusCode).toBe(400);
    expect(badCap.json()).toMatchObject({ code: 'invalid_max_iterations' });
    // cached-unavailable reviewer model → 422 (B-010)
    expect((await post('/api/models/check', { provider: 'codex', model: 'gpt-5.4' })).statusCode).toBe(200);
    const blocked = await post(`/api/tasks/${id}/resume`, { from: 'REVIEWING', reviewer: { model: 'gpt-5.4' } });
    expect(blocked.statusCode).toBe(422);
    expect(blocked.json()).toMatchObject({ role: 'reviewer', model: 'gpt-5.4' });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}/api/tasks/${id}/events`;
    const before = await readSse(url);
    expect(before.ended).toBe(true);
    expect(before.events.filter((e) => e.type === 'task_finished')).toHaveLength(1);

    const ok = await post(`/api/tasks/${id}/resume`, { from: 'REVIEWING', reviewer: { model: 'gpt-5-codex' } });
    expect(ok.statusCode).toBe(202);
    expect(ok.json()).toMatchObject({ ok: true, discardsUncommitted: true });
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.state === 'PR_CREATED');
    const done = (await getJson(`/api/tasks/${id}`)).task;
    expect(done.reviewerModel).toBe('gpt-5-codex');
    expect(done.resumable).toEqual({ reviewing: 'not_resumable_state', implementing: 'not_resumable_state' });
    expect(done.steps.every((s: { status: string }) => s.status === 'done' || s.status === 'skipped')).toBe(true);
    const again = await post(`/api/tasks/${id}/resume`, { from: 'REVIEWING' });
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe('not_resumable_state');

    // Replay holds both runs and ends after the second task_finished; since= continues after the first.
    const history = (await getJson(`/api/tasks/${id}/history`)).events as { id: number; type: string }[];
    const after = await readSse(url);
    expect(after.ended).toBe(true);
    expect(after.events.map((e) => e.id)).toEqual(history.map((e) => e.id));
    expect(after.events.map((e) => e.type)).toContain('task_resumed');
    expect(after.events.filter((e) => e.type === 'task_finished')).toHaveLength(2);
    const firstFinished = before.events.at(-1)!.id;
    const tail = await readSse(`${url}?since=${firstFinished}`);
    expect(tail.events.map((e) => e.id)).toEqual(history.filter((e) => e.id > firstFinished).map((e) => e.id));
  });

  it('B-082: after a resume that granted a round, effectiveMaxIterations is the cap the run ended at', async () => {
    mkdirSync(join(repo, '.aidev', 'gates'), { recursive: true });
    writeFileSync(join(repo, '.aidev', 'gates.yaml'), 'gates:\n  quick:\n    - name: always-red\n      run: node .aidev/gates/red.cjs\n');
    writeFileSync(join(repo, '.aidev', 'gates', 'red.cjs'), 'process.exit(1)');
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-q', '-m', 'gates'], { cwd: repo, stdio: 'ignore' });
    const projectId = (await post('/api/projects', { path: repo })).json().project.id as string;
    const id = (await post('/api/tasks', { projectId, description: 'x', maxIterations: 1 })).json().task.id as string;
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.state === 'FAILED');
    const failed = (await getJson(`/api/tasks/${id}`)).task;
    expect(failed).toMatchObject({ endReason: 'max_iterations', endDetail: 'max_iterations=1 reached', iteration: 1, effectiveMaxIterations: 1 });
    expect((await post(`/api/tasks/${id}/resume`, { from: 'IMPLEMENTING' })).statusCode).toBe(202);
    await until(async () => {
      const t = (await getJson(`/api/tasks/${id}`)).task;
      return t.state === 'FAILED' && t.iteration === 2;
    });
    const after = (await getJson(`/api/tasks/${id}`)).task;
    // D-116 keeps the stored cap; the view shows the run's cap: "Round 2 / 2", never "2 / 1".
    expect(after).toMatchObject({ maxIterations: 1, endDetail: 'max_iterations=2 reached', effectiveMaxIterations: 2 });
    const listed = (await getJson('/api/tasks')).tasks.find((t: { id: string }) => t.id === id);
    expect(listed.effectiveMaxIterations).toBe(2);
  });

  it('a finished task is not resumable (409 not_resumable_state)', async () => {
    const projectId = (await post('/api/projects', { path: repo })).json().project.id as string;
    const id = (await post('/api/tasks', { projectId, description: 'x' })).json().task.id as string;
    await until(async () => (await getJson(`/api/tasks/${id}`)).task.state === 'PR_CREATED');
    const r = await post(`/api/tasks/${id}/resume`, { from: 'REVIEWING' });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: 'not_resumable_state' });
  });
});

describe('POST /api/tasks/:id/fork (B-023)', () => {
  let tmp: string;
  let app: FastifyInstance;
  let repo: string;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-fork-'));
    repo = makeRepo(join(tmp, 'repo'));
    ({ app } = await buildApp({
      env: { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp, AIDEV_FAKE_UNAVAILABLE: 'gpt-5.4' },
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
  const finished = (id: string) => until(async () => ['PR_CREATED', 'FAILED', 'STOPPED'].includes((await getJson(`/api/tasks/${id}`)).task.state) && (await getJson(`/api/tasks/${id}`)).task);

  it('fork from last commit and from base; overrides; 404 / 400 / 422; source untouched', async () => {
    const projectId = (await post('/api/projects', { path: repo })).json().project.id as string;
    const a = (await post('/api/tasks', { projectId, description: 'first', maxIterations: 3, reviewer: { provider: 'codex', model: 'gpt-5-codex' } })).json().task.id as string;
    const src = await finished(a);
    expect(src.state).toBe('PR_CREATED');
    expect(src.forkedFrom).toBeNull();

    const r = await post(`/api/tasks/${a}/fork`, { description: 'second', approvePlan: false });
    expect(r.statusCode).toBe(201);
    const t = r.json().task;
    expect(t).toMatchObject({ description: 'second', forkedFrom: a, forkedFromSeq: src.seq, maxIterations: 3, reviewerModel: 'gpt-5-codex' });
    expect(t.forkPoint).toMatch(/^[0-9a-f]{40}$/);
    const done = await finished(t.id);
    // The fake agent rewrites the same file, so a fork from the last commit has nothing new to commit (real git: see core integration test).
    expect(done.baseRef).toBe(t.forkPoint);
    const hist = (await getJson(`/api/tasks/${t.id}/history`)).events as { type: string; data: any }[];
    expect(hist.find((e) => e.type === 'task_forked')!.data).toMatchObject({ from: a, sha: t.forkPoint, fromSeq: src.seq });
    expect(hist.find((e) => e.type === 'workspace_created')!.data.baseBranch).toBe('main');

    const b = await post(`/api/tasks/${a}/fork`, { at: 'base', implementer: { model: 'opus' }, maxIterations: 5 });
    expect(b.statusCode).toBe(201);
    expect(b.json().task).toMatchObject({ forkPoint: src.baseRef, implementerModel: 'opus', maxIterations: 5 });
    expect((await finished(b.json().task.id)).state).toBe('PR_CREATED');

    expect((await post('/api/tasks/nope/fork', {})).statusCode).toBe(404);
    expect((await post(`/api/tasks/${a}/fork`, { at: 'middle' })).statusCode).toBe(400);
    expect((await post(`/api/tasks/${a}/fork`, { reviewer: { provider: 'gemini' } })).statusCode).toBe(400);
    // A model whose last check said unavailable blocks the fork (B-010, D-110).
    expect((await post('/api/models/check', { provider: 'codex', model: 'gpt-5.4' })).statusCode).toBe(200);
    const blocked = await post(`/api/tasks/${a}/fork`, { reviewer: { provider: 'codex', model: 'gpt-5.4' } });
    expect(blocked.statusCode).toBe(422);
    expect(blocked.json()).toMatchObject({ role: 'reviewer', model: 'gpt-5.4' });
    expect((await getJson(`/api/tasks/${a}`)).task).toMatchObject({ state: 'PR_CREATED', updatedAt: src.updatedAt });
  });
});

describe('token budget (B-072)', () => {
  let tmp: string;
  let app: FastifyInstance;
  let repo: string;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-bud-'));
    repo = makeRepo(join(tmp, 'repo'));
    ({ app } = await buildApp({ env: { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp }, fakeMode: 'pass', fakeDelayMs: 0, webDist: null }));
  });
  afterEach(async () => {
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const post = (url: string, payload?: unknown) => app.inject({ method: 'POST', url, payload: payload as object, headers: LOCAL });
  const put = (url: string, payload: unknown) => app.inject({ method: 'PUT', url, payload: payload as object, headers: LOCAL });
  const getJson = async <T = any>(url: string): Promise<T> => (await app.inject({ method: 'GET', url })).json() as T;
  const projectId = async () => (await post('/api/projects', { path: repo })).json().project.id as string;
  const settled = (id: string) =>
    until(async () => {
      const t = (await getJson(`/api/tasks/${id}`)).task;
      return ['PR_CREATED', 'STOPPED', 'FAILED'].includes(t.state) && t;
    });

  it('POST /api/tasks budgetCap → STOPPED budget, resumable; resume API: 409 budget_exhausted, 400 invalid_budget_cap, then PR_CREATED', async () => {
    const pid = await projectId();
    expect((await post('/api/tasks', { projectId: pid, description: 'x', budgetCap: 0 })).statusCode).toBe(400);
    const created = (await post('/api/tasks', { projectId: pid, description: 'x', budgetCap: 1 })).json().task;
    expect(created).toMatchObject({ budgetCap: 1, effectiveBudgetCap: 1 });
    const stopped = await settled(created.id);
    expect(stopped).toMatchObject({ state: 'STOPPED', endReason: 'budget', effectiveBudgetCap: 1 });
    expect(stopped.resumable.reviewing).toBeNull();

    const none = await post(`/api/tasks/${created.id}/resume`, { from: 'REVIEWING' });
    expect(none.statusCode).toBe(409);
    expect(none.json()).toMatchObject({ code: 'budget_exhausted' });
    const low = await post(`/api/tasks/${created.id}/resume`, { from: 'REVIEWING', budgetCap: 2 });
    expect(low.statusCode).toBe(400);
    expect(low.json()).toMatchObject({ code: 'invalid_budget_cap' });
    expect((await post(`/api/tasks/${created.id}/resume`, { from: 'REVIEWING', budgetCap: 0 })).statusCode).toBe(400);

    const ok = await post(`/api/tasks/${created.id}/resume`, { from: 'REVIEWING', budgetCap: 1_000_000 });
    expect(ok.statusCode).toBe(202);
    const done = await settled(created.id);
    expect(done).toMatchObject({ state: 'PR_CREATED', budgetCap: 1_000_000, effectiveBudgetCap: 1_000_000, endReason: null });
    const summary = await getJson(`/api/tasks/${created.id}/summary`);
    expect(summary.tokens.total.inputTokens + summary.tokens.total.outputTokens).toBeGreaterThan(1);
  });

  it('settings defaultBudgetCap: round trip, validation, clear with null, applies to new sessions; skill budgetCap in between', async () => {
    expect(await getJson('/api/settings')).toMatchObject({ defaultBudgetCap: null });
    for (const bad of [0, -5, 1.5, '100']) expect((await put('/api/settings', { defaultBudgetCap: bad })).statusCode).toBe(400);
    const r = await put('/api/settings', { defaultBudgetCap: 1 });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ defaultBudgetCap: 1 });
    const pid = await projectId();
    const viaSettings = (await post('/api/tasks', { projectId: pid, description: 'x' })).json().task;
    expect(viaSettings).toMatchObject({ budgetCap: null, effectiveBudgetCap: 1 });
    expect(await settled(viaSettings.id)).toMatchObject({ state: 'STOPPED', endReason: 'budget' });

    // skill > settings; task > skill
    const dir = join(tmp, 'home', 'skills', 'capped');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'skill.yaml'), 'description: d\nimplementPrompt: i\nreviewCriteria: r\nbudgetCap: 900000\n');
    expect((await getJson('/api/skills/capped')).skill.budgetCap).toBe(900000);
    const viaSkill = (await post('/api/tasks', { projectId: pid, description: 'x', skill: 'capped' })).json().task;
    expect(viaSkill.effectiveBudgetCap).toBe(900000);
    expect(await settled(viaSkill.id)).toMatchObject({ state: 'PR_CREATED' });
    expect((await post('/api/tasks', { projectId: pid, description: 'x', skill: 'capped', budgetCap: 5 })).json().task.effectiveBudgetCap).toBe(5);

    expect((await put('/api/settings', { defaultBudgetCap: null })).json()).toMatchObject({ defaultBudgetCap: null });
    expect((await post('/api/tasks', { projectId: pid, description: 'x' })).json().task.effectiveBudgetCap).toBeNull();
  });
});

describe('POST /api/tasks/:id/sync-base (B-059)', () => {
  let tmp: string;
  let app: FastifyInstance;
  let repo: string;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-sync-'));
    repo = makeRepo(join(tmp, 'repo'));
    // B-059a: the new base is only ever fetched from the remote, so the fixture has a local bare one.
    const bare = join(tmp, 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: repo });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: repo, stdio: 'ignore' });
    ({ app } = await buildApp({ env: { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp }, fakeMode: 'pass', fakeDelayMs: 0, webDist: null }));
  });
  afterEach(async () => {
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const post = (url: string, payload?: unknown) => app.inject({ method: 'POST', url, payload: payload as object, headers: LOCAL });
  const getJson = async <T = any>(url: string): Promise<T> => (await app.inject({ method: 'GET', url })).json() as T;
  const state = async (id: string) => (await getJson(`/api/tasks/${id}`)).task.state as string;
  /** The base moves on the remote: commit on the repo's main and push it. */
  const upstream = (files: Record<string, string>) => {
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(join(repo, f, '..'), { recursive: true });
      writeFileSync(join(repo, f), c);
    }
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'upstream'], { cwd: repo });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: repo, stdio: 'ignore' });
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  };
  const awaitingPlan = async () => {
    const projectId = (await post('/api/projects', { path: repo })).json().project.id as string;
    const id = (await post('/api/tasks', { projectId, description: 'x', approvePlan: true, approvePR: true })).json().task.id as string;
    await until(async () => (await state(id)) === 'AWAITING_PLAN_APPROVAL');
    return { id, start: (await getJson(`/api/tasks/${id}`)).task.baseRef as string };
  };

  it('200 not advanced, 202 queued and applied at the next step boundary, 409 terminal/too_late with a fork hint, 404, 400', async () => {
    const { id, start } = await awaitingPlan();

    const same = await post(`/api/tasks/${id}/sync-base`);
    expect(same.statusCode).toBe(200);
    expect(same.json()).toEqual({ advanced: false, reason: 'up_to_date' });
    expect((await post(`/api/tasks/${id}/sync-base`, { fetch: 'yes' })).statusCode).toBe(400);

    const tip = upstream({ 'upstream.txt': 'new\n' });
    expect((await post(`/api/tasks/${id}/sync-base`, { fetch: false })).json()).toMatchObject({ advanced: false, reason: 'fetch_disabled' });
    const queued = await post(`/api/tasks/${id}/sync-base`);
    expect(queued.statusCode).toBe(202);
    expect(queued.json()).toEqual({ advanced: true, from: start, to: tip, branch: 'main' });

    expect((await post(`/api/tasks/${id}/plan/approve`)).statusCode).toBe(200);
    await until(async () => (await state(id)) === 'AWAITING_PR_APPROVAL');
    const task = (await getJson(`/api/tasks/${id}`)).task;
    expect(task.baseRef).toBe(tip);
    const hist = (await getJson(`/api/tasks/${id}/history`)).events as { type: string; data: any }[];
    expect(hist.find((e) => e.type === 'base_rebased')!.data).toMatchObject({ from: start, to: tip, branch: 'main' });

    upstream({ 'upstream.txt': 'newer\n' });
    const late = await post(`/api/tasks/${id}/sync-base`);
    expect(late.statusCode).toBe(409);
    expect(late.json()).toMatchObject({ code: 'too_late', hint: 'fork' });

    expect((await post(`/api/tasks/${id}/pr/approve`)).statusCode).toBe(200);
    await until(async () => (await state(id)) === 'PR_CREATED');
    const done = await post(`/api/tasks/${id}/sync-base`);
    expect(done.statusCode).toBe(409);
    expect(done.json()).toMatchObject({ code: 'terminal', hint: 'fork' });
    expect((await post('/api/tasks/nope/sync-base')).statusCode).toBe(404);
  });

  it('local commits on the base branch are not a new base (no fetch from them): 200 not advanced', async () => {
    const { id } = await awaitingPlan();
    writeFileSync(join(repo, 'local.txt'), 'only local\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'local only'], { cwd: repo });
    const r = await post(`/api/tasks/${id}/sync-base`);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ advanced: false, reason: 'up_to_date' });
    await post(`/api/tasks/${id}/stop`);
  });

  it('409 needs_confirmation when the new base changes test files or .aidev/**; confirm: true queues it', async () => {
    const { id, start } = await awaitingPlan();
    const tip = upstream({ 'src/x.test.ts': "it('x', () => {});\n", '.aidev/notes.md': 'n\n', 'lib.ts': 'l\n' });
    const files = ['.aidev/notes.md', 'src/x.test.ts'];
    const ask = await post(`/api/tasks/${id}/sync-base`);
    expect(ask.statusCode).toBe(409);
    expect(ask.json()).toMatchObject({ code: 'needs_confirmation', files, from: start, to: tip, branch: 'main' });
    expect(((await getJson(`/api/tasks/${id}/history`)).events as { type: string }[]).some((e) => e.type === 'base_sync_requested')).toBe(false);
    expect((await post(`/api/tasks/${id}/sync-base`, { confirm: 'yes' })).statusCode).toBe(400);

    const ok = await post(`/api/tasks/${id}/sync-base`, { confirm: true });
    expect(ok.statusCode).toBe(202);
    expect(ok.json()).toEqual({ advanced: true, from: start, to: tip, branch: 'main', confirmedFiles: files });
    expect((await post(`/api/tasks/${id}/plan/approve`)).statusCode).toBe(200);
    await until(async () => (await state(id)) === 'AWAITING_PR_APPROVAL');
    expect((await getJson(`/api/tasks/${id}`)).task.baseRef).toBe(tip);
    const hist = (await getJson(`/api/tasks/${id}/history`)).events as { type: string; data: any }[];
    expect(hist.find((e) => e.type === 'base_rebased')!.data).toMatchObject({ to: tip, confirmedFiles: files });
  });
});
