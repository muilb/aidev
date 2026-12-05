import { AskError, DependencyError, EpicSignoffError, ProposalError, type Proposal } from '@aidev/core';
import { ASK_TYPES, askThread } from './asks.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from './app.js';
import { dependencyHttpError } from './deps.js';

/** B-102 (D-174): one question to the coordinator about a proposal. */
const AskBody = z.object({ question: z.string().trim().min(1).max(4000) });
/** B-102 (D-175): what the coordinator should change when a proposal is sent back. */
const ReviseBody = z.object({ instruction: z.string().trim().min(1).max(2000) }).strict();
const RejectBody = z.object({ reason: z.string().max(2000).optional() }).strict();
/** B-106 (D-177): approvals per part of a split (by key), chosen when it is approved; a part or field left out keeps the epic's default. */
const ApproveBody = z.object({ approvals: z.record(z.string().min(1).max(200), z.object({ plan: z.boolean().optional(), pr: z.boolean().optional() }).strict()).optional() }).strict();

function httpError(status: number, message: string, extra?: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { statusCode: status, ...(extra ? { extra } : {}) });
}

/** A ProposalError / DependencyError as an HTTP error (the app's error handler sends `{error, code, hint?}`). */
function call<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof DependencyError) throw dependencyHttpError(e);
    if (e instanceof ProposalError) {
      const status = e.code === 'not_found' ? 404 : e.code === 'invalid_payload' || e.code === 'invalid_instruction' || e.code === 'invalid_approvals' ? 400 : 409;
      throw httpError(status, e.message, { code: e.code });
    }
    throw e;
  }
}

function proposalId(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw httpError(404, 'proposal not found', { code: 'not_found' });
  return id;
}

/**
 * B-063 routes (coordinator proposals; nothing is executed until the user approves):
 * - `GET /api/tasks/:id/proposals?status=` → `{proposals: Proposal[]}` (oldest first; 404 for an unknown task);
 * - `POST /api/proposals/:id/approve {approvals?}` → `{proposal, createdTasks?}`; `createdTasks` = ids of the tasks a `split` created;
 *   B-106 (D-177): `approvals` = `{[part key]: {plan?, pr?}}` for a split: which sessions ask to approve the plan / the PR
 *   (left out = the epic's own setting). 400 invalid_approvals (not a split, or a key that is not a part): the proposal stays open;
 * - `POST /api/proposals/:id/reject {reason?}` → `{proposal}`.
 * Errors `{error, code}`: 404 not_found; 409 not_open (already decided), unsupported (`handoff`, B-060), coordinator_ended
 * (approve only: the coordinator has ended or is stopping, D-163),
 * and the DependencyError codes of a depends_on/stack that cannot apply (stack_started, already_finished...);
 * 400 invalid_payload (the proposal is marked `failed`), cycle, bad body.
 *
 * B-086 (D-162): `POST /api/coordinators/:id/signoff` → `{task, openRejected, children}`: rejects every open proposal
 * ("epic signed off"), audits `epic_signed_off`, stops the coordinator `coordinator_done` ("signed off by user"; a running one
 * ends asynchronously, `task` is the row at reply time). Child sessions keep running. 404 not_found; 400 not_coordinator;
 * 409 terminal (already ended, or already stopping after a Stop or an earlier sign-off, D-163).
 */
