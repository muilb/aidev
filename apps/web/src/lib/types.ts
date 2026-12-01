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
  createdAt: string;
  updatedAt: string;
}

export interface SkillInfo {
  name: string;
  description: string;
  extraGates: string[];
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
  provider: 'claude' | 'codex';
  status: 'ok' | 'missing' | 'unknown';
  detail: string;
  apiKeyEnv?: string;
}

export interface SettingsData {
  defaultMaxIterations: number;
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
