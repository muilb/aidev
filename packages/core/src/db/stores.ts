import { randomBytes } from 'node:crypto';
import type { Clock, EndReason, TaskState } from '../types.js';
import { systemClock } from '../types.js';
import type { Db } from './database.js';

export interface Project {
  id: string;
  name: string;
  path: string;
  createdAt: string;
}

export interface Task {
  id: string;
  seq: number;
  projectId: string;
  description: string;
  /** Skill name as requested, or null for Auto (decider chooses). Never overwritten. */
  skill: string | null;
  /** The skill actually used (the explicit one, or the one chosen in Auto mode); null = none. */
  resolvedSkill: string | null;
  approvePlan: boolean;
  approvePR: boolean;
  /** Per-task override; null → gates.yaml `loop.max_iterations` → orchestrator default. */
  maxIterations: number | null;
  /** B-072: token cap (input + output, all runs); null → skill `budgetCap` → settings `defaultBudgetCap` → none. */
  budgetCap: number | null;
  state: TaskState;
  iteration: number;
  endReason: EndReason | null;
  endDetail: string | null;
  plan: string | null;
  branch: string | null;
  worktreePath: string | null;
  prUrl: string | null;
  /** 'pr' (created with gh) or 'compare' (fallback link). */
  prKind: 'pr' | 'compare' | null;
  /** Per-task agent selection; null = use the default. Providers are stored only (B-006 uses them). */
  implementerProvider: string | null;
  implementerModel: string | null;
  implementerEffort: string | null;
  reviewerProvider: string | null;
  reviewerModel: string | null;
  reviewerEffort: string | null;
  /** SDK session id of the implementer's last turn (reference/audit; resume opens a new session). */
  implementerSessionId: string | null;
  /** Worktree base commit sha (D-46). */
  baseRef: string | null;
  /** Id of the task this one was forked from (B-023); null for ordinary tasks. */
  forkedFrom: string | null;
  /** Commit sha the fork's worktree starts from (its `baseRef`); null for ordinary tasks. */
  forkPoint: string | null;
  /** Name of the flow the task runs (B-051, D-123); null = `standard`. */
  flow: string | null;
  /** JSON of a flow definition given at creation (B-054); wins over `flow` when set. */
  flowDef: string | null;
  /** Id of the coordinator task this one was created by (B-063); null for ordinary tasks. */
  parentTaskId: string | null;
  /** `coordinator` = a task that only proposes work (B-063/B-064); `session` = everything else. */
  kind: TaskKind;
  /** B-115: id of the ended session this one was started for with "Run again from the start"; null for every other task. */
  rerunOf: string | null;
  createdAt: string;
  updatedAt: string;
}

export type TaskKind = 'session' | 'coordinator';

export interface NewTaskInput {
  projectId: string;
  description: string;
  skill?: string | null;
  approvePlan?: boolean;
  approvePR?: boolean;
  maxIterations?: number | null;
  budgetCap?: number | null;
  implementerProvider?: string | null;
  implementerModel?: string | null;
  implementerEffort?: string | null;
  reviewerProvider?: string | null;
  reviewerModel?: string | null;
  reviewerEffort?: string | null;
  forkedFrom?: string | null;
  forkPoint?: string | null;
  /** Flow name (B-051); omitted / null = `standard`. Resolved when the run starts, not checked here. */
  flow?: string | null;
  /** JSON of a full flow definition (B-054), already validated by the caller. */
  flowDef?: string | null;
  /** B-063: the coordinator task this one belongs to. */
  parentTaskId?: string | null;
  /** B-063: default `session`. */
  kind?: TaskKind;
  /** B-115: the ended session this one replaces. */
  rerunOf?: string | null;
}

export type TaskPatch = Partial<
  Pick<
    Task,
    | 'state' | 'iteration' | 'endReason' | 'endDetail' | 'plan' | 'branch' | 'worktreePath' | 'prUrl' | 'prKind' | 'resolvedSkill' | 'implementerSessionId' | 'baseRef'
    // Reviewer override given with a resume (B-019).
    | 'reviewerProvider' | 'reviewerModel' | 'reviewerEffort'
    // Raised cap given with a resume (B-020).
    | 'maxIterations'
    // Token cap given at creation or raised with a resume (B-072).
    | 'budgetCap'
    // Flow the Decider chose at run start (B-054).
    | 'flow'
    // Approvals changed after creation (B-106).
    | 'approvePlan' | 'approvePR'
  >
