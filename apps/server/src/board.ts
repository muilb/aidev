import { epicSessionFlow, gateLocks, isTerminalState, loadFlow, parseFlow, parseGateLockKey, splitOrder, tokensUsedByAll, type CoordinatorSlot, type Proposal, type Task } from '@aidev/core';
import type { AppContext } from './app.js';
import type { SummaryStep } from './summary.js';
import type { EffectiveAgent, TaskView } from './taskView.js';

/** B-061: audit types worth showing in the harness log (besides every event of actor `gate`). */
export const HARNESS_LOG_TYPES = ['gate_results', 'overlap_detected', 'flow_selected', 'decider_error', 'agent_retry', 'workspace_restored', 'task_warning', 'task_state', 'awaiting_approval', 'pr_created', 'handoff_proposed', 'handoff_applied'] as const;
/** Newest entries per epic group (each coordinator's epic, and "other"), D-163: one noisy epic cannot hide the others. */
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
  /**
   * B-085: the coordinator (epic) this task was split from (`parentTaskId`), when it still exists. B-098: `ended` once the
   * coordinator has ended (it left `coordinators`): `signed_off` after an Epic sign-off (`epic_signed_off` audited), else `ended`.
   */
  epic?: { taskId: string; seq: number; description: string; ended?: 'signed_off' | 'ended' };
  /** B-104: the plan text while the session waits for its plan approval (shown in "Needs you" without opening the session). */
  plan?: string;
}

/** B-104 (D-170): a session that ended and is still shown on the board (`finishedOnBoard`). No steps, no audit: a compact card. */
export interface BoardFinishedSession {
  finished: true;
  taskId: string;
  seq: number;
  projectId: string;
  description: string;
  /** PR_CREATED, FAILED or STOPPED. */
  state: string;
  endReason: string | null;
  flow: string;
  prUrl: string | null;
  /** When it reached that state (`updatedAt`). */
  endedAt: string;
  /** B-115: `#seq` of the session the user started to run this one again. */
  replacedBy?: number;
  epic?: { taskId: string; seq: number; description: string; ended?: 'signed_off' | 'ended' };
}

/** B-104: a finished session of no running epic stays this long; at most `FINISHED_LIMIT` are sent (newest first). */
export const FINISHED_KEEP_HOURS = 24;
export const FINISHED_LIMIT = 40;

/**
 * B-104 (D-170): does an ended session stay on the board? While its epic runs: yes, so the epic shows its whole progress.
 * Once the epic is over, signed off or ended on its own (every session done, turns used up): no. A finished epic is history,
 * and several of them would push the running work down the page. No epic: for `FINISHED_KEEP_HOURS` after it ended.
 */
export function keepsFinished(endedAt: string, epic: { running: boolean } | null, now: Date): boolean {
  if (epic) return epic.running;
  const t = Date.parse(endedAt);
  return Number.isFinite(t) && now.getTime() - t <= FINISHED_KEEP_HOURS * 3_600_000;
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
    case 'approvals_changed': // B-106: the flags changed after creation
      return { approvePlan: p.approvePlan, approvePR: p.approvePR };
    case 'task_state':
      return { to: p.to, iteration: p.iteration };
    case 'agent_prompt':
      // B-102: a question answered at an approval is not a step of the flow.
      if (p.phase === 'ask') return null;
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
  /** B-106 (D-177): what a session of a later split asks to approve unless the user chooses otherwise at the split. */
  approvePlan: boolean;
  approvePR: boolean;
  /** B-110 (D-181): the flow the sessions of this epic run unless a part of a split names its own; null = chosen per session. */
  sessionFlow: string | null;
  /** `approvePlan` / `approvePR` (B-106): what this session asks to approve, as stored now. */
  children: { taskId: string; seq: number; state: string; approvePlan: boolean; approvePR: boolean; /** B-115: `#seq` of the session the user started to run this one again */ replacedBy?: number; waitingOn: { taskId: string; seq: number; state: string; kind: string }[] }[];
  openProposals: { id: number; kind: string; payload: unknown; rationale?: string }[];
  /** B-086: waiting in the queue for a slot (not started yet). */
  queued: boolean;
  /**
   * B-091 (D-164): while running, where it stands with its `maxParallel` slot: `held` (a turn runs), `released` (waiting
   * between turns, no slot), `requested` (its next turn waits for a free slot). Absent when queued.
   */
  slot?: CoordinatorSlot;
  /** B-086: tokens used by the epic: the coordinator's agent turns plus every child session's (`tokensUsedBy`, D-143). */
  tokensUsed: number;
  /** B-086: the parts of every approved `split`, in the order they were created (dependencies first), with the session each became. */
  split: BoardSplitPart[];
}

