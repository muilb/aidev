import { ApprovalsError, AskError, AgentsConfigError, FlowsConfigError, flowAgentIssues, flowAgentNames, flowUsesAgents, loadRoster, withSessionAgents, type ResolvedAgent, loadFlow, loadFlowAt, loadFlows, parseFlow, type FlowDefinition, type FlowIssue, type Project, type Skill, type Task, GateSelfTestError, BaseSyncError, DependencyError, ForkError, GatesConfigError, RerunError, ResumeError, getAuthStatuses, implementerProviderError, isTerminalState, selfTestGate, type ForkOptions, type OrchestratorEvent, type ResumeOptions } from '@aidev/core';
import { basename } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { AppContext } from './app.js';
import { ASK_TYPES, askThread } from './asks.js';
import { iterateAuditJsonl, queryAudit, queryAuditTypes, type AuditFilter } from './auditQuery.js';
import { DependsOnBody, dependencyHttpError, registerDepRoutes } from './deps.js';
import { flowErrors, flowSummary, registerFlowRoutes, unknownFlowGates } from './flows.js';
import { listConfiguredGates } from './gateListing.js';
import { DEFAULT_NEVER_FAILED_MIN_RUNS, queryGateStats } from './gateStats.js';
import { defaultAgents } from './agents.js';
import { aidevWarnings, committedFile, uncommittedAidevFiles, validateRepoPath } from './projects.js';
import { listModels, type ModelRef } from './models.js';
import { defaultReviewerProvider } from './providers.js';
import { parseAgentDefault, validateSettingsPatch } from './settings.js';
import { openSse } from './sse.js';
import { registerSkillRoutes } from './skills.js';
import { buildBoard } from './board.js';
import { registerProposalRoutes } from './proposals.js';
import { buildSummary } from './summary.js';
import { effectiveAgents, taskStepKeys, toTaskView } from './taskView.js';

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.infer<S> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  return r.data;
}

const CreateTaskBody = z.object({
  projectId: z.string().min(1),
  description: z.string().trim().min(1, 'description is required').max(20000),
  skill: z.string().nullish(),
  approvePlan: z.boolean().optional(),
  approvePR: z.boolean().optional(),
  maxIterations: z.number().int().min(1).max(50).nullish(),
  // B-072: token cap (input + output) for this session; absent/null = the skill's, then Settings'.
  budgetCap: z.number().int().min(1).nullish(),
  // B-007: per-task agents; validated by parseAgentDefault (same rules as Settings, D-101).
  implementer: z.record(z.string(), z.unknown()).nullish(),
  reviewer: z.record(z.string(), z.unknown()).nullish(),
  // B-054: a flow by name, or a whole definition for this task; not both.
  flow: z.string().trim().min(1).nullish(),
  flowOverride: z.record(z.string(), z.unknown()).nullish(),
  // B-058: tasks this one waits for (PR_CREATED); `stack` also starts its worktree from that task's branch.
  dependsOn: DependsOnBody.optional(),
  // B-064: `coordinator` = an epic coordinator (read-only turns that only propose; Settings `coordinatorEnabled`).
  kind: z.enum(['session', 'coordinator']).optional(),
});
const ResumeBody = z.object({
  from: z.enum(['REVIEWING', 'IMPLEMENTING']),
  note: z.string().max(20000).nullish(),
  reviewer: z.record(z.string(), z.unknown()).nullish(),
  maxIterations: z.number().int().min(1).max(50).nullish(),
  budgetCap: z.number().int().min(1).nullish(),
});
const ForkBody = z.object({
  at: z.enum(['last_commit', 'base']).optional(),
  description: z.string().trim().min(1).max(20000).optional(),
  implementer: z.record(z.string(), z.unknown()).nullish(),
  reviewer: z.record(z.string(), z.unknown()).nullish(),
  approvePlan: z.boolean().optional(),
  approvePR: z.boolean().optional(),
  maxIterations: z.number().int().min(1).max(50).nullish(),
});
/** ResumeError codes that are the caller's input, not the task's state. */
const RESUME_BAD_REQUEST = new Set<string>(['invalid_reviewer', 'invalid_note', 'invalid_max_iterations', 'invalid_budget_cap']);
/** B-102 (D-176): what the agent should change before the pull request. */
const ChangesBody = z.object({ comment: z.string().trim().min(1, 'say what the agent should change').max(4000) });
const CommentBody = z.object({ comment: z.string().max(5000).optional() });
/** B-106: approvals of a task changed after it was created; `children` = also the sessions of the epic (coordinator only). */
const ApprovalsBody = z.object({ approvePlan: z.boolean().optional(), approvePR: z.boolean().optional(), children: z.boolean().optional() }).strict();
/** B-102: one question to the agent at an approval. */
const AskBody = z.object({ question: z.string().trim().min(1).max(4000) });

/** Events that make the task list worth refreshing (global stream). */
// `agent_question` (B-107): a question to an ended session starts a turn; the page of that session reconnects its stream on it.
const LIST_EVENTS = new Set(['task_created', 'task_state', 'task_finished', 'awaiting_approval', 'approval', 'pr_created', 'task_resumed', 'slots_changed', 'overlap_detected', 'deps_changed', 'task_paused', 'task_unpaused', 'cross_event_decided', 'proposal_decided', 'handoff_proposed', 'handoff_applied', 'proposals_created', 'approvals_changed', 'agent_question']);

/**
 * B-107: after which event an ended task has nothing more to send: its `task_finished`, or the end of a question asked
 * while it was ended (B-102). The task stream ends there (`event: end`) when the task is in a terminal state.
 */
const STREAM_END_TYPES = new Set(['task_finished', 'agent_answer', 'agent_answer_failed']);

/** Wire format shared by the SSE streams and the history endpoint. */
interface WireEvent {
  id: number;
  ts: string;
  type: string;
  data: unknown;
}

function liveToWire(e: OrchestratorEvent): WireEvent {
  const { type, taskId: _taskId, auditId, ts, ...data } = e;
  return { id: auditId, ts, type, data };
}

function isoOrThrow(v: string | undefined, name: string): string | undefined {
  if (!v) return undefined;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new HttpError(400, `${name} is not a valid date`);
  return d.toISOString();
}

