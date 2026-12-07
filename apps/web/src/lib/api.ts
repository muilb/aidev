import type { AgentChoicePayload } from './models';
import type { FlowDetailWire, FlowDraft, FlowsResult } from './flow';
import type { RosterAgent } from './agents';
import type { ResumeBody } from './resume';
import type { BoardData, DecideAction } from './board';
import type { Slots } from './sessions';
import type { AskEntry } from './ask';
import type { AuditRow, DryRunResult, AuthStatus, GateDefsResult, GateSelfTestResult, GateStatsResult, Meta, ModelView, Project, SettingsData, SkillInfo, SkillResult, Task, TaskSummary, VerifyResult, WireEvent } from './types';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Parsed JSON error body, when there was one. */
    readonly body?: unknown,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init ?? {};
  const res = await fetch(path, {
    ...rest,
    headers: { ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...rest.headers },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let body: unknown = undefined;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    // not JSON
  }
  if (!res.ok) {
    const msg = (body as { error?: string } | undefined)?.error ?? (text.slice(0, 200) || res.statusText);
    throw new ApiError(msg, res.status, body);
  }
  return body as T;
}

const post = <T = { ok: true }>(path: string, json?: unknown) => request<T>(path, { method: 'POST', json: json ?? {} });

export function auditQueryString(f: Record<string, string | number | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}