/**
 * B-086: one part of an approved coordinator `split` (`seq` null when the session is gone). Keys are only unique within one
 * proposal (D-163): `after` / `stackOn` name parts of the same `proposalId`.
 */
export interface BoardSplitPart {
  proposalId: number;
  key: string;
  description: string;
  taskId: string | null;
  seq: number | null;
  /** Keys of the parts this one starts after (`stackOn` excluded). */
  after: string[];
  stackOn: string | null;
}

/** B-086: the parts of the approved `split` proposals of a coordinator, oldest proposal first, each in creation order. */
export function splitPartsOf(proposals: readonly Pick<Proposal, 'id' | 'kind' | 'status' | 'payload' | 'decision'>[], seqOf: (taskId: string) => number | null): BoardSplitPart[] {
  const out: BoardSplitPart[] = [];
  for (const p of proposals) {
    if (p.kind !== 'split' || p.status !== 'approved') continue;
    const raw = (p.payload as { tasks?: unknown } | null)?.tasks;
    if (!Array.isArray(raw)) continue;
    const parts = raw.filter((t): t is { key: string; description?: unknown; dependsOn?: string[]; stackOn?: string } => typeof (t as { key?: unknown } | null)?.key === 'string');
    const keys = ((p.decision as { keys?: Record<string, unknown> } | null)?.keys ?? {}) as Record<string, unknown>;
    for (const t of splitOrder(parts) ?? parts) {
      const taskId = typeof keys[t.key] === 'string' ? (keys[t.key] as string) : null;
      const stackOn = typeof t.stackOn === 'string' ? t.stackOn : null;
      out.push({
        proposalId: p.id,
        key: t.key,
        description: typeof t.description === 'string' ? t.description : '',
        taskId,
        seq: taskId ? seqOf(taskId) : null,
        after: (Array.isArray(t.dependsOn) ? t.dependsOn.filter((d): d is string => typeof d === 'string') : []).filter((d) => d !== stackOn),
        stackOn,
      });
    }
  }
  return out;
}

export interface Board {
  slots: ReturnType<AppContext['orchestrator']['slots']>;
  sessions: BoardSession[];
  /** B-104: ended sessions still worth showing (`keepsFinished`), by #seq. */
  finished: BoardFinishedSession[];
  events: BoardEvent[];
  locks: BoardLock[];
  harnessLog: BoardLogEntry[];
  coordinators: BoardCoordinator[];
  /** B-088: orchestrator / Jev counters of the last `BOARD_STATS_WINDOW_HOURS` hours. */
  stats: BoardStats;
  /** B-089: handoff outbox (open + last `HANDOFF_OUTBOX_RECENT` decided). */
  handoffs: BoardHandoff[];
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

export async function buildBoard(ctx: AppContext, projectId: string | undefined, toView: (t: Task) => Promise<TaskView>, now: Date = new Date()): Promise<Board> {
  const { orchestrator, tasks } = ctx;
  const active = new Set([...orchestrator.runningTaskIds(), ...orchestrator.pendingApprovals().map((a) => a.taskId), ...orchestrator.queuedTaskIds()]);
  const all = tasks.list({ projectId });
  const rows = all
    .filter((t) => active.has(t.id) && t.kind !== 'coordinator')
    .sort((a, b) => a.seq - b.seq);
  const sessions: BoardSession[] = [];
  // B-098: how an ended epic ended, once per epic (one bounded audit read).
  const ends = new Map<string, 'signed_off' | 'ended'>();
  const epicEnd = (id: string): 'signed_off' | 'ended' => {
    let e = ends.get(id);
    if (!e) {
      e = ctx.audit.list({ taskId: id, types: ['epic_signed_off'], limit: 1 }).length > 0 ? 'signed_off' : 'ended';
      ends.set(id, e);
    }
    return e;
  };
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
      flow: v.flow ?? 'standard',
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
    if (v.pendingApproval === 'plan' && v.plan) s.plan = v.plan;
    const w = (v as unknown as { waitingOn?: unknown }).waitingOn;
    if (w !== undefined) s.waitingOn = w;
    const epicId = epicTaskIdOf(t, (id) => tasks.get(id));
    const epic = epicId ? tasks.get(epicId) : undefined;
    if (epic) {
      s.epic = { taskId: epic.id, seq: epic.seq, description: epic.description };
      if (isTerminalState(epic.state)) s.epic.ended = epicEnd(epic.id);
    }
    sessions.push(s);
  }

