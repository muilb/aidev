import { gateLocks, isTerminalState, loadFlow, parseFlow, parseGateLockKey, type Task } from '@aidev/core';
import type { AppContext } from './app.js';
import type { SummaryStep } from './summary.js';
import type { EffectiveAgent, TaskView } from './taskView.js';

/** B-061: audit types worth showing in the harness log (besides every event of actor `gate`). */
export const HARNESS_LOG_TYPES = ['gate_results', 'overlap_detected', 'flow_selected', 'decider_error', 'workspace_restored', 'task_warning', 'task_state', 'awaiting_approval', 'pr_created', 'handoff_proposed', 'handoff_applied'] as const;
export const HARNESS_LOG_LIMIT = 50;

export interface BoardSession {
  taskId: string;
  seq: number;
  projectId: string;
  description: string;
  state: string;
  iteration: number;
  flow: string;
  /** Display key (D-135) of the step running or waiting now; null for a queued task. */
  currentStep: SummaryStep['key'] | null;
  steps: SummaryStep[];
  agents: { implementer: { provider: string; model: string | null }; reviewer: { provider: string; model: string | null } };
  pendingApproval?: 'plan' | 'pr';
  queued: boolean;
  /** B-071: every step of the task's flow in order (D-135 keeps only six display keys; the swimlane needs them all). */
  flowSteps: BoardFlowStep[];
  /** B-071: the task's audit events reduced to what the swimlane reads (`reduceAuditEvent`), newest SWIM_EVENT_LIMIT. */
  audit: BoardAuditEvent[];
  /** Present when the task view carries dependencies (B-058). */
  waitingOn?: unknown;
  /** B-085: the coordinator (epic) this task was split from (`parentTaskId`), when it still exists. */
  epic?: { taskId: string; seq: number; description: string };
}

export interface BoardFlowStep {
  id: string;
  kind: string;
  title?: string;
  stage?: string;
  gates?: string[];
  on_fail?: string;
  point?: string;
  agent?: string;
  /** B-070: review step with several reviewers and its merge rule (B-067). */
  agents?: string[];
  merge?: string;
}

export interface BoardAuditEvent {
  id: number;
  ts: string;
  type: string;
  actor: string;
  data: Record<string, unknown>;
}

export const SWIM_EVENT_LIMIT = 400;

/** B-071: the payload fields of an audit event the swimlane uses; null = the event type is not needed. Bodies (prompts, diffs, agent events) are dropped. */
export function reduceAuditEvent(type: string, p: Record<string, any>): Record<string, unknown> | null {
  switch (type) {
    case 'task_created':
      return { approvePlan: p.approvePlan, approvePR: p.approvePR };
    case 'task_state':
      return { to: p.to, iteration: p.iteration };
    case 'agent_prompt':
      return { role: p.role, providerId: p.providerId, phase: p.phase, iteration: p.iteration, ...(typeof p.agent === 'string' ? { agent: p.agent } : {}) };
    case 'gate_results':
      return { stage: p.stage, iteration: p.iteration, attempt: p.attempt, status: Array.isArray(p.results) && p.results.every((r: { status?: string }) => r.status === 'pass') ? 'pass' : 'fail' };
    case 'review':
      return { iteration: p.iteration, attempt: p.attempt, providerId: p.providerId, verdict: p.review?.verdict, parseError: Boolean(p.parseError), ...(typeof p.agent === 'string' ? { agent: p.agent } : {}), ...(p.vote ? { vote: true } : {}) };
    case 'review_merged':
      return {
        iteration: p.iteration,
        step: p.step,
        merge: p.merge,
        verdict: p.verdict,
        verdicts: Array.isArray(p.verdicts) ? p.verdicts.map((v: { agent?: string; verdict?: string }) => ({ agent: v.agent, verdict: v.verdict })) : [],
        ...(typeof p.error === 'string' ? { error: true } : {}),
      };
    case 'awaiting_approval':
      return { kind: p.kind };
    case 'approval':
      return { kind: p.kind, approved: p.approved };
    case 'pr_created':
    case 'task_resumed':
      return {};
    case 'skill_selected':
      return { auto: p.auto, choice: p.choice ? { source: p.choice.source, confidence: p.choice.confidence } : undefined };
    case 'flow_selected':
      return { choice: p.choice ? { source: p.choice.source, confidence: p.choice.confidence } : undefined };
    case 'finding_check':
      return { resolution: p.resolution ? { source: p.resolution.source, confidence: p.resolution.confidence } : undefined };
    case 'decider_error':
      return { call: p.call };
    default:
      return null;
  }
}

export interface BoardEvent {
  id: number;
  kind: string;
  taskIds: string[];
  payload: unknown;
  createdAt: string;
  source: 'harness_detected';
}

export interface BoardLock {
  projectId: string;
  name: string;
  held: boolean;
  waiting: number;
}

