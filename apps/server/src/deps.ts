import { DependencyError, type CrossEventStatus } from '@aidev/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from './app.js';

/** B-058: `dependsOn` of POST /api/tasks and the body of POST /api/tasks/:id/deps. */
export const DependsOnBody = z.array(z.object({ taskId: z.string().min(1), kind: z.enum(['after', 'stack']) })).max(20);

const AddDepBody = z.object({ dependsOn: z.string().min(1), kind: z.enum(['after', 'stack']).default('after') });
const DecideBody = z.object({ action: z.enum(['sequence', 'stack', 'ignore', 'approve', 'reject']), first: z.string().min(1).optional() });
const STATUSES = new Set<CrossEventStatus>(['open', 'resolved', 'dismissed']);

/** A DependencyError as an HTTP error (the app's error handler sends `{error, code, hint?}`). */
export function dependencyHttpError(e: DependencyError): Error {
  const status = e.code === 'not_found' || e.code === 'not_a_dependency' ? 404 : ['stack_started', 'already_finished', 'not_open', 'unsupported'].includes(e.code) ? 409 : 400;
  return Object.assign(new Error(e.message), { statusCode: status, extra: { code: e.code, ...(e.code === 'stack_started' ? { hint: 'fork' } : {}) } });
}

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function parse<S extends z.ZodType>(schema: S, body: unknown): z.infer<S> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw badRequest(r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  return r.data;
}

function call<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw e instanceof DependencyError ? dependencyHttpError(e) : e;
  }
}

/**
 * B-058 routes: task dependencies and decisions on cross-session events.
 * - `POST /api/tasks/:id/deps {dependsOn, kind?: after|stack}` → `{deps, waitingOn}`;
 * - `DELETE /api/tasks/:id/deps/:dependsOn` → `{deps, waitingOn}`;
 * - `GET /api/cross-events?status=&kind=&taskId=` → `{crossEvents}` (oldest first);
 * - `POST /api/cross-events/:id/decide {action: sequence|stack|ignore|approve|reject, first?}` → `{crossEvent}`.
 * Errors `{error, code}`: 404 not_found / not_a_dependency; 409 stack_started (+ `hint: 'fork'`), already_finished,
 * not_open; 400 cycle, unknown_dependency, multiple_stack, stack_cross_project, invalid_decision, bad body.
 */
export function registerDepRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { orchestrator } = ctx;
  const result = (taskId: string) => ({ deps: orchestrator.dependencies(taskId), waitingOn: orchestrator.waitingOn(taskId) });

  app.post<{ Params: { id: string } }>('/api/tasks/:id/deps', async (req) => {
    const body = parse(AddDepBody, req.body);
    call(() => orchestrator.addDependency(req.params.id, { taskId: body.dependsOn, kind: body.kind }));
    return result(req.params.id);
  });

  app.delete<{ Params: { id: string; dependsOn: string } }>('/api/tasks/:id/deps/:dependsOn', async (req) => {
    call(() => orchestrator.removeDependency(req.params.id, req.params.dependsOn));
    return result(req.params.id);
  });

  app.get<{ Querystring: { status?: string; kind?: string; taskId?: string } }>('/api/cross-events', async (req) => {
    const store = ctx.deps.crossEvents;
    const q = req.query;
    const status = q.status ? q.status.split(',') : [];
    if (status.some((s) => !STATUSES.has(s as CrossEventStatus))) throw badRequest('status must be open, resolved or dismissed');
    return {
      crossEvents: store?.list({ ...(status.length ? { status: status as CrossEventStatus[] } : {}), ...(q.kind ? { kind: q.kind } : {}), ...(q.taskId ? { taskId: q.taskId } : {}) }) ?? [],
    };
  });

  app.post<{ Params: { id: string } }>('/api/cross-events/:id/decide', async (req) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) throw Object.assign(new Error('cross event not found'), { statusCode: 404, extra: { code: 'not_found' } });
    const body = parse(DecideBody, req.body);
    return { crossEvent: call(() => orchestrator.decideCrossEvent(id, body)) };
  });
}