  // B-104: ended sessions that stay on the board (not the ones still active: a resumed task is active again).
  const finished: BoardFinishedSession[] = all
    .filter((t) => t.kind !== 'coordinator' && isTerminalState(t.state) && !active.has(t.id))
    .flatMap((t) => {
      const epicId = epicTaskIdOf(t, (id) => tasks.get(id));
      const epic = epicId ? tasks.get(epicId) : undefined;
      const running = epic ? !isTerminalState(epic.state) : false;
      const ended = epic && !running ? epicEnd(epic.id) : undefined;
      if (!keepsFinished(t.updatedAt, epic ? { running } : null, now)) return [];
      const f: BoardFinishedSession = { finished: true, taskId: t.id, seq: t.seq, projectId: t.projectId, description: t.description, state: t.state, endReason: t.endReason ?? null, flow: t.flowDef ? 'override' : (t.flow ?? 'standard'), prUrl: t.prUrl ?? null, endedAt: t.updatedAt, ...(ctx.tasks.list({ rerunOf: t.id })[0] ? { replacedBy: ctx.tasks.list({ rerunOf: t.id })[0]!.seq } : {}) };
      if (epic) f.epic = { taskId: epic.id, seq: epic.seq, description: epic.description, ...(ended ? { ended } : {}) };
      return [f];
    })
    .sort((a, b) => (a.endedAt < b.endedAt ? 1 : a.endedAt > b.endedAt ? -1 : b.seq - a.seq))
    .slice(0, FINISHED_LIMIT)
    .sort((a, b) => a.seq - b.seq);

  const events: BoardEvent[] = (ctx.deps.crossEvents?.list({ status: 'open' }) ?? [])
    .filter((e) => !projectId || tasks.get(e.taskIds[0] ?? '')?.projectId === projectId)
    .map((e) => ({ id: e.id, kind: e.kind, taskIds: e.taskIds, payload: e.payload, createdAt: e.createdAt, source: 'harness_detected' as const }));

  const locks = gateLocks
    .snapshot()
    .map((l) => ({ ...parseGateLockKey(l.key), held: l.held, waiting: l.waiting }))
    .filter((l) => !projectId || l.projectId === projectId);

  const harnessLog = buildHarnessLog(ctx, projectId);

  return { slots: orchestrator.slots(), sessions, finished, events, locks, harnessLog, coordinators: buildCoordinators(ctx, projectId), stats: buildBoardStats(ctx, projectId), handoffs: buildHandoffs(ctx, projectId) };
}

type LogRow = { id: number; task_id: string | null; ts: string; actor: string; type: string; payload: string };

/**
 * B-061 / B-090: the harness log, newest `HARNESS_LOG_LIMIT` entries per epic group (D-163), newest first overall.
 * Groups: the epic of every task that has not ended (a running coordinator, or a running child of a signed-off one), every
 * epic seen among the newest `HARNESS_LOG_LIMIT` entries overall, and "other" (entries of no epic). One bounded query
 * (LIMIT) per group.
 */
