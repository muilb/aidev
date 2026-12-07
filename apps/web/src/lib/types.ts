/** Wire types of the aidev server API (see apps/server/src/routes.ts). Kept local: the web app does not import core. */

export const TERMINAL = ['PR_CREATED', 'STOPPED', 'FAILED'] as const;

export interface Project {
  id: string;
  name: string;
  path: string;
  createdAt: string;
  taskCount: number;
}

export interface Task {
  id: string;
  seq: number;
  projectId: string;
  projectName: string | null;
  projectPath: string | null;
  description: string;
  skill: string | null;
  resolvedSkill: string | null;
  approvePlan: boolean;
  approvePR: boolean;
  maxIterations: number | null;
  /** B-072: token cap set on the session itself; null = the skill's, then Settings'. */
  budgetCap?: number | null;
  /** B-072: the cap in force (task > skill > Settings); null = no limit. */
  effectiveBudgetCap?: number | null;
  state: string;
  iteration: number;
  endReason: string | null;
  endDetail: string | null;
  plan: string | null;
  branch: string | null;
  worktreePath: string | null;
  prUrl: string | null;
  prKind: 'pr' | 'compare' | null;
  pendingApproval: 'plan' | 'pr' | null;
  queued: boolean;
  /** task override > gates.yaml > app default */
  effectiveMaxIterations: number;
  /** B-007 */
  effectiveAgents: EffectiveAgents;
  /** Raw per-task agent choice (D-108); null = not set. */
  implementerProvider: string | null;
  implementerModel: string | null;
  implementerEffort: string | null;
  reviewerProvider: string | null;
  reviewerModel: string | null;
  reviewerEffort: string | null;
  /** B-021: why the task cannot resume into each state (blocker code), null = allowed. */
  resumable?: { reviewing: string | null; implementing: string | null; implementingStep?: string };
  /** B-054: `override` (see `flowDef`), a flow name, or `standard`. B-110: for a coordinator, the flow of its sessions (null = chosen per session). */
  flow?: string | null;
  /** B-054: JSON of the full definition when `flow` is `override`. */
  flowDef?: string | null;
  /** B-030: the stepper of the summary, cheap version (the failed step of a FAILED/STOPPED task is inferred). */
  steps?: { key: SummaryStepKey; status: SummaryStepStatus; iteration: number | null }[];
  /** B-023: the task this one was forked from (id, `#seq`) and the commit its worktree started from; null = not a fork. */
  forkedFrom: string | null;
  forkedFromSeq: number | null;
  forkPoint: string | null;
  baseRef: string | null;
  /** B-115: the ended session this one was started for with "Run again from the start" (id, `#seq`); null / absent = none. */
  rerunOf?: string | null;
  rerunOfSeq?: number | null;
  /** B-115: the session the user started to run this one again. */
  replacedBy?: { id: string; seq: number } | null;
  /** B-115: why this session cannot be run again from the start (code); null = it can; absent = an older server. */
  rerunBlocker?: string | null;
  /** B-063: the coordinator (epic) this session belongs to. */
  parentTaskId?: string | null;
  /** B-058: tasks this one depends on (`after` = start after their PR; `stack` = based on their commits). */
  dependsOn?: { dependsOn: string; kind: 'after' | 'stack' }[];
  /** B-058: dependencies that have not reached PR_CREATED yet: why a queued task has not started or a running one is paused. */
  waitingOn?: WaitingOnRef[];
  /** B-058: running but held at a step boundary until `waitingOn` is empty. */
  paused?: boolean;
  /** B-063/B-064: `coordinator` for an epic coordinator (runs no flow, D-154); otherwise a normal session. */
  kind?: string;
  /** B-063: the sessions a coordinator created (its approved `split` proposals). */
  children?: { id: string; seq: number; state: string; approvePlan?: boolean; approvePR?: boolean }[];
  createdAt: string;
  updatedAt: string;
}

export interface WaitingOnRef {
  taskId: string;
  seq: number;
  state: string;
  kind: 'after' | 'stack';
}

export type AgentSource = 'task' | 'skill' | 'settings' | 'env' | 'default';
export interface EffectiveAgent {
  provider: string;
  model: string | null;
  effort: string | null;
  source: { provider: AgentSource; model: AgentSource; effort: AgentSource };
}
export interface EffectiveAgents {
  implementer: EffectiveAgent;
  reviewer: EffectiveAgent;
}