>;

/** B-108: see TaskStore.getAgentSessions. */
export interface StoredAgentSessions {
  last: string | null;
  sessions: Record<string, string>;
}

/** Short, sortable, branch-safe id. */
export function newId(): string {
  return `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
}

interface TaskRow {
  id: string;
  seq: number;
  project_id: string;
  description: string;
  skill: string | null;
  resolved_skill: string | null;
  approve_plan: number;
  approve_pr: number;
  max_iterations: number | null;
  budget_cap: number | null;
  state: string;
  iteration: number;
  end_reason: string | null;
  end_detail: string | null;
  plan: string | null;
  branch: string | null;
  worktree_path: string | null;
  pr_url: string | null;
  pr_kind: string | null;
  implementer_provider: string | null;
  implementer_model: string | null;
  implementer_effort: string | null;
  reviewer_provider: string | null;
  reviewer_model: string | null;
  reviewer_effort: string | null;
  implementer_session_id: string | null;
  base_ref: string | null;
  forked_from: string | null;
  fork_point: string | null;
  flow: string | null;
  flow_def: string | null;
  parent_task_id: string | null;
  kind: string;
  rerun_of: string | null;
  created_at: string;
  updated_at: string;
}

function toTask(r: TaskRow): Task {
  return {
    id: r.id,
    seq: r.seq,
    projectId: r.project_id,
    description: r.description,
    skill: r.skill,
    resolvedSkill: r.resolved_skill,
    approvePlan: r.approve_plan === 1,
    approvePR: r.approve_pr === 1,
    maxIterations: r.max_iterations,
    budgetCap: r.budget_cap,
    state: r.state as TaskState,
    iteration: r.iteration,
    endReason: r.end_reason as EndReason | null,
    endDetail: r.end_detail,
    plan: r.plan,
    branch: r.branch,
    worktreePath: r.worktree_path,
    prUrl: r.pr_url,
    prKind: r.pr_kind as Task['prKind'],
    implementerProvider: r.implementer_provider,
    implementerModel: r.implementer_model,
    implementerEffort: r.implementer_effort,
    reviewerProvider: r.reviewer_provider,
    reviewerModel: r.reviewer_model,
    reviewerEffort: r.reviewer_effort,
    implementerSessionId: r.implementer_session_id,
    baseRef: r.base_ref,
    forkedFrom: r.forked_from,
    forkPoint: r.fork_point,
    flow: r.flow,
    flowDef: r.flow_def,
    parentTaskId: r.parent_task_id,
    kind: r.kind as TaskKind,
    rerunOf: r.rerun_of,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/**
 * Every `tasks` column except `gate_baseline`, which can be large (a hash per worktree file) and is
 * only read through TaskStore.getGateBaseline().
 */
const TASK_COLUMNS = `id, seq, project_id, description, skill, resolved_skill, approve_plan, approve_pr, max_iterations, budget_cap,
  state, iteration, end_reason, end_detail, plan, branch, worktree_path, pr_url, pr_kind,
  implementer_provider, implementer_model, implementer_effort, reviewer_provider, reviewer_model, reviewer_effort,
  implementer_session_id, base_ref, forked_from, fork_point, flow, flow_def, parent_task_id, kind, rerun_of, created_at, updated_at`;

const PATCH_COLUMNS: Record<keyof TaskPatch, string> = {
  state: 'state',
  iteration: 'iteration',
  endReason: 'end_reason',
  endDetail: 'end_detail',
  plan: 'plan',
  branch: 'branch',
  worktreePath: 'worktree_path',
  prUrl: 'pr_url',
  prKind: 'pr_kind',
  resolvedSkill: 'resolved_skill',
  implementerSessionId: 'implementer_session_id',
  baseRef: 'base_ref',
  maxIterations: 'max_iterations',
  budgetCap: 'budget_cap',
  reviewerProvider: 'reviewer_provider',
  reviewerModel: 'reviewer_model',
  reviewerEffort: 'reviewer_effort',
  flow: 'flow',
  approvePlan: 'approve_plan',
  approvePR: 'approve_pr',
};

export class ProjectStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock = systemClock,
    private readonly idGen: () => string = newId,
  ) {}

  create(input: { name: string; path: string }): Project {
    const p: Project = { id: this.idGen(), name: input.name, path: input.path, createdAt: this.clock.now().toISOString() };
    this.db
      .prepare('INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)')
      .run(p.id, p.name, p.path, p.createdAt);
    return p;
  }

  get(id: string): Project | undefined {
    const r = this.db.prepare('SELECT id, name, path, created_at FROM projects WHERE id = ?').get(id) as
      | { id: string; name: string; path: string; created_at: string }
      | undefined;
    return r && { id: r.id, name: r.name, path: r.path, createdAt: r.created_at };
  }

  list(): Project[] {
    const rows = this.db.prepare('SELECT id, name, path, created_at FROM projects ORDER BY created_at, id').all() as {
      id: string;
      name: string;
      path: string;
      created_at: string;
    }[];
    return rows.map((r) => ({ id: r.id, name: r.name, path: r.path, createdAt: r.created_at }));
  }
}

export class TaskStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock = systemClock,
    private readonly idGen: () => string = newId,
  ) {}

  create(input: NewTaskInput): Task {
    const now = this.clock.now().toISOString();
    const id = this.idGen();
    const seqRow = this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM tasks').get() as { next: number };
    this.db
      .prepare(
        `INSERT INTO tasks (id, seq, project_id, description, skill, approve_plan, approve_pr, max_iterations, budget_cap,
           implementer_provider, implementer_model, implementer_effort, reviewer_provider, reviewer_model, reviewer_effort,
           forked_from, fork_point, flow, flow_def, parent_task_id, kind, rerun_of, state, iteration, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CREATED', 0, ?, ?)`,
      )
      .run(
        id,
        seqRow.next,
        input.projectId,
        input.description,
        input.skill ?? null,
        input.approvePlan ? 1 : 0,
        input.approvePR ? 1 : 0,
        input.maxIterations ?? null,
        input.budgetCap ?? null,
        input.implementerProvider ?? null,
        input.implementerModel ?? null,
        input.implementerEffort ?? null,
        input.reviewerProvider ?? null,
        input.reviewerModel ?? null,
        input.reviewerEffort ?? null,
        input.forkedFrom ?? null,
        input.forkPoint ?? null,
        input.flow ?? null,
        input.flowDef ?? null,
        input.parentTaskId ?? null,
        input.kind ?? 'session',
        input.rerunOf ?? null,
        now,
        now,
      );
    return this.get(id)!;
  }

  get(id: string): Task | undefined {
    const r = this.db.prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`).get(id) as TaskRow | undefined;
    return r && toTask(r);
  }

  list(filter: { projectId?: string; states?: TaskState[]; parentTaskId?: string; /** B-115: the sessions started to replace this one */ rerunOf?: string } = {}): Task[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.projectId) {
      where.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.parentTaskId) {
      where.push('parent_task_id = ?');
      params.push(filter.parentTaskId);
    }
    if (filter.rerunOf) {
      where.push('rerun_of = ?');
      params.push(filter.rerunOf);
    }
    if (filter.states?.length) {
      where.push(`state IN (${filter.states.map(() => '?').join(', ')})`);
      params.push(...filter.states);
    }
    const sql = `SELECT ${TASK_COLUMNS} FROM tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY seq`;
    return (this.db.prepare(sql).all(...params) as TaskRow[]).map(toTask);
  }

  update(id: string, patch: TaskPatch): Task {
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [key, value] of Object.entries(patch) as [keyof TaskPatch, unknown][]) {
      if (value === undefined) continue;
      sets.push(`${PATCH_COLUMNS[key]} = ?`);
      params.push(typeof value === 'boolean' ? (value ? 1 : 0) : value);
    }
    sets.push('updated_at = ?');
    params.push(this.clock.now().toISOString(), id);
    this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    const t = this.get(id);
    if (!t) throw new Error(`task not found: ${id}`);
    return t;
  }

  /**
   * B-108: the roster agents of the task's flow steps: `sessions` = SDK session id of each named agent's last turn, `last` = the
   * agent that ran the last plan/writing turn (null = the default implementer, whose session is `implementerSessionId`).
   */
  getAgentSessions(id: string): StoredAgentSessions {
    const r = this.db.prepare('SELECT agent_sessions FROM tasks WHERE id = ?').get(id) as { agent_sessions: string | null } | undefined;
    const none: StoredAgentSessions = { last: null, sessions: {} };
    if (!r?.agent_sessions) return none;
    try {
      const v = JSON.parse(r.agent_sessions) as { last?: unknown; sessions?: unknown };
      const sessions: Record<string, string> = {};
      if (v.sessions && typeof v.sessions === 'object') for (const [k, s] of Object.entries(v.sessions)) if (typeof s === 'string') sessions[k] = s;
      return { last: typeof v.last === 'string' ? v.last : null, sessions };
    } catch {
      return none;
    }
  }

  setAgentSessions(id: string, value: StoredAgentSessions): void {
    this.db.prepare('UPDATE tasks SET agent_sessions = ? WHERE id = ?').run(JSON.stringify(value), id);
  }

  /** Gate baselines captured at task start (GateSession.exportBaseline), or null (B-018). */
  getGateBaseline(id: string): string | null {
    const r = this.db.prepare('SELECT gate_baseline FROM tasks WHERE id = ?').get(id) as { gate_baseline: string | null } | undefined;
    return r?.gate_baseline ?? null;
  }

  /**
   * Store the task-start gate baselines. Write-once: a baseline already stored is never replaced
   * (re-capturing on a changed worktree would defeat the integrity gate). Returns whether it was written.
   */
  setGateBaseline(id: string, baseline: string): boolean {
    const r = this.db.prepare('UPDATE tasks SET gate_baseline = ? WHERE id = ? AND gate_baseline IS NULL').run(baseline, id);
    return r.changes > 0;
  }

  /**
   * B-059: the one deliberate exception to the write-once baseline (D-103): after a harness rebase from `from` onto
   * `to`, `base_ref` and the baseline (captured on a checkout of `to`, never on the task worktree) change together,
   * and only while `base_ref` is still `from`. `baseline` undefined keeps the stored one. Returns whether it was written.
   */
  rebaseBase(id: string, change: { from: string; to: string; baseline?: string }): boolean {
    const r = this.db
      .prepare(`UPDATE tasks SET base_ref = ?, gate_baseline = COALESCE(?, gate_baseline), updated_at = ? WHERE id = ? AND base_ref = ?`)
      .run(change.to, change.baseline ?? null, this.clock.now().toISOString(), id, change.from);
    return r.changes > 0;
  }
}

/** Lifecycle of a cross-session event (B-057): `open` until a decision resolves it or the user dismisses it. */
export type CrossEventStatus = 'open' | 'resolved' | 'dismissed';

/**
 * Something that concerns several tasks at once (B-057): kind `overlap` (sessions changed the same files);
 * later kinds (B-058 decisions, B-060 `handoff`) reuse the table. `payload` and `decision` are JSON owned
 * by the kind.
 */
export interface CrossEvent<P = unknown, D = unknown> {
  id: number;
  kind: string;
  /** Task ids involved, deduplicated and sorted (stable key for "the same tasks"). */
  taskIds: string[];
  payload: P;
  status: CrossEventStatus;
  decision: D | null;
  createdAt: string;
  updatedAt: string;
}

interface CrossEventRow {
  id: number;
  kind: string;
  task_ids: string;
  payload: string;
  status: string;
  decision: string | null;
  created_at: string;
  updated_at: string;
}

function toCrossEvent(r: CrossEventRow): CrossEvent {
  return {
    id: r.id,
    kind: r.kind,
    taskIds: JSON.parse(r.task_ids) as string[],
    payload: JSON.parse(r.payload) as unknown,
    status: r.status as CrossEventStatus,
    decision: r.decision === null ? null : (JSON.parse(r.decision) as unknown),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const sortedIds = (ids: string[]) => JSON.stringify([...new Set(ids)].sort());

/** `cross_events` (migration 8, B-057). */
export class CrossEventStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock = systemClock,
  ) {}

  create<P>(input: { kind: string; taskIds: string[]; payload: P; status?: CrossEventStatus }): CrossEvent<P> {
    const now = this.clock.now().toISOString();
    const r = this.db
      .prepare('INSERT INTO cross_events (kind, task_ids, payload, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(input.kind, sortedIds(input.taskIds), JSON.stringify(input.payload), input.status ?? 'open', now, now);
    return this.get(Number(r.lastInsertRowid)) as CrossEvent<P>;
  }

  get(id: number): CrossEvent | undefined {
    const r = this.db.prepare('SELECT * FROM cross_events WHERE id = ?').get(id) as CrossEventRow | undefined;
    return r && toCrossEvent(r);
  }

  /**
   * Oldest first. `taskId`: events that involve this task; `taskIds`: events over exactly this set of tasks
   * (order and duplicates ignored); `status`: one or several. `projectId`: events whose first task belongs to that
   * project. `recentFirst`: most recently updated first (then newest id). `limit`: at most that many rows (D-163).
   */
  list(
    filter: { kind?: string; status?: CrossEventStatus | CrossEventStatus[]; taskId?: string; taskIds?: string[]; projectId?: string; recentFirst?: boolean; limit?: number } = {},
  ): CrossEvent[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.kind !== undefined) {
      where.push('kind = ?');
      params.push(filter.kind);
    }
    const statuses = filter.status === undefined ? [] : Array.isArray(filter.status) ? filter.status : [filter.status];
    if (statuses.length) {
      where.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    if (filter.taskId !== undefined) {
      where.push('EXISTS (SELECT 1 FROM json_each(cross_events.task_ids) WHERE value = ?)');
      params.push(filter.taskId);
    }
    if (filter.taskIds !== undefined) {
      where.push('task_ids = ?');
      params.push(sortedIds(filter.taskIds));
    }
    if (filter.projectId !== undefined) {
      where.push("json_extract(cross_events.task_ids, '$[0]') IN (SELECT id FROM tasks WHERE project_id = ?)");
      params.push(filter.projectId);
    }
    let sql = `SELECT * FROM cross_events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${filter.recentFirst ? 'updated_at DESC, id DESC' : 'id'}`;
    if (filter.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(filter.limit);
    }
    return (this.db.prepare(sql).all(...params) as CrossEventRow[]).map(toCrossEvent);
  }

  /** Change status, decision (null clears it) and/or payload; a field left out keeps its value. */
  update(id: number, patch: { status?: CrossEventStatus; decision?: unknown; payload?: unknown }): CrossEvent {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.decision !== undefined) {
      sets.push('decision = ?');
      params.push(patch.decision === null ? null : JSON.stringify(patch.decision));
    }
    if (patch.payload !== undefined) {
      sets.push('payload = ?');
      params.push(JSON.stringify(patch.payload));
    }
    sets.push('updated_at = ?');
    params.push(this.clock.now().toISOString(), id);
    const r = this.db.prepare(`UPDATE cross_events SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    if (r.changes === 0) throw new Error(`cross event not found: ${id}`);
    return this.get(id)!;
  }
}