export function buildHarnessLog(ctx: AppContext, projectId: string | undefined): BoardLogEntry[] {
  const { db, tasks } = ctx;
  const typeList = HARNESS_LOG_TYPES.map(() => '?').join(', ');
  const project = projectId ? 'AND a.task_id IN (SELECT id FROM tasks WHERE project_id = ?)' : '';
  const query = (scope: string, scopeParams: unknown[]): LogRow[] =>
    db
      .prepare(
        `SELECT a.id, a.task_id, a.ts, a.actor, a.type, a.payload FROM audit_events a
         WHERE (a.actor = 'gate' OR a.type IN (${typeList})) ${scope} ${project}
         ORDER BY a.id DESC LIMIT ?`,
      )
      .all(...HARNESS_LOG_TYPES, ...scopeParams, ...(projectId ? [projectId] : []), HARNESS_LOG_LIMIT) as LogRow[];
  const epicOf = (taskId: string | null) => epicTaskIdOf(taskId ? tasks.get(taskId) : undefined, (id) => tasks.get(id));
  const newest = query('', []);
  const epics = new Set<string>();
  for (const t of tasks.list({ projectId })) {
    if (isTerminalState(t.state)) continue;
    const e = epicOf(t.id);
    if (e) epics.add(e);
  }
  for (const r of newest) {
    const e = epicOf(r.task_id);
    if (e) epics.add(e);
  }
  const byId = new Map<number, LogRow>();
  for (const id of epics) {
    for (const r of query('AND a.task_id IN (SELECT t.id FROM tasks t WHERE t.id = ? OR t.parent_task_id = ?)', [id, id])) byId.set(r.id, r);
  }
  // "other": no task, or a task that is neither a coordinator nor the child of one.
  const other = `AND (a.task_id IS NULL OR a.task_id NOT IN (
      SELECT t.id FROM tasks t WHERE t.kind = 'coordinator' OR t.parent_task_id IN (SELECT c.id FROM tasks c WHERE c.kind = 'coordinator')))`;
  for (const r of query(other, [])) byId.set(r.id, r);
  return [...byId.values()]
    .sort((a, b) => b.id - a.id)
    .map((r) => {
      const t = r.task_id ? tasks.get(r.task_id) : undefined;
      return {
        id: r.id,
        ts: r.ts,
        taskId: r.task_id,
        seq: t?.seq || null,
        actor: r.actor,
        type: r.type,
        payload: JSON.parse(r.payload) as unknown,
        epicTaskId: epicOf(r.task_id),
      };
    });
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
  const queued = new Set(orchestrator.queuedTaskIds());
  return tasks
    .list({ projectId })
    .filter((t) => t.kind === 'coordinator' && !isTerminalState(t.state))
    .sort((a, b) => a.seq - b.seq)
    .map((t) => {
      const rationales = rationalesOf(ctx.audit.list({ taskId: t.id, types: ['proposals_created'] }));
      const children = orchestrator.children(t.id).sort((a, b) => a.seq - b.seq);
      const proposals = ctx.deps.proposals?.list({ coordinatorTaskId: t.id }) ?? [];
      return {
        taskId: t.id,
        seq: t.seq,
        projectId: t.projectId,
        description: t.description,
        state: t.state,
        endReason: t.endReason ?? null,
        turn: t.iteration,
        maxTurns,
        approvePlan: t.approvePlan,
        approvePR: t.approvePR,
        sessionFlow: epicSessionFlow(t) ?? null,
        children: children.map((c) => ({ taskId: c.id, seq: c.seq, state: c.state, approvePlan: c.approvePlan, approvePR: c.approvePR, ...(ctx.tasks.list({ rerunOf: c.id })[0] ? { replacedBy: ctx.tasks.list({ rerunOf: c.id })[0]!.seq } : {}), waitingOn: orchestrator.waitingOn(c.id).map((w) => ({ taskId: w.taskId, seq: w.seq, state: w.state, kind: w.kind })) })),
        openProposals: proposals.filter((p) => p.status === 'open').map((p) => ({ id: p.id, kind: p.kind, payload: p.payload, ...(rationales.has(p.id) ? { rationale: rationales.get(p.id) } : {}) })),
        queued: queued.has(t.id),
        ...(orchestrator.coordinatorSlot(t.id) ? { slot: orchestrator.coordinatorSlot(t.id) } : {}),
        tokensUsed: tokensUsedByAll(ctx.audit, [t.id, ...children.map((k) => k.id)]),
        split: splitPartsOf(proposals, (id) => tasks.get(id)?.seq ?? null),
      };
    });
}

/**
 * B-088: the stats window is the last 24 hours of audit (not "active sessions"): finished sessions drop off the board, but
 * the Jev / gate counters stay meaningful for the day. Counted with SQL aggregates (D-163): exact, no row limit, and no
 * payload parsed in JS (index `audit_events_type_ts`, migration 12).
 */