export interface BoardLogEntry {
  id: number;
  ts: string;
  taskId: string | null;
  seq: number | null;
  actor: string;
  type: string;
  payload: unknown;
  /** B-090: the epic of the entry: the coordinator itself, or the coordinator the task was split from; null = no epic. */
  epicTaskId: string | null;
}

/** B-090: the epic a task belongs to: its own id for a coordinator, its `parentTaskId` when that is a coordinator, else null. */
export function epicTaskIdOf(t: Pick<Task, 'id' | 'kind' | 'parentTaskId'> | undefined, get: (id: string) => Pick<Task, 'kind'> | undefined): string | null {
  if (!t) return null;
  if (t.kind === 'coordinator') return t.id;
  return t.parentTaskId && get(t.parentTaskId)?.kind === 'coordinator' ? t.parentTaskId : null;
}

/** B-064b: a coordinator (epic) with its child sessions and open proposals. */
export interface BoardCoordinator {
  taskId: string;
  seq: number;
  projectId: string;
  description: string;
  state: string;
  endReason: string | null;
  /** Turns run so far (`iteration`) and the cap (Settings `coordinatorMaxTurns`). */
  turn: number;
  maxTurns: number;
  children: { taskId: string; seq: number; state: string; waitingOn: { taskId: string; seq: number; state: string; kind: string }[] }[];
  openProposals: { id: number; kind: string; payload: unknown; rationale?: string }[];
}

export interface Board {
  slots: ReturnType<AppContext['orchestrator']['slots']>;
  sessions: BoardSession[];
  events: BoardEvent[];
  locks: BoardLock[];
  harnessLog: BoardLogEntry[];
  coordinators: BoardCoordinator[];
}

/** Full step list of the task's flow (override, named, or `standard`); [] when it cannot be read. Cached per call by `cache`. */
async function flowStepsOf(ctx: AppContext, t: Task, cache: Map<string, Promise<BoardFlowStep[]>>): Promise<BoardFlowStep[]> {
  const allow = ctx.settings.get().allowFlowsWithoutReview;
  const repoPath = t.worktreePath ?? ctx.projects.get(t.projectId)?.path;
  const key = t.flowDef ? `def:${t.id}` : `${t.flow ?? 'standard'}|${repoPath ?? ''}`;
  let hit = cache.get(key);
  if (!hit) {
    hit = (async () => {
      try {
        const def = t.flowDef ? parseFlow(JSON.parse(t.flowDef), 'flowOverride', { allowFlowsWithoutReview: allow }).flow : await loadFlow(t.flow ?? 'standard', { env: ctx.env, repoPath, allowFlowsWithoutReview: allow });
        return (def?.steps ?? []).map((s) => {
          const st = s as unknown as Record<string, unknown>;
          const gates = Array.isArray(st.gates) ? (st.gates as unknown[]).map((g) => (typeof g === 'string' ? g : String((g as { name?: string }).name))) : undefined;
          return { id: s.id, kind: s.kind, ...(s.title ? { title: s.title } : {}), ...(typeof st.stage === 'string' ? { stage: st.stage } : {}), ...(gates ? { gates } : {}), ...(typeof st.on_fail === 'string' ? { on_fail: st.on_fail } : {}), ...(typeof st.point === 'string' ? { point: st.point } : {}), ...(typeof st.agent === 'string' ? { agent: st.agent } : {}), ...(Array.isArray(st.agents) ? { agents: (st.agents as unknown[]).map(String) } : {}), ...(typeof st.merge === 'string' ? { merge: st.merge } : {}) };
        });
      } catch {
        return [];
      }
    })();
    cache.set(key, hit);
  }
  return hit;
}

const agentOf = (a: EffectiveAgent) => ({ provider: a.provider, model: a.model });