/** Kind of a task dependency (B-058): `after` = order only; `stack` = also start from the other task's branch. */
export type TaskDepKind = 'after' | 'stack';

export interface TaskDep {
  taskId: string;
  dependsOn: string;
  kind: TaskDepKind;
  createdAt: string;
}

/** `task_deps` (migration 9, B-058). Plain storage: validation (cycles, stack rules) is Orchestrator.addDependency's. */
export class TaskDepStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock = systemClock,
  ) {}

  /** Insert, or change the kind of an existing (taskId, dependsOn) pair. */
  set(taskId: string, dependsOn: string, kind: TaskDepKind): TaskDep {
    this.db
      .prepare(
        `INSERT INTO task_deps (task_id, depends_on, kind, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (task_id, depends_on) DO UPDATE SET kind = excluded.kind`,
      )
      .run(taskId, dependsOn, kind, this.clock.now().toISOString());
    return this.list({ taskId }).find((d) => d.dependsOn === dependsOn)!;
  }

  /** Whether a row was removed. */
  remove(taskId: string, dependsOn: string): boolean {
    return this.db.prepare('DELETE FROM task_deps WHERE task_id = ? AND depends_on = ?').run(taskId, dependsOn).changes > 0;
  }

  /** Oldest first. `taskId`: what this task waits for; `dependsOn`: who waits for this task. */
  list(filter: { taskId?: string; dependsOn?: string } = {}): TaskDep[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.taskId !== undefined) {
      where.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.dependsOn !== undefined) {
      where.push('depends_on = ?');
      params.push(filter.dependsOn);
    }
    const rows = this.db
      .prepare(`SELECT task_id, depends_on, kind, created_at FROM task_deps ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY rowid`)
      .all(...params) as { task_id: string; depends_on: string; kind: TaskDepKind; created_at: string }[];
    return rows.map((r) => ({ taskId: r.task_id, dependsOn: r.depends_on, kind: r.kind, createdAt: r.created_at }));
  }
}