export const BOARD_STATS_WINDOW_HOURS = 24;
export const JEV_CONFIDENCE_THRESHOLD = 0.8;

export interface BoardStats {
  windowHours: number;
  /**
   * Gate runs (`gate_results` events) by run status, as the timeline reads a run (apps/web/src/lib/timeline.ts gateStatus):
   * any result `fail` → fail; else any `env_error` → envError (the gate could not run: neither a pass nor a fail of the
   * code, so it is counted on its own); else every result `pass` → pass. A run with no results (no gate configured for
   * the stage) is not counted at all (D-163).
   */
  orchestrator: { gatePass: number; gateFail: number; gateEnvError: number; approvalsWaiting: number; prsCreated: number };
  jev: { calls: number; fallbacks: number; errors: number; p50Confidence: number | null; threshold: number };
}

/** Median of the numbers (mean of the two middle ones for an even count); null for none. */
export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

const STATS_TYPES = ['gate_results', 'pr_created', 'skill_selected', 'flow_selected', 'finding_check', 'decider_error'] as const;

/**
 * B-088: gate runs, PRs created and Decider (Jev) calls from `audit_events` since `now - window`; approvals waiting are live.
 * Jev decisions: `flow_selected`, `finding_check` and automatic `skill_selected` (`auto` not false); a decision whose source
 * is not `jev` is a fallback. As in the swimlane, chooseSkill / isFindingResolved errors are followed by a decision carrying
 * the fallback, chooseFlow errors are not, so a chooseFlow `decider_error` also counts as one call and one fallback.
 */
export function buildBoardStats(ctx: AppContext, projectId: string | undefined, now: Date = new Date()): BoardStats {
  const since = new Date(now.getTime() - BOARD_STATS_WINDOW_HOURS * 3_600_000).toISOString();
  const ev = `ev AS (
      SELECT a.type, a.payload FROM audit_events a
      WHERE a.type IN (${STATS_TYPES.map(() => '?').join(', ')}) AND a.ts >= ?
      ${projectId ? 'AND a.task_id IN (SELECT id FROM tasks WHERE project_id = ?)' : ''})`;
  const bind = [...STATS_TYPES, since, ...(projectId ? [projectId] : [])];
  const dec = `dec AS (
      SELECT
        CASE type WHEN 'finding_check' THEN json_extract(payload, '$.resolution.source') ELSE json_extract(payload, '$.choice.source') END AS src,
        CASE type WHEN 'finding_check' THEN json_extract(payload, '$.resolution.confidence') ELSE json_extract(payload, '$.choice.confidence') END AS conf,
        CASE type WHEN 'finding_check' THEN json_type(payload, '$.resolution.confidence') ELSE json_type(payload, '$.choice.confidence') END AS conf_type
      FROM ev
      WHERE type IN ('flow_selected', 'finding_check') OR (type = 'skill_selected' AND json_type(payload, '$.auto') IS NOT 'false'))`;
  const gates = `gates AS (
      SELECT
        (SELECT COUNT(*) FROM json_each(ev.payload, '$.results')) AS n,
        (SELECT COUNT(*) FROM json_each(ev.payload, '$.results') WHERE json_extract(value, '$.status') = 'pass') AS pass,
        (SELECT COUNT(*) FROM json_each(ev.payload, '$.results') WHERE json_extract(value, '$.status') = 'fail') AS fail,
        (SELECT COUNT(*) FROM json_each(ev.payload, '$.results') WHERE json_extract(value, '$.status') = 'env_error') AS env
      FROM ev WHERE ev.type = 'gate_results' AND json_type(ev.payload, '$.results') = 'array')`;
  const c = ctx.db
    .prepare(
      `WITH ${ev}, ${dec}, ${gates}
       SELECT
         (SELECT COUNT(*) FROM gates WHERE fail > 0) AS gateFail,
         (SELECT COUNT(*) FROM gates WHERE fail = 0 AND env > 0) AS gateEnvError,
         (SELECT COUNT(*) FROM gates WHERE n > 0 AND pass = n) AS gatePass,
         (SELECT COUNT(*) FROM ev WHERE type = 'pr_created') AS prsCreated,
         (SELECT COUNT(*) FROM dec) AS decisions,
         (SELECT COUNT(*) FROM dec WHERE src IS NOT 'jev') AS decisionFallbacks,
         (SELECT COUNT(*) FROM dec WHERE conf_type IN ('integer', 'real')) AS confidences,
         (SELECT COUNT(*) FROM ev WHERE type = 'decider_error') AS errors,
         (SELECT COUNT(*) FROM ev WHERE type = 'decider_error' AND json_extract(payload, '$.call') = 'chooseFlow') AS flowErrors`,
    )
    .get(...bind) as { gateFail: number; gateEnvError: number; gatePass: number; prsCreated: number; decisions: number; decisionFallbacks: number; confidences: number; errors: number; flowErrors: number };
  // Exact median without loading every confidence: the one or two middle values, by OFFSET.
  let p50Confidence: number | null = null;
  if (c.confidences > 0) {
    const mid = ctx.db
      .prepare(`WITH ${ev}, ${dec} SELECT conf FROM dec WHERE conf_type IN ('integer', 'real') ORDER BY conf LIMIT ? OFFSET ?`)
      .all(...bind, c.confidences % 2 ? 1 : 2, (c.confidences - 1) >> 1) as { conf: number }[];
    p50Confidence = median(mid.map((r) => r.conf));
  }
  const approvalsWaiting = ctx.orchestrator.pendingApprovals().filter((a) => !projectId || ctx.tasks.get(a.taskId)?.projectId === projectId).length;
  return {
    windowHours: BOARD_STATS_WINDOW_HOURS,
    orchestrator: { gatePass: c.gatePass, gateFail: c.gateFail, gateEnvError: c.gateEnvError, approvalsWaiting, prsCreated: c.prsCreated },
    jev: { calls: c.decisions + c.flowErrors, fallbacks: c.decisionFallbacks + c.flowErrors, errors: c.errors, p50Confidence, threshold: JEV_CONFIDENCE_THRESHOLD },
  };
}