export function registerProposalRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { orchestrator } = ctx;
  const out = (p: Proposal) => {
    const created = (p.decision as { createdTaskIds?: string[] } | null)?.createdTaskIds;
    return { proposal: p, ...(p.status === 'approved' && created ? { createdTasks: created } : {}) };
  };

  /**
   * B-102 (D-174): `POST /api/proposals/:id/ask {question}` → `{ok, askId, answer, asks}`: the coordinator answers in one
   * read-only turn; the proposal stays open and unchanged. `GET /api/proposals/:id/asks` → `{asks}`. Errors `{error, code}`:
   * 404 not_found; 409 not_waiting (decided, or the coordinator ended), coordinator_busy (it is in a turn), ask_in_progress,
   * limit, budget, stopped; 422 agent_error, read_only. While it answers, approve / reject of its proposals → 409 ask_in_progress.
   */
  /**
   * B-102 (D-175): `POST /api/proposals/:id/revise {instruction}` → `{proposal}`: the proposal is rejected with the
   * instruction as its reason and the coordinator runs a turn now to propose again. 409 coordinator_ended, turn_cap (no turn
   * left: raise the limit in Settings), ask_in_progress, not_open; 400 bad body.
   */
  app.post<{ Params: { id: string } }>('/api/proposals/:id/revise', async (req) => {
    const body = ReviseBody.safeParse(req.body ?? {});
    if (!body.success) throw httpError(400, body.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
    return out(call(() => orchestrator.reviseProposal(proposalId(req.params.id), body.data.instruction)));
  });
  const proposalAsks = (id: number) => {
    const p = ctx.deps.proposals?.get(id);
    if (!p) throw httpError(404, 'proposal not found', { code: 'not_found' });
    return askThread(ctx.audit.list({ taskId: p.coordinatorTaskId, types: [...ASK_TYPES] }), id);
  };
  app.post<{ Params: { id: string } }>('/api/proposals/:id/ask', async (req, reply) => {
    const id = proposalId(req.params.id);
    const body = AskBody.safeParse(req.body ?? {});
    if (!body.success) throw httpError(400, body.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
    try {
      const r = await orchestrator.askProposal(id, body.data.question);
      return { ok: true, askId: r.askId, answer: r.answer, asks: proposalAsks(id) };
    } catch (e) {
      if (!(e instanceof AskError)) throw e;
      return reply.code(e.code === 'not_found' ? 404 : e.code === 'agent_error' || e.code === 'read_only' ? 422 : 409).send({ error: e.message, code: e.code });
    }
  });
  app.get<{ Params: { id: string } }>('/api/proposals/:id/asks', async (req) => ({ asks: proposalAsks(proposalId(req.params.id)) }));

  app.get<{ Params: { id: string }; Querystring: { status?: string } }>('/api/tasks/:id/proposals', async (req) => {
    if (!ctx.tasks.get(req.params.id)) throw httpError(404, 'task not found', { code: 'not_found' });
    const status = req.query.status ? req.query.status.split(',') : [];
    if (status.some((s) => !['open', 'approved', 'rejected', 'failed'].includes(s))) throw httpError(400, 'status must be open, approved, rejected or failed');
    return { proposals: ctx.deps.proposals?.list({ coordinatorTaskId: req.params.id, ...(status.length ? { status: status as Proposal['status'][] } : {}) }) ?? [] };
  });

  app.post<{ Params: { id: string } }>('/api/proposals/:id/approve', async (req) => {
    const body = ApproveBody.safeParse(req.body ?? {});
    if (!body.success) throw httpError(400, body.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
    return out(call(() => orchestrator.approveProposal(proposalId(req.params.id), body.data.approvals ? { approvals: body.data.approvals } : {})));
  });

  app.post<{ Params: { id: string } }>('/api/proposals/:id/reject', async (req) => {
    const r = RejectBody.safeParse(req.body ?? {});
    if (!r.success) throw httpError(400, r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
    return out(call(() => orchestrator.rejectProposal(proposalId(req.params.id), r.data.reason)));
  });

  app.post<{ Params: { id: string } }>('/api/coordinators/:id/signoff', async (req) => {
    let r;
    try {
      r = orchestrator.signOffEpic(req.params.id);
    } catch (e) {
      if (e instanceof EpicSignoffError) throw httpError(e.code === 'not_found' ? 404 : e.code === 'not_coordinator' ? 400 : 409, e.message, { code: e.code });
      throw e;
    }
    return { task: ctx.tasks.get(req.params.id), ...r };
  });
}