// ---------------------------------------------------------------- proposals (B-063)

export type ProposalKind = 'split' | 'depends_on' | 'stack' | 'handoff' | 'brief';
export type ProposalStatus = 'open' | 'approved' | 'rejected' | 'failed';

/** What a coordinator suggested. `payload` is stored as given (an agent wrote it): validate with `parseProposalPayload` before acting. */
export interface Proposal {
  id: number;
  coordinatorTaskId: string;
  kind: ProposalKind;
  payload: unknown;
  status: ProposalStatus;
  /** JSON about the decision (`{reason}` of a rejection or failure, `{createdTaskIds}` of an approved split); null while open. */
  decision: unknown;
  createdAt: string;
  decidedAt: string | null;
}

interface ProposalRow {
  id: number;
  coordinator_task_id: string;
  kind: string;
  payload: string;
  status: string;
  decision: string | null;
  created_at: string;
  decided_at: string | null;
}

function toProposal(r: ProposalRow): Proposal {
  return {
    id: r.id,
    coordinatorTaskId: r.coordinator_task_id,
    kind: r.kind as ProposalKind,
    payload: JSON.parse(r.payload) as unknown,
    status: r.status as ProposalStatus,
    decision: r.decision === null ? null : (JSON.parse(r.decision) as unknown),
    createdAt: r.created_at,
    decidedAt: r.decided_at,
  };
}