function intParam(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : def;
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** Validates a task's `implementer`/`reviewer` body; a missing provider is checked against the role's default. */
function parseTaskAgent(v: Record<string, unknown> | null | undefined, field: 'implementer' | 'reviewer', fallback: string) {
  if (!v) return { provider: null, model: null, effort: null };
  const r = parseAgentDefault({ ...v, provider: v.provider ?? fallback }, field);
  if (r.error) throw new HttpError(400, r.error);
  if (field === 'implementer') {
    const err = implementerProviderError(r.value!.provider);
    if (err) throw new HttpError(400, err);
  }
  return {
    provider: typeof v.provider === 'string' ? r.value!.provider : null,
    model: r.value!.model ?? null,
    effort: r.value!.effort ?? null,
  };
}

export function registerRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { orchestrator, projects, tasks, audit, skills, settings, db, modelCheck } = ctx;

  // B-031: the skill a task uses (resolved one, else the requested one); a started task reads project skills from its
  // worktree (committed files, like the run itself), a queued one from the repo's working directory.
  const skillOf = async (t: Task, p: Project | undefined) => {
    const name = t.resolvedSkill ?? t.skill;
    return name ? skills.get(name, t.worktreePath ?? p?.path) : undefined;
  };
  // B-082: the latest `task_resumed` of a task (its target state and the iteration it resumed at).
  const lastResumedStmt = db.prepare(`SELECT payload FROM audit_events WHERE task_id = ? AND type = 'task_resumed' ORDER BY id DESC LIMIT 1`);
  const lastResumed = (taskId: string): { to: string; iteration: number } | undefined => {
    const row = lastResumedStmt.get(taskId) as { payload: string } | undefined;
    if (!row) return undefined;
    let p: { to?: unknown; iteration?: unknown };
    try {
      p = JSON.parse(row.payload) as typeof p;
    } catch {
      return undefined;
    }
    return typeof p.to === 'string' && typeof p.iteration === 'number' ? { to: p.to, iteration: p.iteration } : undefined;
  };
  const agentCtx = {
    settings,
    env: ctx.env,
    seqOf: (id: string) => tasks.get(id)?.seq,
    skillOf,
    lastResumed,
    // B-115: the session started to run `id` again, if any.
    replacedBy: (id: string) => {
      const by = tasks.list({ rerunOf: id })[0];
      return by ? { id: by.id, seq: by.seq } : undefined;
    },
  };
  const getTask = (id: string) => {
    const t = tasks.get(id);
    if (!t) throw new HttpError(404, 'task not found');
    return t;
  };
  const view = async (id: string) => {
    const t = getTask(id);
    return toTaskView(t, projects.get(t.projectId), orchestrator, settings.get().defaultMaxIterations, agentCtx);
  };
  const guarded = (fn: () => void): void => {
    try {
      fn();
    } catch (e) {
      throw new HttpError(409, e instanceof Error ? e.message : String(e));
    }
  };

  // ------------------------------------------------------------ meta

  app.get('/api/meta', async () => ({ name: 'aidev', fake: ctx.fakeMode !== null, fakeMode: ctx.fakeMode, reviewer: ctx.reviewer }));

  // ------------------------------------------------------------ projects

  app.get('/api/projects', async () => {
    const counts = new Map(
      (db.prepare('SELECT project_id, COUNT(*) AS n FROM tasks GROUP BY project_id').all() as { project_id: string; n: number }[]).map((r) => [r.project_id, r.n]),
    );
    return { projects: projects.list().map((p) => ({ ...p, taskCount: counts.get(p.id) ?? 0 })) };
  });

  app.post('/api/projects', async (req, reply) => {
    const body = parseBody(z.object({ path: z.string().min(1), name: z.string().trim().max(200).optional() }), req.body);
    const v = await validateRepoPath(body.path);
    if ('error' in v) throw new HttpError(400, v.error);
    if (projects.list().some((p) => p.path === v.path)) throw new HttpError(409, 'this repository is already registered');
    const name = body.name || v.path.split(/[\\/]/).filter(Boolean).pop() || v.path;
    void reply.code(201);
    return { project: { ...projects.create({ name, path: v.path }), taskCount: 0 } };
  });

  app.delete<{ Params: { id: string } }>('/api/projects/:id', async (req, reply) => {
    const p = projects.get(req.params.id);
    if (!p) throw new HttpError(404, 'project not found');
    const n = (db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?').get(p.id) as { n: number }).n;
    if (n > 0) throw new HttpError(409, `project has ${n} task(s) and cannot be removed (their history is kept)`);
    db.prepare('DELETE FROM projects WHERE id = ?').run(p.id);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ skills

  registerSkillRoutes(app, ctx); // GET/POST/PUT/DELETE /api/skills* (B-033), skills.ts

  // ------------------------------------------------------------ tasks

  app.get<{ Querystring: { projectId?: string } }>('/api/tasks', async (req) => {
    const list = tasks.list({ projectId: req.query.projectId || undefined }).reverse();
    const byId = new Map(projects.list().map((p) => [p.id, p]));
    const dflt = settings.get().defaultMaxIterations;
    return { tasks: await Promise.all(list.map((t) => toTaskView(t, byId.get(t.projectId), orchestrator, dflt, agentCtx))) };
  });

  const cachedStatus = (m: ModelRef) => {
    const { status, checkedAt, error } = modelCheck.get(m);
    return { status, checkedAt, ...(error ? { error } : {}) };
  };

  /** The first role whose effective model is cached `unavailable`, as the 422 body (B-010, D-108). */
  const unavailableAgent = (sel: Record<string, string | null>, roles: readonly ('implementer' | 'reviewer')[] = ['implementer', 'reviewer'], skill?: Skill) => {
    const eff = effectiveAgents(sel as never, settings, ctx.env, skill);
    for (const role of roles) {
      const { provider, model } = eff[role];
      if (!model || modelCheck.get({ provider: provider as ModelRef['provider'], model }).status !== 'unavailable') continue;
      const rows = listModels(settings.get(), cachedStatus).filter((m) => m.provider === provider && m.model !== model && m.status !== 'unavailable' && (m.status === 'available' || m.enabled));
      rows.sort((a, b) => Number(b.status === 'available') - Number(a.status === 'available'));
      return { error: `model "${model}" is not available for ${provider} (${role}); pick another model`, role, provider, model, suggestions: rows.map((m) => m.model) };
    }
    return null;
  };

  /**
   * B-108: the first roster agent a flow names whose model is cached `unavailable`, as a 422 body. `implementer` / `reviewer`
   * from Settings stand for the session's own agents (`withSessionAgents`), which `unavailableAgent` has already checked.
   */
  const unavailableFlowAgent = (agents: { roster: ResolvedAgent[]; names: string[] }, sel: Record<string, string | null>, skill?: Skill) => {
    const eff = effectiveAgents(sel as never, settings, ctx.env, skill);
    const pick = (e: { provider: string; model: string | null; effort: string | null }) => ({ provider: e.provider, ...(e.model ? { model: e.model } : {}), ...(e.effort ? { effort: e.effort } : {}) });
    const roster = new Map(withSessionAgents(agents.roster, { implementer: pick(eff.implementer), reviewer: pick(eff.reviewer) }).map((a) => [a.name, a]));
    for (const name of agents.names) {
      const a = roster.get(name);
      if (!a?.model || modelCheck.get({ provider: a.provider, model: a.model }).status !== 'unavailable') continue;
      const where = a.source === 'default' ? 'Settings' : a.source === 'global' ? '~/.aidev/agents.yaml' : '.aidev/agents.yaml';
      const suggestions = listModels(settings.get(), cachedStatus).filter((m) => m.provider === a.provider && m.model !== a.model && m.status !== 'unavailable' && (m.status === 'available' || m.enabled)).map((m) => m.model);
      return { error: `model "${a.model}" is not available for ${a.provider} (agent "${name}" of the flow, from ${where}); give that agent another model`, agent: name, provider: a.provider, model: a.model, suggestions };
    }
    return null;
  };

  /** B-111 (D-182): what to do about a flow or agent that exists only in the working directory. */
  const COMMIT_AIDEV = 'Commit the .aidev folder (git add .aidev, then git commit) and create the session again.';

  /**
   * B-054: the flow a new task asked for. `flow` (a name) is loaded from the repo's working directory first (built-in, global,
   * project) and then as committed at HEAD, which is what the session runs (B-111, D-182: a flow or agent that is only in the
   * working directory is a 400 `not_committed`); `flowOverride` is validated with parseFlow; both are then checked for gate
   * names gates.yaml does not know.
   * Neither: nothing stored, the Decider chooses when the task runs. Problems are a 400 body `{error, issues?}`.
   */
  const resolveFlowChoice = async (
    body: { flow?: string | null; flowOverride?: Record<string, unknown> | null },
    repoPath: string,
    chosenSkill: Skill | undefined,
  ): Promise<{ flow: string | null; flowDef: string | null; reply?: { error: string; /** B-111: `not_committed` = only a commit of `.aidev/` is missing. */ code?: 'not_committed'; issues?: FlowIssue[] }; /** B-108: the roster and the agents the flow names. */ agents?: { roster: ResolvedAgent[]; names: string[] } }> => {
    const none = { flow: null, flowDef: null };
    if (body.flow && body.flowOverride) return { ...none, reply: { error: 'send either flow or flowOverride, not both' } };
    if (!body.flow && !body.flowOverride) return none;
    const allowFlowsWithoutReview = settings.get().allowFlowsWithoutReview;
    let def: FlowDefinition;
    if (body.flow) {
      try {
        def = await loadFlow(body.flow, { env: ctx.env, repoPath, allowFlowsWithoutReview });
      } catch (e) {
        if (e instanceof FlowsConfigError) return { ...none, reply: { error: `flow "${body.flow}" is unknown or invalid`, issues: e.issues } };
        throw e;
      }
      // B-111 (D-182): the session reads the flow in its worktree, which is made from the last commit. A flow that is only
      // in the working directory passed the check above and then failed every session at its first step (config_error).
      // From here on the committed definition is the one that is checked, because it is the one that runs.
      try {
        def = await loadFlowAt(body.flow, { env: ctx.env, allowFlowsWithoutReview, readProjectFile: (file) => committedFile(repoPath, `.aidev/flows/${file}`) });
      } catch (e) {
        if (!(e instanceof FlowsConfigError)) throw e;
        const missing = e.issues.some((i) => i.message.startsWith('unknown flow'));
        return {
          ...none,
          reply: {
            error: missing
              ? `flow "${body.flow}" is not committed yet: it is in .aidev/flows of your working directory, but a session runs on the last commit. ${COMMIT_AIDEV}`
              : `the committed version of flow "${body.flow}" is not valid (your working directory has a newer one), and a session runs on the last commit. ${COMMIT_AIDEV}`,
            code: 'not_committed',
            ...(missing ? {} : { issues: e.issues }),
          },
        };
      }
    } else {
      const r = parseFlow(body.flowOverride, 'flowOverride', { allowFlowsWithoutReview });
      if (!r.flow) return { ...none, reply: { error: 'invalid flowOverride', issues: r.issues } };
      def = r.flow;
    }
    let unknown: FlowIssue[];
    try {
      unknown = await unknownFlowGates(def, repoPath, chosenSkill ? [chosenSkill] : await skills.list(repoPath));
    } catch (e) {
      if (e instanceof GatesConfigError) return { ...none, reply: { error: e.message } };
      throw e;
    }
    if (unknown.length > 0) return { ...none, reply: { error: 'the flow uses gates that are not defined', issues: unknown } };
    // B-066: every agent a step names must be in the roster (Settings defaults, built-in flow agents, agents.yaml).
    // B-111 (D-182): the project's agents.yaml is read as committed, like the flow: that is the file the session will have.
    let agents: { roster: ResolvedAgent[]; names: string[] } | undefined;
    if (flowUsesAgents(def)) {
      const defaults = defaultAgents(settings);
      /** The same check against the working directory: true = only a commit is missing. */
      const fineLocally = async () => {
        const local = await loadRoster({ env: ctx.env, repoPath, defaults }).catch(() => undefined);
        return !!local && flowAgentIssues(def, local, def.name).length === 0;
      };
      let roster;
      try {
        roster = await loadRoster({ env: ctx.env, defaults, readProjectFile: () => committedFile(repoPath, '.aidev/agents.yaml') });
      } catch (e) {
        if (!(e instanceof AgentsConfigError)) throw e;
        if (await fineLocally()) return { ...none, reply: { error: `the committed version of .aidev/agents.yaml is not valid (your working directory has a newer one), and a session runs on the last commit. ${COMMIT_AIDEV}`, code: 'not_committed', issues: e.issues } };
        return { ...none, reply: { error: 'agents.yaml is invalid', issues: e.issues } };
      }
      const bad = flowAgentIssues(def, roster, def.name);
      if (bad.length > 0) {
        if (await fineLocally()) return { ...none, reply: { error: `the flow uses agents that are not committed yet: .aidev/agents.yaml of your working directory defines them, but a session runs on the last commit. ${COMMIT_AIDEV}`, code: 'not_committed', issues: bad } };
        return { ...none, reply: { error: 'the flow uses agents that are not defined', issues: bad } };
      }
      agents = { roster, names: flowAgentNames(def) };
    }
    return { ...(body.flow ? { flow: body.flow, flowDef: null } : { flow: null, flowDef: JSON.stringify(def) }), ...(agents ? { agents } : {}) };
  };

  /** B-110: a session created without agents of its own (what a coordinator's split creates): Settings decide. */
  const NO_TASK_AGENTS = { implementerProvider: null, implementerModel: null, implementerEffort: null, reviewerProvider: null, reviewerModel: null, reviewerEffort: null };

  app.post('/api/tasks', async (req, reply) => {
    const body = parseBody(CreateTaskBody, req.body);
    if (!projects.get(body.projectId)) throw new HttpError(400, 'project not found');
    const coordinator = body.kind === 'coordinator';
    // B-064 (Q24): off by default; a coordinator runs no flow itself, so it takes no skill or dependencies.
    if (coordinator && !settings.get().coordinatorEnabled) {
      return reply.code(409).send({ error: 'the coordinator is turned off; enable it in Settings (coordinatorEnabled) first', code: 'coordinator_disabled' });
    }
    // B-091 (D-164): no cap on active coordinators any more — a waiting coordinator holds no maxParallel slot, so it can
    // never keep its own sessions from starting (the old `maxParallel − 1` limit, 409 coordinator_slots, is gone).
    // B-110 (D-181): `flow` / `flowOverride` of a coordinator is the flow of the sessions it creates (a part of a split that
    // names its own flow keeps it). It is checked here like a session's flow, so a wrong name fails now, not in every session.
    if (coordinator && (body.dependsOn?.length || (body.skill && body.skill.trim().toLowerCase() !== 'auto'))) {
      throw new HttpError(400, 'a coordinator task takes no skill or dependsOn');
    }
    const wanted = body.skill?.trim();
    const skill = !wanted || wanted.toLowerCase() === 'auto' ? null : wanted;
    const chosenSkill = skill ? await skills.get(skill, projects.get(body.projectId)!.path) : undefined;
    if (skill && !chosenSkill) throw new HttpError(400, `unknown skill: ${skill}`);
    // B-111 (D-182): like a flow, a project skill that is only in the working directory would end the session at its first
    // step (`unknown skill`), because the session reads the last commit. A global skill of the same name would run instead.
    if (chosenSkill?.source === 'project' && (await committedFile(projects.get(body.projectId)!.path, `.aidev/skills/${chosenSkill.name}/skill.yaml`)) === null && !(await skills.get(chosenSkill.name))) {
      return reply.code(400).send({ error: `skill "${chosenSkill.name}" is not committed yet: it is in .aidev/skills of your working directory, but a session runs on the last commit. ${COMMIT_AIDEV}`, code: 'not_committed' });
    }
    const flowChoice = await resolveFlowChoice(body, projects.get(body.projectId)!.path, chosenSkill);
    if (flowChoice.reply) return reply.code(400).send(flowChoice.reply);
    const impl = parseTaskAgent(body.implementer, 'implementer', 'claude');
    const rev = parseTaskAgent(body.reviewer, 'reviewer', defaultReviewerProvider(settings));
    // B-010: a model whose last check said `unavailable` blocks creation; `unchecked` never does.
    const sel = { implementerProvider: impl.provider, implementerModel: impl.model, implementerEffort: impl.effort, reviewerProvider: rev.provider, reviewerModel: rev.model, reviewerEffort: rev.effort, ...(coordinator ? { kind: 'coordinator' } : {}) };
    // A coordinator runs no review: only its own model is checked (B-108: Settings `defaultCoordinator` counts).
    const blocked = unavailableAgent(sel as Record<string, string | null>, coordinator ? ['implementer'] : undefined, chosenSkill);
    if (blocked) return reply.code(422).send(blocked);
    // B-108: so is the model of every roster agent the flow names (agents.yaml), which used to fail only mid-run.
    // B-110: the sessions of an epic are created without agents of their own, so its flow is checked against Settings.
    const blockedAgent = flowChoice.agents && unavailableFlowAgent(flowChoice.agents, (coordinator ? NO_TASK_AGENTS : sel) as Record<string, string | null>, chosenSkill);
    if (blockedAgent) return reply.code(422).send(blockedAgent);
    const warnings = await aidevWarnings(projects.get(body.projectId)!.path).catch(() => []);
    const taskInput = {
      projectId: body.projectId,
      description: body.description,
      skill,
      // B-031 (Q9c): "the task chose" = the field is in the body. Else the explicitly chosen skill, else off.
      // A skill picked by the Decider at run time (`auto`) cannot set approvals (they are fixed at creation).
      approvePlan: body.approvePlan ?? chosenSkill?.approvals?.plan ?? false,
      approvePR: body.approvePR ?? chosenSkill?.approvals?.pr ?? false,
      maxIterations: body.maxIterations ?? null,
      budgetCap: body.budgetCap ?? null,
      implementerProvider: impl.provider,
      implementerModel: impl.model,
      implementerEffort: impl.effort,
      reviewerProvider: rev.provider,
      reviewerModel: rev.model,
      reviewerEffort: rev.effort,
      flow: flowChoice.flow,
      flowDef: flowChoice.flowDef,
      ...(coordinator ? { kind: 'coordinator' as const } : {}),
    };
    let task: Task;
    try {
      task = orchestrator.createTask(taskInput, { dependsOn: body.dependsOn });
    } catch (e) {
      throw e instanceof DependencyError ? dependencyHttpError(e) : e;
    }
    // Recorded right after creation (still synchronous, so before the task's first event).
    if (warnings.length > 0) audit.append({ taskId: task.id, actor: 'system', type: 'task_warning', payload: { warnings } });
    void reply.code(201);
    return { task: await view(task.id), warnings };
  });

  /**
   * B-023: fork a task. Body `{at?: 'last_commit'|'base', description?, implementer?, reviewer?, approvePlan?, approvePR?, maxIterations?}`;
   * what is not given is copied from the source (agents raw, D-108). 201 `{task}`; 404 unknown task, 400 bad body/agent,
   * 422 model cached `unavailable` (D-110), 409 `{error, code: no_commit|no_base}`. The source task is not touched.
   */
  app.post<{ Params: { id: string } }>('/api/tasks/:id/fork', async (req, reply) => {
    const src = getTask(req.params.id);
    const body = parseBody(ForkBody, req.body);
    const opts: ForkOptions = { at: body.at };
    if (body.description) opts.description = body.description;
    if (body.approvePlan !== undefined) opts.approvePlan = body.approvePlan;
    if (body.approvePR !== undefined) opts.approvePR = body.approvePR;
    if (body.maxIterations !== undefined) opts.maxIterations = body.maxIterations ?? null;
    if (body.implementer) opts.implementer = parseTaskAgent(body.implementer, 'implementer', 'claude');
    if (body.reviewer) opts.reviewer = parseTaskAgent(body.reviewer, 'reviewer', defaultReviewerProvider(settings));
    const impl = opts.implementer ?? { provider: src.implementerProvider, model: src.implementerModel, effort: src.implementerEffort };
    const rev = opts.reviewer ?? { provider: src.reviewerProvider, model: src.reviewerModel, effort: src.reviewerEffort };
    const blocked = unavailableAgent({ implementerProvider: impl.provider, implementerModel: impl.model, implementerEffort: impl.effort, reviewerProvider: rev.provider, reviewerModel: rev.model, reviewerEffort: rev.effort });
    if (blocked) return reply.code(422).send(blocked);
    try {
      const task = orchestrator.forkTask(src.id, opts);
      void reply.code(201);
      return { task: await view(task.id) };
    } catch (e) {
      if (!(e instanceof ForkError)) throw e;
      return reply.code(e.code === 'not_found' ? 404 : 409).send({ error: e.message, code: e.code });
    }
  });

  /**
   * B-115 (D-185): `POST /api/tasks/:id/rerun` → 201 `{task, warnings}`: run a FAILED or STOPPED session again from the start.
   * A new session with the same settings starts on the commit the repository is at now and takes the old one's place (epic,
   * dependencies, the sessions that waited for it). The old session is not touched. The same checks as at creation run first
   * (skill, flow and agents as committed, models). Errors `{error, code}`: 404 not_found; 409 coordinator | not_ended |
   * finished | already_rerun | no_project; 400 as `POST /api/tasks` (e.g. not_committed); 422 model unavailable.
   */
  app.post<{ Params: { id: string } }>('/api/tasks/:id/rerun', async (req, reply) => {
    const src = getTask(req.params.id);
    const blocker = orchestrator.rerunCheck(src.id);
    const project = projects.get(src.projectId);
    if (!blocker && !project) return reply.code(409).send({ error: 'the project of this session no longer exists', code: 'no_project' });
    if (!blocker && project) {
      const chosenSkill = src.skill ? await skills.get(src.skill, project.path) : undefined;
      if (src.skill && !chosenSkill) throw new HttpError(400, `unknown skill: ${src.skill}`);
      if (chosenSkill?.source === 'project' && (await committedFile(project.path, `.aidev/skills/${chosenSkill.name}/skill.yaml`)) === null && !(await skills.get(chosenSkill.name))) {
        return reply.code(400).send({ error: `skill "${chosenSkill.name}" is not committed yet: it is in .aidev/skills of your working directory, but a session runs on the last commit. ${COMMIT_AIDEV}`, code: 'not_committed' });
      }
      const flowChoice = await resolveFlowChoice(src.flowDef ? { flowOverride: JSON.parse(src.flowDef) as Record<string, unknown> } : { flow: src.flow }, project.path, chosenSkill);
      if (flowChoice.reply) return reply.code(400).send(flowChoice.reply);
      const sel = { implementerProvider: src.implementerProvider, implementerModel: src.implementerModel, implementerEffort: src.implementerEffort, reviewerProvider: src.reviewerProvider, reviewerModel: src.reviewerModel, reviewerEffort: src.reviewerEffort };
      const blocked = unavailableAgent(sel, undefined, chosenSkill);
      if (blocked) return reply.code(422).send(blocked);
      const blockedAgent = flowChoice.agents && unavailableFlowAgent(flowChoice.agents, sel, chosenSkill);
      if (blockedAgent) return reply.code(422).send(blockedAgent);
    }
    try {
      const warnings = project ? await aidevWarnings(project.path).catch(() => []) : [];
      const task = orchestrator.rerun(src.id);
      if (warnings.length > 0) audit.append({ taskId: task.id, actor: 'system', type: 'task_warning', payload: { warnings } });
      void reply.code(201);
      return { task: await view(task.id), warnings };
    } catch (e) {
      if (!(e instanceof RerunError)) throw e;
      return reply.code(e.code === 'not_found' ? 404 : 409).send({ error: e.message, code: e.code });
    }
  });

  registerDepRoutes(app, ctx); // B-058: /api/tasks/:id/deps, /api/cross-events (deps.ts)
  registerProposalRoutes(app, ctx); // B-063: /api/tasks/:id/proposals, /api/proposals/:id/{approve,reject} (proposals.ts)

  app.get<{ Params: { id: string } }>('/api/tasks/:id', async (req) => ({ task: await view(req.params.id) }));

  /**
   * B-106 (D-177): `POST /api/tasks/:id/approvals {approvePlan?, approvePR?, children?}` → `{task, changed, skipped}`: change
   * which approvals a task asks for after it was created (at least one flag). The approval step reads the flags when it is
   * reached, so a queued or running session follows the change; a step already passed is not asked again. On a coordinator
   * the flags are the default of its later splits; `children: true` also changes every session of the epic that has not
   * created its PR (`changed` = task ids, `skipped` = `{taskId, reason: 'finished' | 'waiting'}`). Errors `{error, code}`:
   * 404 not_found; 409 finished (the session created its PR), waiting (it waits for that approval now); 400 bad body.
   */
  app.post<{ Params: { id: string } }>('/api/tasks/:id/approvals', async (req, reply) => {
    const body = parseBody(ApprovalsBody, req.body);
    if (body.approvePlan === undefined && body.approvePR === undefined) throw new HttpError(400, 'give approvePlan, approvePR or both');
    try {
      const r = orchestrator.setApprovals(
        req.params.id,
        { ...(body.approvePlan !== undefined ? { approvePlan: body.approvePlan } : {}), ...(body.approvePR !== undefined ? { approvePR: body.approvePR } : {}) },
        { children: body.children === true },
      );
      return { task: await view(r.task.id), changed: r.changed, skipped: r.skipped };
    } catch (e) {
      if (!(e instanceof ApprovalsError)) throw e;
      return reply.code(e.code === 'not_found' ? 404 : 409).send({ error: e.message, code: e.code });
    }
  });

  app.post<{ Params: { id: string } }>('/api/tasks/:id/plan/approve', async (req) => {
    getTask(req.params.id);
    guarded(() => orchestrator.approvePlan(req.params.id));
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/plan/reject', async (req) => {
    getTask(req.params.id);
    const { comment } = parseBody(CommentBody, req.body);
    if (!comment?.trim()) throw new HttpError(400, 'a comment is required when rejecting a plan');
    guarded(() => orchestrator.rejectPlan(req.params.id, comment.trim()));
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/pr/approve', async (req) => {
    getTask(req.params.id);
    guarded(() => orchestrator.approvePR(req.params.id));
    return { ok: true };
  });
  /**
   * B-102 (D-176): `POST /api/tasks/:id/pr/request-changes {comment}`: at the PR approval, send the change back to the agent.
   * One more implement round with `comment`, then gates, review and the PR approval again; the task does not end.
   * 400 empty / too long comment; 409 when the task is not waiting for the PR approval or the agent is answering a question.
   */
  app.post<{ Params: { id: string } }>('/api/tasks/:id/pr/request-changes', async (req) => {
    getTask(req.params.id);
    const { comment } = parseBody(ChangesBody, req.body);
    guarded(() => orchestrator.requestPRChanges(req.params.id, comment));
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/pr/reject', async (req) => {
    getTask(req.params.id);
    const { comment } = parseBody(CommentBody, req.body);
    guarded(() => orchestrator.rejectPR(req.params.id, comment?.trim() || undefined));
    return { ok: true };
  });
  /**
   * B-102 (D-172): ask the agent a question while the task waits for a plan / PR approval. Waits for the answer (one agent
   * turn). 409 + `code` when it cannot be asked (`not_waiting`, `ask_in_progress`, `limit`, `budget`, `stopped`), 422 + `code`
   * when the agent gave no usable answer (`agent_error`, `read_only`). The task is unchanged in every case.
   */
  app.post<{ Params: { id: string } }>('/api/tasks/:id/ask', async (req, reply) => {
    getTask(req.params.id);
    const { question } = parseBody(AskBody, req.body);
    try {
      const r = await orchestrator.ask(req.params.id, question);
      return { ok: true, askId: r.askId, answer: r.answer, asks: askThread(ctx.audit.list({ taskId: req.params.id, types: [...ASK_TYPES] })) };
    } catch (e) {
      if (!(e instanceof AskError)) throw e;
      return reply.code(e.code === 'agent_error' || e.code === 'read_only' ? 422 : 409).send({ error: e.message, code: e.code });
    }
  });
  /** B-102: the questions asked at the approval the task waits for now (or its last one), oldest first. */
  app.get<{ Params: { id: string } }>('/api/tasks/:id/asks', async (req) => {
    getTask(req.params.id);
    return { asks: askThread(ctx.audit.list({ taskId: req.params.id, types: [...ASK_TYPES] })) };
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/stop', async (req) => {
    const t = getTask(req.params.id);
    if (isTerminalState(t.state)) throw new HttpError(409, `task already ${t.state}`);
    if (!orchestrator.stop(t.id)) throw new HttpError(409, 'task cannot be stopped right now (PR creation has started or it is not running)');
    return { ok: true };
  });

  /**
   * B-021: resume a FAILED/STOPPED task (D-103, D-114). Body `{from, note?, reviewer?: {provider?, model?, effort?}, maxIterations?, budgetCap?}`.
   * 202 `{ok, task, discardsUncommitted: true}`: the run is queued; resuming discards uncommitted changes in the worktree
   * (reset --hard + clean -fd), which the UI must warn about. Errors: 404 not_found, 400 invalid_reviewer / bad body,
   * 422 reviewer model cached `unavailable`, 409 `{error, code}` for every other ResumeError
   * (`budget_exhausted`: the token cap is used up and no higher `budgetCap` was given; B-072).
   */
  app.post<{ Params: { id: string } }>('/api/tasks/:id/resume', async (req, reply) => {
    const task = getTask(req.params.id);
    const body = parseBody(ResumeBody, req.body);
    const opts: ResumeOptions = { from: body.from };
    const note = body.note?.trim();
    if (note) opts.note = note;
    if (body.maxIterations != null) opts.maxIterations = body.maxIterations;
    if (body.budgetCap != null) opts.budgetCap = body.budgetCap;
    if (body.reviewer) {
      const current = effectiveAgents(task, settings, ctx.env).reviewer;
      const r = parseTaskAgent(body.reviewer, 'reviewer', current.provider);
      const v = body.reviewer;
      opts.reviewer = {
        ...(r.provider ? { provider: r.provider } : {}),
        ...(v.model !== undefined ? { model: r.model } : {}),
        ...(v.effort !== undefined ? { effort: r.effort } : {}),
      };
      // B-010: the model the reviewer would run with after the override (a new provider drops the old model).
      const switched = r.provider !== null && r.provider !== current.provider;
      const sel = {
        reviewerProvider: r.provider ?? task.reviewerProvider,
        reviewerModel: v.model !== undefined ? r.model : switched ? null : task.reviewerModel,
        reviewerEffort: v.effort !== undefined ? r.effort : switched ? null : task.reviewerEffort,
      };
      const blocked = unavailableAgent({ ...sel, implementerProvider: task.implementerProvider, implementerModel: task.implementerModel, implementerEffort: task.implementerEffort }, ['reviewer']);
      if (blocked) return reply.code(422).send(blocked);
    }
    try {
      const t = await orchestrator.resume(task.id, opts);
      void reply.code(202);
      return { ok: true, task: await view(t.id), discardsUncommitted: true, warning: 'Resuming discards uncommitted changes in the task worktree (reset --hard + clean -fd).' };
    } catch (e) {
      if (!(e instanceof ResumeError)) throw e;
      const status = e.code === 'not_found' ? 404 : RESUME_BAD_REQUEST.has(e.code) ? 400 : 409;
      return reply.code(status).send({ error: e.message, code: e.code });
    }
  });

  /**
   * B-059: sync a running task onto its advanced base. Body `{fetch?: boolean, confirm?: boolean}`. The new base is the
   * tip the harness fetches from the remote in this request (`fetch: false`, no remote or a failed fetch → not
   * advanced), or for a stacked task the last audited commit of the task it is stacked on. 202 `{advanced: true, from,
   * to, branch, confirmedFiles?}` = queued, the harness rebases at the next step boundary; 200 `{advanced: false,
   * reason, detail?}` = nothing queued. 404 unknown task; 409 `{error, code: terminal|not_running|too_late|unsupported}`
   * (`terminal`/`too_late` carry `hint: 'fork'`), or 409 `{error, code: 'needs_confirmation', files, from, to, branch}`
   * when the new base changes test files or `.aidev/**` — send again with `confirm: true` to queue it.
   */
  app.post<{ Params: { id: string } }>('/api/tasks/:id/sync-base', async (req, reply) => {
    const task = getTask(req.params.id);
    const body = parseBody(z.object({ fetch: z.boolean().optional(), confirm: z.boolean().optional() }), req.body);
    try {
      const r = await orchestrator.requestBaseSync(task.id, { ...(body.fetch === false ? { fetch: false } : {}), ...(body.confirm ? { confirm: true } : {}) });
      if (r.advanced) void reply.code(202);
      return r;
    } catch (e) {
      if (!(e instanceof BaseSyncError)) throw e;
      const hint = e.code === 'terminal' || e.code === 'too_late' ? { hint: 'fork' } : {};
      return reply.code(e.code === 'not_found' ? 404 : 409).send({ error: e.message, code: e.code, ...hint, ...(e.sync ?? {}) });
    }
  });

  app.get<{ Params: { id: string }; Querystring: { afterId?: string; limit?: string } }>('/api/tasks/:id/history', async (req) => {
    getTask(req.params.id);
    const afterId = intParam(req.query.afterId, 0, 0, Number.MAX_SAFE_INTEGER);
    const events = audit.list({ taskId: req.params.id, afterId, limit: intParam(req.query.limit, 5000, 1, 20000) });
    return { events: events.map((e): WireEvent & { actor: string } => ({ id: e.id, ts: e.ts, actor: e.actor, type: e.type, data: e.payload })) };
  });

  app.get<{ Params: { id: string } }>('/api/tasks/:id/diff', async (req) => {
    getTask(req.params.id);
    const { items } = queryAudit(db, { taskId: req.params.id, type: 'diff' }, { limit: 1, offset: 0, order: 'desc' });
    const e = items[0];
    if (!e) return { diff: null };
    const p = e.payload as { iteration: number; diff: { patch: string; files: string[]; linesChanged: number }; truncated: boolean };
    return { diff: { iteration: p.iteration, ...p.diff, truncated: p.truncated } };
  });

  app.get<{ Params: { id: string } }>('/api/tasks/:id/summary', async (req) => {
    const t = getTask(req.params.id);
    const keys = await taskStepKeys(t, projects.get(t.projectId), ctx.env, settings.get().allowFlowsWithoutReview);
    return buildSummary(audit.list({ taskId: req.params.id, limit: 1_000_000 }), keys);
  });

  app.get<{ Querystring: { projectId?: string; minRuns?: string } }>('/api/harness/gates', async (req) => {
    const { projectId } = req.query;
    if (projectId && !projects.get(projectId)) throw new HttpError(404, 'project not found');
    return queryGateStats(db, { projectId: projectId || undefined, minRuns: intParam(req.query.minRuns, DEFAULT_NEVER_FAILED_MIN_RUNS, 1, 100000) });
  });

  /**
   * B-054: flows = built-in ∪ ~/.aidev/flows ∪ <repo>/.aidev/flows (working directory, D-102/D-128; the task itself reads the committed
   * copy). `errors` lists the invalid files; such a name is absent from `flows` (never silently replaced).
   */
  registerFlowRoutes(app, ctx); // GET /api/flows/:name, POST /api/flows (B-056), flows.ts

  app.get<{ Querystring: { projectId?: string } }>('/api/flows', async (req) => {
    const { projectId } = req.query;
    const project = projectId ? projects.get(projectId) : undefined;
    if (projectId && !project) throw new HttpError(404, 'project not found');
    const r = await loadFlows({ env: ctx.env, repoPath: project?.path, allowFlowsWithoutReview: settings.get().allowFlowsWithoutReview });
    // B-111 (D-182): a project flow that is not in the last commit (`new`) cannot run; one edited since runs as committed.
    const dirty = project ? await uncommittedAidevFiles(project.path) : new Map<string, 'new' | 'changed'>();
    const uncommitted = (f: (typeof r.flows)[number]) => (f.source === 'project' ? dirty.get(`.aidev/flows/${basename(f.file)}`) : undefined);
    return { flows: r.flows.map((f) => ({ ...flowSummary(f), ...(uncommitted(f) ? { uncommitted: uncommitted(f) } : {}) })), errors: flowErrors(r.errors) };
  });

  /** B-065 (Q9b, read-only): roster = Settings defaults ∪ ~/.aidev/agents.yaml ∪ <repo>/.aidev/agents.yaml, the latter read from the working directory (D-102). Invalid file → 422 with per-field issues. */
  app.get<{ Querystring: { projectId?: string } }>('/api/agents', async (req, reply) => {
    const { projectId } = req.query;
    const project = projectId ? projects.get(projectId) : undefined;
    if (projectId && !project) throw new HttpError(404, 'project not found');
    try {
      // B-070: loadRoster adds the built-in flow agents (`tester`, `builder`, source `default`) unless Settings or a file overrides them (D-149).
      const agents = await loadRoster({ env: ctx.env, repoPath: project?.path, defaults: defaultAgents(settings) });
      // B-111 (D-182): the project's agents.yaml as it stands against the last commit (a session reads the committed file).
      const dirty = project ? (await uncommittedAidevFiles(project.path)).get('.aidev/agents.yaml') : undefined;
      return { agents, ...(dirty ? { uncommitted: dirty } : {}) };
    } catch (e) {
      if (e instanceof AgentsConfigError) return reply.code(422).send({ error: e.message, issues: e.issues });
      throw e;
    }
  });

  /** B-047b: gates defined in gates.yaml (working directory); no file → empty list, invalid file → 422. */
  app.get<{ Params: { id: string } }>('/api/projects/:id/gates', async (req) => {
    const p = projects.get(req.params.id);
    if (!p) throw new HttpError(404, 'project not found');
    try {
      return { gates: await listConfiguredGates(p.path) };
    } catch (e) {
      if (e instanceof GatesConfigError) throw new HttpError(422, e.message);
      throw e;
    }
  });

  /** B-045: run a gate on its fixtures (<repo>/.aidev/gates/fixtures/<name>/{pass,fail}); gates.yaml read from the working directory. */
  app.post<{ Params: { id: string; name: string } }>('/api/projects/:id/gates/:name/test', async (req) => {
    const p = projects.get(req.params.id);
    if (!p) throw new HttpError(404, 'project not found');
    try {
      return await selfTestGate(p.path, req.params.name);
    } catch (e) {
      if (e instanceof GateSelfTestError) throw new HttpError(e.code === 'gate_not_found' ? 404 : 400, e.message);
      if (e instanceof GatesConfigError) throw new HttpError(422, e.message);
      throw e;
    }
  });

  // ------------------------------------------------------------ SSE

  app.get<{ Params: { id: string }; Querystring: { since?: string } }>('/api/tasks/:id/events', async (req, reply) => {
    const taskId = getTask(req.params.id).id;
    const header = req.headers['last-event-id'];
    const sinceRaw = (Array.isArray(header) ? header[0] : header) ?? req.query.since;
    let last = intParam(sinceRaw, 0, 0, Number.MAX_SAFE_INTEGER);
    const sse = openSse(req, reply, ctx.sseHeartbeatMs, ctx.sse);
    // Subscribe and replay in the same synchronous turn so no event falls between the two.
    const unsubscribe = orchestrator.subscribe((e) => {
      if (e.taskId !== taskId || e.auditId <= last) return;
      last = e.auditId;
      sse.send({ id: e.auditId, data: liveToWire(e) });
      // The stream is complete once the task is finished, or once a question to an ended task is answered (B-107); the
      // client then watches `/api/events` and reconnects when the task does something again.
      if (e.type === 'task_finished' || (STREAM_END_TYPES.has(e.type) && isTerminalState(getTask(taskId).state))) sse.end();
    });
    sse.onClose(unsubscribe);
    const replay = audit.list({ taskId, afterId: last });
    for (const e of replay) {
      last = e.id;
      sse.send({ id: e.id, data: { id: e.id, ts: e.ts, type: e.type, data: e.payload } satisfies WireEvent });
    }
    // B-021: end only when the replay ends with task_finished (B-107: or with the answer to a question asked after it)
    // and the task is still terminal; a resumed task has an earlier task_finished in its history but keeps streaming
    // (its live task_finished ends it above). A question being answered right now keeps it open until the answer.
    if (STREAM_END_TYPES.has(replay.at(-1)?.type ?? '') && isTerminalState(getTask(taskId).state)) sse.end();
  });

  app.get('/api/events', async (req, reply) => {
    const sse = openSse(req, reply, ctx.sseHeartbeatMs, ctx.sse);
    sse.onClose(
      orchestrator.subscribe((e) => {
        if (LIST_EVENTS.has(e.type)) sse.send({ data: { type: e.type, taskId: e.taskId } });
      }),
    );
    // B-026: scheduler occupancy, `{type: 'slots_changed', running, max, queued}` (no taskId).
    sse.onClose(
      orchestrator.subscribeSlots((e) => {
        if (LIST_EVENTS.has(e.type)) sse.send({ data: e });
      }),
    );
    sse.send({ data: { type: 'hello' } });
  });

  /** B-061: live board (sessions, open cross events, gate locks, harness log). */
  app.get<{ Querystring: { projectId?: string } }>('/api/board', async (req) =>
    buildBoard(ctx, req.query.projectId || undefined, (t) => toTaskView(t, projects.get(t.projectId), orchestrator, settings.get().defaultMaxIterations, agentCtx)),
  );

  /** B-026: `{running, max, queued}` — tasks running, the maxParallel setting, tasks waiting in the queue. */
  app.get('/api/slots', async () => orchestrator.slots());

  // ------------------------------------------------------------ audit

  const auditFilter = (q: Record<string, string | undefined>): AuditFilter => ({
    taskId: q.taskId || undefined,
    projectId: q.projectId || undefined,
    from: isoOrThrow(q.from, 'from'),
    to: isoOrThrow(q.to, 'to'),
    actor: q.actor || undefined,
    type: q.type || undefined,
  });

  app.get<{ Querystring: Record<string, string | undefined> }>('/api/audit', async (req) => {
    const q = req.query;
    const limit = intParam(q.limit, 50, 1, 500);
    const offset = intParam(q.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const { total, items } = queryAudit(db, auditFilter(q), { limit, offset, order: q.order === 'asc' ? 'asc' : 'desc' });
    return { total, limit, offset, events: items };
  });

  /** B-107: `GET /api/audit/types` (same filters as `/api/audit`, `type` ignored) → `{types: [{type, count}]}`. */
  app.get<{ Querystring: Record<string, string | undefined> }>('/api/audit/types', async (req) => ({ types: queryAuditTypes(db, auditFilter(req.query)) }));

  app.get<{ Querystring: Record<string, string | undefined> }>('/api/audit/export', async (req, reply: FastifyReply) => {
    const lines = [...iterateAuditJsonl(db, auditFilter(req.query))].join('');
    return reply
      .header('Content-Type', 'application/x-ndjson; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="aidev-audit.jsonl"')
      .send(lines);
  });

  // D-17
  app.get('/api/audit/verify', async () => audit.verify());

  // ------------------------------------------------------------ settings

  const settingsView = () => {
    const key = (name: string) => ({ name, present: !!ctx.env[name]?.trim() });
    const saved = settings.saved();
    return {
      ...settings.get(),
      // B-006: false = not saved (reviewer follows AIDEV_REVIEWER, implementer is Claude); the web only PUTs groups the user changed.
      defaultImplementerSaved: saved.defaultImplementer,
      defaultReviewerSaved: saved.defaultReviewer,
      apiKeys: [key('ANTHROPIC_API_KEY'), key('OPENAI_API_KEY'), key('TYPESAFE_API_KEY')],
    };
  };
  app.get('/api/settings', async () => settingsView());
  const modelRows = () => listModels(settings.get(), cachedStatus);
  app.get('/api/models', async () => modelRows());
  // B-010: user-triggered access check. Body `{provider, model}` = that one model; empty body = every enabled model.
  app.post('/api/models/check', async (req) => {
    const b = parseBody(z.object({ provider: z.string().nullish(), model: z.string().nullish() }), req.body);
    let refs: ModelRef[];
    if (b.provider || b.model) {
      const r = parseAgentDefault({ provider: b.provider, model: b.model }, 'reviewer');
      if (r.error || !r.value?.model) throw new HttpError(400, r.error ?? 'provider and model are both required to check one model');
      refs = [{ provider: r.value.provider, model: r.value.model }];
    } else {
      refs = modelRows().filter((m) => m.enabled).map((m) => ({ provider: m.provider, model: m.model }));
    }
    const checked = await modelCheck.check(refs);
    return { checked, models: modelRows() };
  });
  app.put('/api/settings', async (req) => {
    const r = validateSettingsPatch(req.body);
    if (r.error) throw new HttpError(400, r.error);
    const next = settings.update(r.value!);
    orchestrator.setDefaultMaxIterations(next.defaultMaxIterations);
    orchestrator.setDefaultBudgetCap(next.defaultBudgetCap);
    orchestrator.setCoordinatorMaxTurns(next.coordinatorMaxTurns);
    orchestrator.setLimits({ maxParallel: next.maxParallel, maxPerProject: next.maxPerProject, providerConcurrency: next.providerConcurrency });
    return settingsView();
  });

  app.get('/api/auth-status', async () => getAuthStatuses({ env: ctx.env }));
}
