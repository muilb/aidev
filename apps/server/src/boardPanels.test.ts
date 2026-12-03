/** B-088 / B-089: GET /api/board `stats` and `handoffs`. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type AppContext } from './app.js';
import { buildBoardStats, buildHandoffs, median } from './board.js';

describe('median', () => {
  it('handles empty, odd and even counts', () => {
    expect(median([])).toBeNull();
    expect(median([0.9, 0.5, 0.7])).toBe(0.7);
    expect(median([0.5, 0.9])).toBe(0.7);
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
    expect(b.stats).toEqual({ windowHours: 24, orchestrator: { gatePass: 0, gateFail: 0, approvalsWaiting: 0, prsCreated: 0 }, jev: { calls: 0, fallbacks: 0, errors: 0, p50Confidence: null, threshold: 0.8 } });
    expect(b.handoffs).toEqual([]);
  });

  it('counts gate runs, PRs and Decider calls from audit within the window', () => {
    const p = ctx.projects.create({ name: 'p', path: join(tmp, 'repo') });
    const t = ctx.tasks.create({ projectId: p.id, description: 'x' });
    const a = (type: string, payload: unknown) => ctx.audit.append({ taskId: t.id, actor: 'system', type, payload });
    a('gate_results', { results: [{ status: 'pass' }] });
    a('gate_results', { results: [{ status: 'pass' }, { status: 'fail' }] });
    a('pr_created', {});
    a('flow_selected', { choice: { source: 'jev', confidence: 0.9 } });
    a('skill_selected', { auto: true, choice: { source: 'fallback', confidence: 0.5 } });
    a('skill_selected', { auto: false, choice: { source: 'jev', confidence: 0.1 } });
    a('finding_check', { resolution: { source: 'jev', confidence: 0.7 } });
    a('decider_error', { call: 'chooseFlow' });
    const s = buildBoardStats(ctx, undefined);
    expect(s.orchestrator).toEqual({ gatePass: 1, gateFail: 1, approvalsWaiting: 0, prsCreated: 1 });
    expect(s.jev).toEqual({ calls: 4, fallbacks: 2, errors: 1, p50Confidence: 0.7, threshold: 0.8 });
    // Outside the window nothing counts; another project has no events.
    expect(buildBoardStats(ctx, undefined, new Date(Date.now() + 48 * 3_600_000)).orchestrator.gatePass).toBe(0);
    expect(buildBoardStats(ctx, 'other').orchestrator.gatePass).toBe(0);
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
  });
});