/** `proposals` (migration 10, B-063). Plain storage: approving (validation, creating tasks) is Orchestrator.approveProposal's. */
export class ProposalStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock = systemClock,
  ) {}

  create(input: { coordinatorTaskId: string; kind: ProposalKind; payload: unknown }): Proposal {
    const r = this.db
      .prepare('INSERT INTO proposals (coordinator_task_id, kind, payload, created_at) VALUES (?, ?, ?, ?)')
      .run(input.coordinatorTaskId, input.kind, JSON.stringify(input.payload ?? null), this.clock.now().toISOString());
    return this.get(Number(r.lastInsertRowid))!;
  }

  get(id: number): Proposal | undefined {
    const r = this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(id) as ProposalRow | undefined;
    return r && toProposal(r);
  }

  /** Oldest first. */
  list(filter: { coordinatorTaskId?: string; status?: ProposalStatus | ProposalStatus[] } = {}): Proposal[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.coordinatorTaskId !== undefined) {
      where.push('coordinator_task_id = ?');
      params.push(filter.coordinatorTaskId);
    }
    const statuses = filter.status === undefined ? [] : Array.isArray(filter.status) ? filter.status : [filter.status];
    if (statuses.length) {
      where.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    const sql = `SELECT * FROM proposals ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id`;
    return (this.db.prepare(sql).all(...params) as ProposalRow[]).map(toProposal);
  }

  /** Close an open proposal; false when it was not open (already decided). */
  decide(id: number, status: Exclude<ProposalStatus, 'open'>, decision: unknown): boolean {
    return (
      this.db
        .prepare("UPDATE proposals SET status = ?, decision = ?, decided_at = ? WHERE id = ? AND status = 'open'")
        .run(status, decision === undefined ? null : JSON.stringify(decision), this.clock.now().toISOString(), id).changes > 0
    );
  }
}
