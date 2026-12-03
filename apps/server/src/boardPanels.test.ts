/** B-088 / B-089: GET /api/board `stats` and `handoffs`. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type AppContext } from './app.js';
import { HANDOFF_OUTBOX_RECENT, HARNESS_LOG_LIMIT, buildBoardStats, buildHandoffs, buildHarnessLog, median, splitPartsOf } from './board.js';

describe('median', () => {
  it('handles empty, odd and even counts', () => {
    expect(median([])).toBeNull();
    expect(median([0.9, 0.5, 0.7])).toBe(0.7);
    expect(median([0.5, 0.9])).toBe(0.7);
  });
});

describe('splitPartsOf (D-163)', () => {
  it('tags every part with its proposal, so equal keys of two splits stay apart', () => {
    const split = (id: number, tasks: unknown[], keys: Record<string, string>) => ({ id, kind: 'split' as const, status: 'approved' as const, payload: { tasks }, decision: { keys } });
    const parts = splitPartsOf(
      [split(1, [{ key: 'api', description: 'A' }, { key: 'ui', description: 'U', dependsOn: ['api'] }], { api: 't1', ui: 't2' }), split(2, [{ key: 'api', description: 'A2' }], { api: 't3' })],
      (id) => ({ t1: 1, t2: 2, t3: 3 })[id] ?? null,
    );
    expect(parts.map((p) => [p.proposalId, p.key, p.seq, p.after])).toEqual([
      [1, 'api', 1, []],
      [1, 'ui', 2, ['api']],
      [2, 'api', 3, []],
    ]);
  });
});

describe('board stats + handoffs (B-088, B-089)', () => {
  let tmp: string;
  let app: FastifyInstance;
  let ctx: AppContext;
  const getJson = async <T = any>(url: string): Promise<T> => (await app.inject({ method: 'GET', url })).json() as T;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'aidev-board-panels-'));
    ({ app, ctx } = await buildApp({ env: { AIDEV_HOME: join(tmp, 'home'), PATH: process.env.PATH, HOME: tmp }, fakeMode: 'pass', fakeDelayMs: 0, webDist: null }));
  });
  afterEach(async () => {
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('empty board: zero counters, no p50, no handoffs', async () => {
    const b = await getJson('/api/board');
    expect(b.stats).toEqual({ windowHours: 24, orchestrator: { gatePass: 0, gateFail: 0, gateEnvError: 0, approvalsWaiting: 0, prsCreated: 0 }, jev: { calls: 0, fallbacks: 0, errors: 0, p50Confidence: null, threshold: 0.8 } });
    expect(b.handoffs).toEqual([]);
  });

  it('counts gate runs, PRs and Decider calls from audit within the window', () => {
    const p = ctx.projects.create({ name: 'p', path: join(tmp, 'repo') });
    const t = ctx.tasks.create({ projectId: p.id, description: 'x' });
    const a = (type: string, payload: unknown) => ctx.audit.append({ taskId: t.id, actor: 'system', type, payload });
    a('gate_results', { results: [{ status: 'pass' }] });
    a('gate_results', { results: [{ status: 'pass' }, { status: 'fail' }] });
    a('gate_results', { results: [{ status: 'fail' }, { status: 'env_error' }] }); // a fail wins over env_error
    a('gate_results', { results: [{ status: 'pass' }, { status: 'env_error' }] }); // env_error: counted on its own
    a('gate_results', { results: [] }); // no gate ran: not counted
    a('gate_results', {}); // malformed: not counted
    a('pr_created', {});
    a('flow_selected', { choice: { source: 'jev', confidence: 0.9 } });
    a('skill_selected', { auto: true, choice: { source: 'fallback', confidence: 0.5 } });
    a('skill_selected', { auto: false, choice: { source: 'jev', confidence: 0.1 } });
    a('finding_check', { resolution: { source: 'jev', confidence: 0.7 } });
    a('decider_error', { call: 'chooseFlow' });
    const s = buildBoardStats(ctx, undefined);
    expect(s.orchestrator).toEqual({ gatePass: 1, gateFail: 2, gateEnvError: 1, approvalsWaiting: 0, prsCreated: 1 });
    expect(s.jev).toEqual({ calls: 4, fallbacks: 2, errors: 1, p50Confidence: 0.7, threshold: 0.8 });
    // Outside the window nothing counts; another project has no events.
    expect(buildBoardStats(ctx, undefined, new Date(Date.now() + 48 * 3_600_000)).orchestrator.gatePass).toBe(0);
    expect(buildBoardStats(ctx, 'other').orchestrator.gatePass).toBe(0);
  });

  it('counts exactly beyond the old 5000-row cap, with an exact median (SQL aggregate)', () => {
    const p = ctx.projects.create({ name: 'p', path: join(tmp, 'repo') });
    const t = ctx.tasks.create({ projectId: p.id, description: 'x' });
    const insert = ctx.db.prepare("INSERT INTO audit_events (task_id, ts, actor, type, payload, hash_prev, hash) VALUES (?, ?, 'system', ?, ?, '', '')");
    const ts = new Date().toISOString();
    ctx.db.transaction(() => {
      for (let i = 0; i < 6000; i++) insert.run(t.id, ts, 'gate_results', JSON.stringify({ results: [{ status: 'pass' }] }));
      // confidences 0.1, 0.2, 0.3, 0.4 (even count → mean of the middle two = 0.25); one decision without a confidence.
      for (const c of [0.4, 0.1, 0.3, 0.2]) insert.run(t.id, ts, 'flow_selected', JSON.stringify({ choice: { source: 'jev', confidence: c } }));
      insert.run(t.id, ts, 'finding_check', JSON.stringify({ resolution: { source: 'fallback' } }));
    })();
    const s = buildBoardStats(ctx, p.id);
    expect(s.orchestrator.gatePass).toBe(6000);
    expect(s.jev).toMatchObject({ calls: 5, fallbacks: 1, p50Confidence: 0.25 });
    const plan = ctx.db.prepare("EXPLAIN QUERY PLAN SELECT id FROM audit_events WHERE type IN ('gate_results', 'pr_created') AND ts >= ?").all('x') as { detail: string }[];
    expect(plan.map((r) => r.detail).join(' ')).toContain('audit_events_type_ts');
  });

  it('harness log: newest HARNESS_LOG_LIMIT per epic group, so a noisy epic does not hide the others (D-163)', () => {
    const p = ctx.projects.create({ name: 'p', path: join(tmp, 'repo') });
    const noisy = ctx.tasks.create({ projectId: p.id, description: 'noisy epic', kind: 'coordinator' });
    const kid = ctx.tasks.create({ projectId: p.id, description: 'kid', parentTaskId: noisy.id });
    const quiet = ctx.tasks.create({ projectId: p.id, description: 'quiet epic', kind: 'coordinator' });
    const lone = ctx.tasks.create({ projectId: p.id, description: 'no epic' });
    const warn = (taskId: string | null) => ctx.audit.append({ taskId, actor: 'system', type: 'task_warning', payload: { message: 'w' } });
    warn(quiet.id);
    warn(lone.id);
    warn(null);
    for (let i = 0; i < HARNESS_LOG_LIMIT + 30; i++) warn(i % 2 ? kid.id : noisy.id);
    ctx.audit.append({ taskId: kid.id, actor: 'system', type: 'agent_event', payload: {} }); // not a log type
    const log = buildHarnessLog(ctx, undefined);
    const count = (epic: string | null) => log.filter((e) => e.epicTaskId === epic).length;
    expect(count(noisy.id)).toBe(HARNESS_LOG_LIMIT);
    expect(count(quiet.id)).toBe(1);
    expect(count(null)).toBe(2); // the lone session's entry and the one without a task
    expect(log.map((e) => e.id)).toEqual([...log.map((e) => e.id)].sort((a, b) => b - a)); // newest first
    // A project filter drops entries without a task.
    expect(buildHarnessLog(ctx, p.id).filter((e) => e.epicTaskId === null).map((e) => e.taskId)).toEqual([lone.id]);
    // An ended epic with no running session and no recent entry is history: not queried.
    ctx.tasks.update(quiet.id, { state: 'STOPPED' });
    expect(buildHarnessLog(ctx, undefined).filter((e) => e.epicTaskId === quiet.id)).toEqual([]);
  });

  it('handoff outbox: open first, then decided newest first with status applied / approved / rejected', () => {
    const p = ctx.projects.create({ name: 'p', path: join(tmp, 'repo') });
    const a = ctx.tasks.create({ projectId: p.id, description: 'a' });
    const b = ctx.tasks.create({ projectId: p.id, description: 'b' });
    const store = ctx.deps.crossEvents!;
    const mk = (findings: number) => store.create({ kind: 'handoff', taskIds: [a.id, b.id], payload: { projectId: p.id, from: a.id, to: b.id, findings: Array.from({ length: findings }, () => ({ message: 'm' })), files: ['f.ts'], summary: 'sum' } });
    const e1 = mk(1);
    const e2 = mk(2);
    const e3 = mk(3);
    const e4 = mk(4);
    store.update(e1.id, { status: 'resolved', decision: { action: 'approve', applied: true } });
    store.update(e2.id, { status: 'resolved', decision: { action: 'approve' } });
    store.update(e3.id, { status: 'dismissed', decision: { action: 'reject' } });
    const h = buildHandoffs(ctx, undefined);
    expect(h[0]).toMatchObject({ id: e4.id, status: 'open', fromSeq: a.seq, toSeq: b.seq, findingCount: 4, summary: 'sum' });
    expect(h.slice(1).map((x) => [x.id, x.status]).sort()).toEqual([[e1.id, 'applied'], [e2.id, 'approved'], [e3.id, 'rejected']].sort());
    expect(buildHandoffs(ctx, 'other')).toEqual([]);
    expect(buildHandoffs(ctx, p.id)).toHaveLength(4);
  });

  it('handoff outbox keeps only the HANDOFF_OUTBOX_RECENT most recently decided (limit in SQL)', () => {
    const p = ctx.projects.create({ name: 'p', path: join(tmp, 'repo') });
    const a = ctx.tasks.create({ projectId: p.id, description: 'a' });
    const b = ctx.tasks.create({ projectId: p.id, description: 'b' });
    const store = ctx.deps.crossEvents!;
    const ids: number[] = [];
    for (let i = 0; i < HANDOFF_OUTBOX_RECENT + 5; i++) {
      const e = store.create({ kind: 'handoff', taskIds: [a.id, b.id], payload: { from: a.id, to: b.id, findings: [], summary: `s${i}` } });
      store.update(e.id, { status: 'dismissed', decision: { action: 'reject' } });
      ids.push(e.id);
    }
    const h = buildHandoffs(ctx, p.id);
    expect(h).toHaveLength(HANDOFF_OUTBOX_RECENT);
    // Decided in id order, so the most recently decided are the newest ids (a tie on updated_at falls back to id).
    expect(h.map((x) => x.id)).toEqual(ids.slice(-HANDOFF_OUTBOX_RECENT).reverse());
  });
});