/** B-031/B-032: one role's agent in a skill; every field optional. */
export interface SkillAgentWire {
  provider?: 'claude' | 'codex' | 'copilot';
  model?: string;
  effort?: string;
}
export interface SkillAgentsWire {
  implementer?: SkillAgentWire;
  reviewer?: SkillAgentWire;
}
export type SkillSource = 'global' | 'project';
export type SkillKind = 'built-in' | 'custom' | 'draft';

/** B-034: GET /api/skills `stats` (usage over the sessions that resolved to the skill). */
export interface SkillStatsWire {
  sessions: number;
  finished: number;
  prCreated: number;
  prRate: number | null;
  avgIterations: number | null;
  avgTokens: { input: number; output: number; total: number; tasks: number } | null;
}

/** GET /api/skills list entry (D-128, D-129). */
export interface SkillInfo {
  name: string;
  source: SkillSource;
  kind: SkillKind;
  description: string;
  extraGates: string[];
  whenToUse?: string;
  agents?: SkillAgentsWire;
  maxIterations?: number;
  /** B-054: the flow the Decider falls back to for this skill. */
  defaultFlow?: string;
  /** B-072: token cap of a session of this skill. */
  budgetCap?: number;
  approvals?: { plan?: boolean; pr?: boolean };
  tools?: { bash?: boolean; writeAllow?: string[] };
  stats: SkillStatsWire;
}

/** A gate of `extraGates` as stored in skill.yaml (only the keys the form edits are typed; others pass through). */
export interface SkillGateWire {
  name: string;
  run?: string;
  runtime?: 'shell' | 'python' | 'node' | 'binary';
  timeout?: number;
  [key: string]: unknown;
}

/** GET /api/skills/:name `skill`. */
export interface SkillDetail {
  name: string;
  source: SkillSource;
  kind: SkillKind;
  description: string;
  whenToUse?: string;
  implementPrompt: string;
  reviewCriteria: string;
  outputFormat?: string;
  extraGates: SkillGateWire[];
  maxIterations?: number;
  /** B-054 / B-072: the skill's default flow and token cap (the form edits them). */
  defaultFlow?: string;
  budgetCap?: number;
  approvals?: { plan?: boolean; pr?: boolean };
  agents?: SkillAgentsWire;
  tools?: { bash?: boolean; writeAllow?: string[] };
}

/** GET/POST/PUT of one skill. */
export interface SkillResult {
  skill: SkillDetail;
  yaml: string;
  warnings: { name: string; message: string }[];
}

export interface SkillIssueWire {
  field: string;
  message: string;
}

/** POST /api/skills/:name/dry-run */
export interface DryRunResult {
  skill: { name: string; source: SkillSource; kind: SkillKind };
  taskDescription: string;
  prompts: { plan: string; implement: string; review: string };
  placeholders: { plan: string; diff: string };
}

export interface WireEvent {
  id: number;
  ts: string;
  type: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
  actor?: string;
}

export interface AuditRow {
  id: number;
  taskId: string | null;
  ts: string;
  actor: string;
  type: string;
  payload: unknown;
  hashPrev: string;
  hash: string;
}

export interface AuthStatus {
  provider: 'claude' | 'codex' | 'copilot';
  status: 'ok' | 'missing' | 'unknown';
  detail: string;
  apiKeyEnv?: string;
}

export interface AgentDefault {
  provider: 'claude' | 'codex' | 'copilot';
  model?: string;
  effort?: string;
}

export interface SettingsData {
  defaultImplementer: AgentDefault;
  defaultReviewer: AgentDefault;
  /** B-108: model/effort of the coordinator's turns (always Claude); unset fields follow the implementer default. */
  defaultCoordinator?: AgentDefault;
  /** B-006: false = not saved (reviewer follows AIDEV_REVIEWER, implementer is Claude). */
  defaultImplementerSaved?: boolean;
  defaultReviewerSaved?: boolean;
  defaultMaxIterations: number;
  /** B-072: app-wide token cap, in budget tokens (B-109); null = no limit. */
  defaultBudgetCap?: number | null;
  /** D-121c: accept flows with `review: none` (default off). */
  allowFlowsWithoutReview?: boolean;
  /** B-064: coordinator tasks allowed (default false) and their turn cap (default 5). */
  coordinatorEnabled?: boolean;
  coordinatorMaxTurns?: number;
  /** D-124: sessions running at once overall and per project (1–16). */
  maxParallel?: number;
  maxPerProject?: number;
  /** D-104: models the user switched on (replaced as a whole on PUT). */
  enabledModels?: { provider: 'claude' | 'codex' | 'copilot'; model: string }[];
  denylist: string[];
  apiKeys: { name: string; present: boolean }[];
}