export async function buildBoard(ctx: AppContext, projectId: string | undefined, toView: (t: Task) => Promise<TaskView>): Promise<Board> {
  const { orchestrator, tasks, db } = ctx;
  const active = new Set([...orchestrator.runningTaskIds(), ...orchestrator.pendingApprovals().map((a) => a.taskId), ...orchestrator.queuedTaskIds()]);
  const rows = tasks
    .list({ projectId })
    .filter((t) => active.has(t.id) && t.kind !== 'coordinator')
    .sort((a, b) => a.seq - b.seq);
  const sessions: BoardSession[] = [];
  const flowCache = new Map<string, Promise<BoardFlowStep[]>>();
  for (const t of rows) {
    const v = await toView(t);
    const cur = v.steps.find((s) => s.status === 'running' || s.status === 'waiting');
    const s: BoardSession = {
      taskId: v.id,
      seq: v.seq,
      projectId: v.projectId,
      description: v.description,
      state: v.state,
      iteration: v.iteration,
      flow: v.flow,
      currentStep: cur?.key ?? null,
      steps: v.steps,
      agents: { implementer: agentOf(v.effectiveAgents.implementer), reviewer: agentOf(v.effectiveAgents.reviewer) },
      queued: v.queued,
      flowSteps: await flowStepsOf(ctx, t, flowCache),
      audit: ctx.audit
        .list({ taskId: t.id, limit: 1_000_000 })
        .flatMap((e) => {
          const data = reduceAuditEvent(e.type, (e.payload ?? {}) as Record<string, unknown>);
          return data ? [{ id: e.id, ts: e.ts, type: e.type, actor: e.actor, data }] : [];
        })
        .slice(-SWIM_EVENT_LIMIT),
    };
    if (v.pendingApproval) s.pendingApproval = v.pendingApproval;
    const w = (v as unknown as { waitingOn?: unknown }).waitingOn;
    if (w !== undefined) s.waitingOn = w;
    const epicId = epicTaskIdOf(t, (id) => tasks.get(id));
    const epic = epicId ? tasks.get(epicId) : undefined;
    if (epic) s.epic = { taskId: epic.id, seq: epic.seq, description: epic.description };
    sessions.push(s);
  }

  const events: BoardEvent[] = (ctx.deps.crossEvents?.list({ status: 'open' }) ?? [])
    .filter((e) => !projectId || tasks.get(e.taskIds[0] ?? '')?.projectId === projectId)
    .map((e) => ({ id: e.id, kind: e.kind, taskIds: e.taskIds, payload: e.payload, createdAt: e.createdAt, source: 'harness_detected' as const }));

  const locks = gateLocks
    .snapshot()
    .map((l) => ({ ...parseGateLockKey(l.key), held: l.held, waiting: l.waiting }))
    .filter((l) => !projectId || l.projectId === projectId);

  const typeList = HARNESS_LOG_TYPES.map(() => '?').join(', ');
  const logRows = db
    .prepare(
      `SELECT a.id, a.task_id, a.ts, a.actor, a.type, a.payload FROM audit_events a
       WHERE (a.actor = 'gate' OR a.type IN (${typeList}))
       ${projectId ? 'AND a.task_id IN (SELECT id FROM tasks WHERE project_id = ?)' : ''}
       ORDER BY a.id DESC LIMIT ?`,
    )
    .all(...HARNESS_LOG_TYPES, ...(projectId ? [projectId] : []), HARNESS_LOG_LIMIT) as { id: number; task_id: string | null; ts: string; actor: string; type: string; payload: string }[];
  const harnessLog: BoardLogEntry[] = logRows.map((r) => {
    const t = r.task_id ? tasks.get(r.task_id) : undefined;
    return {
      id: r.id,
      ts: r.ts,
      taskId: r.task_id,
      seq: t?.seq || null,
      actor: r.actor,
      type: r.type,
      payload: JSON.parse(r.payload) as unknown,
      epicTaskId: epicTaskIdOf(t, (id) => tasks.get(id)),
    };
  });

  return { slots: orchestrator.slots(), sessions, events, locks, harnessLog, coordinators: buildCoordinators(ctx, projectId) };
}

/** B-064b: rationale of each proposal id, from the `proposals_created` audit events of the coordinator (rationales live only there, D-154). */
export function rationalesOf(audit: { type: string; payload: unknown }[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const e of audit) {
    if (e.type !== 'proposals_created') continue;
    const p = (e.payload ?? {}) as { ids?: unknown; rationales?: unknown };
    if (!Array.isArray(p.ids) || !Array.isArray(p.rationales)) continue;
    p.ids.forEach((id, i) => {
      const r = p.rationales instanceof Array ? p.rationales[i] : undefined;
      if (typeof id === 'number' && typeof r === 'string' && r.trim()) out.set(id, r);
    });
  }
  return out;
}

/** Coordinators that have not finished (a stopped one is history, not the board), with children and open proposals. */
function buildCoordinators(ctx: AppContext, projectId: string | undefined): BoardCoordinator[] {
  const { orchestrator, tasks } = ctx;
  const maxTurns = ctx.settings.get().coordinatorMaxTurns;
  return tasks
    .list({ projectId })
    .filter((t) => t.kind === 'coordinator' && !isTerminalState(t.state))
    .sort((a, b) => a.seq - b.seq)
    .map((t) => {
      const rationales = rationalesOf(ctx.audit.list({ taskId: t.id, limit: 1_000_000 }));
      return {
        taskId: t.id,
        seq: t.seq,
        projectId: t.projectId,
        description: t.description,
        state: t.state,
        endReason: t.endReason ?? null,
        turn: t.iteration,
        maxTurns,
        children: orchestrator
          .children(t.id)
          .sort((a, b) => a.seq - b.seq)
          .map((c) => ({ taskId: c.id, seq: c.seq, state: c.state, waitingOn: orchestrator.waitingOn(c.id).map((w) => ({ taskId: w.taskId, seq: w.seq, state: w.state, kind: w.kind })) })),
        openProposals: (ctx.deps.proposals?.list({ coordinatorTaskId: t.id, status: ['open'] }) ?? []).map((p) => ({ id: p.id, kind: p.kind, payload: p.payload, ...(rationales.has(p.id) ? { rationale: rationales.get(p.id) } : {}) })),
      };
    });
}