export const api = {
  /** B-062 / D-138 */
  board: (projectId?: string) => request<BoardData>(`/api/board${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  /** B-058 / D-137: 409 `stack_started` carries `hint: 'fork'`. */
  decideCrossEvent: (id: number, body: { action: DecideAction; first?: string }) => post(`/api/cross-events/${id}/decide`, body),
  /** B-063 / B-064b: 400 `invalid_payload`/`cycle`, 409 `stack_started`/`not_open`/`coordinator_ended` (D-163)/... (`code` in the body). */
  /** B-106 (D-177): `approvals` = plan / PR approval per part of a split, only the parts that differ from the epic's setting. */
  approveProposal: (id: number, approvals?: Record<string, { plan: boolean; pr: boolean }>) => post<{ proposal: unknown; createdTasks?: string[] }>(`/api/proposals/${id}/approve`, approvals ? { approvals } : undefined),
  /** B-106 (D-177): change which approvals a task asks for; `children` = also the sessions of the epic without a PR. 409 `finished` / `waiting`. */
  setApprovals: (id: string, body: { approvePlan?: boolean; approvePR?: boolean; children?: boolean }) =>
    post<{ task: Task; changed: string[]; skipped: { taskId: string; reason: string }[] }>(`/api/tasks/${id}/approvals`, body),
  rejectProposal: (id: number, body: { reason?: string }) => post<{ proposal: unknown }>(`/api/proposals/${id}/reject`, body),
  /** B-102 (D-175): send a proposal back with a change; the coordinator proposes again. 409 `turn_cap` / `coordinator_ended` / `ask_in_progress`. */
  reviseProposal: (id: number, instruction: string) => post<{ proposal: unknown }>(`/api/proposals/${id}/revise`, { instruction }),
  /** B-086 (D-162): sign off an epic; 409 `terminal` once the coordinator ended. */
  signoffCoordinator: (taskId: string) => post<{ task: unknown; openRejected: number[]; children: string[] }>(`/api/coordinators/${taskId}/signoff`),
  slots: () => request<Slots>('/api/slots'),
  meta: () => request<Meta>('/api/meta'),
  projects: () => request<{ projects: Project[] }>('/api/projects').then((r) => r.projects),
  addProject: (path: string, name?: string) => post<{ project: Project }>('/api/projects', { path, ...(name ? { name } : {}) }).then((r) => r.project),
  removeProject: (id: string) => request<void>(`/api/projects/${id}`, { method: 'DELETE' }),
  skills: (projectId?: string) => request<{ skills: SkillInfo[]; warnings: { name: string; message: string }[] }>(`/api/skills${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  skill: (name: string, projectId?: string) => request<SkillResult>(`/api/skills/${encodeURIComponent(name)}${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  /** Body: the skill fields plus `name`, or `{name, yaml}`. */
  createSkill: (body: Record<string, unknown>) => post<SkillResult>('/api/skills', body),
  /** Body: the skill fields, or `{yaml}`. */
  saveSkill: (name: string, body: Record<string, unknown>) => request<SkillResult>(`/api/skills/${encodeURIComponent(name)}`, { method: 'PUT', json: body }),
  /** Builds the plan / implement / review prompts of a skill for a task description; calls no agent. */
  dryRun: (name: string, taskDescription: string, projectId?: string) => post<DryRunResult>(`/api/skills/${encodeURIComponent(name)}/dry-run`, { taskDescription, ...(projectId ? { projectId } : {}) }),
  deleteSkill: (name: string) => request<void>(`/api/skills/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  /** B-056: the full definition of one flow, with its source and yaml. */
  flowDetail: (name: string, projectId?: string) => request<FlowDetailWire>(`/api/flows/${encodeURIComponent(name)}${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  /** B-056: save a flow to ~/.aidev/flows (yaml text, kept verbatim). */
  saveFlow: (yaml: string) => post<FlowDetailWire>('/api/flows', { yaml }),
  /** B-065/B-070: roster = Settings defaults + built-in flow agents + agents.yaml; 422 when a file is invalid. */
  agents: (projectId?: string) => request<{ agents: RosterAgent[]; /** B-111: the project's agents.yaml against the last commit. */ uncommitted?: 'new' | 'changed' }>(`/api/agents${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  flows: (projectId?: string) => request<FlowsResult>(`/api/flows${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  tasks: () => request<{ tasks: Task[] }>('/api/tasks').then((r) => r.tasks),
  task: (id: string) => request<{ task: Task }>(`/api/tasks/${id}`).then((r) => r.task),
  createTask: (body: {
    projectId: string;
    description: string;
    skill: string | null;
    approvePlan: boolean;
    approvePR: boolean;
    maxIterations?: number | null;
    /** B-072: token cap for this session. */
    budgetCap?: number | null;
    implementer?: AgentChoicePayload;
    reviewer?: AgentChoicePayload;
    /** B-055: flow name; omitted = Auto (the Decider chooses). */
    flow?: string;
    /** B-056: an edited flow definition (instead of `flow`). */
    flowOverride?: FlowDraft;
    /** B-064b: `coordinator` = an epic (409 `coordinator_disabled`). */
    kind?: 'session' | 'coordinator';
  }) => post<{ task: Task; warnings: string[] }>('/api/tasks', body),
  /** B-115: run a failed or stopped session again from the start (a new session takes its place). */
  rerun: (id: string) => post<{ task: Task }>(`/api/tasks/${id}/rerun`, {}).then((r) => r.task),
  fork: (id: string, body: { at: 'last_commit' | 'base'; description?: string }) => post<{ task: Task }>(`/api/tasks/${id}/fork`, body).then((r) => r.task),
  approvePlan: (id: string) => post(`/api/tasks/${id}/plan/approve`),
  /** B-102: ask the agent a question at an approval; resolves with the answer and the whole thread. */
  ask: (id: string, question: string) => post<{ ok: true; askId: number; answer: string; asks: AskEntry[] }>(`/api/tasks/${id}/ask`, { question }),
  asks: (id: string) => request<{ asks: AskEntry[] }>(`/api/tasks/${id}/asks`).then((r) => r.asks),
  /** B-102 (D-174): ask the coordinator about an open proposal; 409 `coordinator_busy` while it is in a turn. */
  askProposal: (id: number, question: string) => post<{ ok: true; askId: number; answer: string; asks: AskEntry[] }>(`/api/proposals/${id}/ask`, { question }),
  proposalAsks: (id: number) => request<{ asks: AskEntry[] }>(`/api/proposals/${id}/asks`).then((r) => r.asks),
  rejectPlan: (id: string, comment: string) => post(`/api/tasks/${id}/plan/reject`, { comment }),
  approvePR: (id: string) => post(`/api/tasks/${id}/pr/approve`),
  /** B-102 (D-176): send the finished change back to the agent; it makes the changes and comes back to the PR approval. */
  requestPRChanges: (id: string, comment: string) => post(`/api/tasks/${id}/pr/request-changes`, { comment }),
  rejectPR: (id: string, comment?: string) => post(`/api/tasks/${id}/pr/reject`, { comment }),
  resume: (id: string, body: ResumeBody) => post<{ ok: true; task: Task; discardsUncommitted: boolean; warning: string }>(`/api/tasks/${id}/resume`, body),
  stop: (id: string) => post(`/api/tasks/${id}/stop`),
  history: (id: string) => request<{ events: WireEvent[] }>(`/api/tasks/${id}/history`).then((r) => r.events),
  audit: (f: Record<string, string | number | undefined>) =>
    request<{ total: number; limit: number; offset: number; events: AuditRow[] }>(`/api/audit${auditQueryString(f)}`),
  /** B-107: the event types among the events matching `f` (its `type` ignored), with their counts. */
  auditTypes: (f: Record<string, string | number | undefined>) => request<{ types: { type: string; count: number }[] }>(`/api/audit/types${auditQueryString(f)}`),
  auditExportUrl: (f: Record<string, string | number | undefined>) => `/api/audit/export${auditQueryString(f)}`,
  verifyAudit: () => request<VerifyResult>('/api/audit/verify'),
  settings: () => request<SettingsData>('/api/settings'),
  saveSettings: (s: Partial<Pick<SettingsData, 'defaultMaxIterations' | 'defaultBudgetCap' | 'allowFlowsWithoutReview' | 'coordinatorEnabled' | 'coordinatorMaxTurns' | 'maxParallel' | 'maxPerProject' | 'denylist' | 'defaultImplementer' | 'defaultReviewer' | 'defaultCoordinator' | 'enabledModels'>>) => request<SettingsData>('/api/settings', { method: 'PUT', json: s }),
  models: () => request<ModelView[]>('/api/models'),
  checkModels: (ref?: { provider: string; model: string }) => post<{ checked: { provider: string; model: string }[]; models: ModelView[] }>('/api/models/check', ref),
  summary: (id: string) => request<TaskSummary>(`/api/tasks/${id}/summary`),
  gateStats: (projectId?: string) => request<GateStatsResult>(`/api/harness/gates${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  gateDefs: (projectId: string) => request<GateDefsResult>(`/api/projects/${encodeURIComponent(projectId)}/gates`),
  testGate: (projectId: string, gate: string) => post<GateSelfTestResult>(`/api/projects/${encodeURIComponent(projectId)}/gates/${encodeURIComponent(gate)}/test`),
  authStatus: () => request<{ claude: AuthStatus; codex: AuthStatus; copilot?: AuthStatus }>('/api/auth-status'),
};