export type VerifyResult =
  | { ok: true; count: number }
  | { ok: false; count: number; brokenAtId: number; reason: string };

export interface Meta {
  fake: boolean;
  fakeMode: string | null;
  /** Active reviewer: 'codex' (default), 'claude' (AIDEV_REVIEWER=claude) or 'fake'. */
  reviewer?: 'codex' | 'claude' | 'fake';
}

export function isTerminal(state: string): boolean {
  return (TERMINAL as readonly string[]).includes(state);
}

export type SummaryStepKey = 'plan' | 'approval' | 'implement' | 'gates' | 'review' | 'pr';
export type SummaryStepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped' | 'waiting';

/** GET /api/tasks/:id/summary */
export interface TaskSummary {
  state: string;
  iterations: number;
  steps: { key: SummaryStepKey; status: SummaryStepStatus; iteration: number | null }[];
  tokens: {
    byTurn: { role: 'implementer' | 'reviewer'; phase: string; iteration: number; inputTokens: number; outputTokens: number; contextTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }[];
    byRole: Record<'implementer' | 'reviewer', { inputTokens: number; outputTokens: number }>;
    total: { inputTokens: number; outputTokens: number };
    /** B-109: the parts of the total input read from / written to the prompt cache. */
    cache?: { readTokens: number; writeTokens: number };
    /** B-109: used of the token budget, in budget tokens (each kind of token weighted, D-180). */
    budget?: number;
  };
  diff: { iteration: number; files: number; linesChanged: number; additions: number | null; deletions: number | null; truncated: boolean } | null;
}

/** GET /api/models row (D-104, D-110). */
export interface ModelView {
  provider: 'claude' | 'codex' | 'copilot';
  model: string;
  enabled: boolean;
  source: 'catalog' | 'custom' | 'default';
  status: 'unchecked' | 'available' | 'unavailable';
  checkedAt: string | null;
  error?: string;
}

/** 422 body of POST /api/tasks when a role's model is cached unavailable (D-110). */
export interface ModelBlock {
  error: string;
  role: 'implementer' | 'reviewer';
  provider: string;
  model: string;
  suggestions: string[];
}

/** B-047: GET /api/harness/gates (D-99). */
export type GateRunStatus = 'pass' | 'fail' | 'env_error';
export interface GateStat {
  projectId: string;
  gate: string;
  runs: number;
  pass: number;
  fail: number;
  envError: number;
  avgDurationMs: number | null;
  flaky: boolean;
  flakyCount: number;
  neverFailed: boolean;
  lastStatus: GateRunStatus;
  lastRunAt: string;
  recent: GateRunStatus[];
}
export interface GateStatsResult {
  minRuns: number;
  gates: GateStat[];
}

/** B-047: POST /api/projects/:id/gates/:name/test (D-102). */
export interface GateFixtureCase {
  kind: 'pass' | 'fail';
  expected: 'pass' | 'fail';
  actual: GateRunStatus | null;
  ok: boolean;
  summary: string;
  findings: unknown[];
  durationMs: number;
}
export interface GateSelfTestResult {
  gate: string;
  status: 'ok' | 'failed' | 'no_fixtures';
  cases: GateFixtureCase[];
  missing: ('pass' | 'fail')[];
  fixturesDir: string;
}

/** B-047b: GET /api/projects/:id/gates (gates.yaml of the working directory). */
export interface GateDef {
  name: string;
  stage: 'g1' | 'g2';
  kind: 'builtin' | 'script';
  use?: string;
  run?: string;
  runtime?: 'shell' | 'python' | 'node' | 'binary';
  hasFixtures: { pass: boolean; fail: boolean };
  scriptHash: string;
}
export interface GateDefsResult {
  gates: GateDef[];
}