export const HANDOFF_OUTBOX_RECENT = 10;

export interface BoardHandoff {
  id: number;
  /** `open` = awaiting approval; `applied` = approved and put into a prompt; `approved` = approved, not yet in a prompt; `rejected`. */
  status: 'open' | 'approved' | 'applied' | 'rejected';
  from: string;
  fromSeq: number | null;
  to: string;
  toSeq: number | null;
  findingCount: number;
  summary: string;
  createdAt: string;
  updatedAt: string;
}

/** B-089: every open handoff (oldest first), then the `HANDOFF_OUTBOX_RECENT` most recently decided ones (newest first). */
export function buildHandoffs(ctx: AppContext, projectId: string | undefined): BoardHandoff[] {
  const store = ctx.deps.crossEvents;
  if (!store) return [];
  const toEntry = (e: ReturnType<typeof store.list>[number]): BoardHandoff => {
    const p = (e.payload ?? {}) as { from?: unknown; to?: unknown; findings?: unknown; summary?: unknown };
    const from = typeof p.from === 'string' ? p.from : (e.taskIds[0] ?? '');
    const to = typeof p.to === 'string' ? p.to : (e.taskIds[1] ?? '');
    const d = (e.decision ?? {}) as { action?: string; applied?: boolean };
    const status: BoardHandoff['status'] = e.status === 'open' ? 'open' : e.status === 'dismissed' || d.action !== 'approve' ? 'rejected' : d.applied ? 'applied' : 'approved';
    return {
      id: e.id,
      status,
      from,
      fromSeq: ctx.tasks.get(from)?.seq ?? null,
      to,
      toSeq: ctx.tasks.get(to)?.seq ?? null,
      findingCount: Array.isArray(p.findings) ? p.findings.length : 0,
      summary: typeof p.summary === 'string' ? p.summary : '',
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
    };
  };
  const inProject = projectId ? { projectId } : {};
  const open = store.list({ kind: 'handoff', status: 'open', ...inProject }).map(toEntry);
  // D-163: the limit is applied in SQL (most recently decided first), not after loading every decided handoff.
  const decided = store.list({ kind: 'handoff', status: ['resolved', 'dismissed'], ...inProject, recentFirst: true, limit: HANDOFF_OUTBOX_RECENT }).map(toEntry);
  return [...open, ...decided];
}
