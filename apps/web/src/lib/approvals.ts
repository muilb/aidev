import { ApiError } from './api';

/* B-106 (D-177): which sessions of an epic ask the user to approve their plan / their PR. Chosen when a split is approved
   (ProposalCard) and changed afterwards (epic card, session page). Pure logic; the components are in board/ApprovalControls.tsx. */

export interface Approvals {
  plan: boolean;
  pr: boolean;
}
export type ApprovalField = keyof Approvals;
export type PartApprovals = Record<string, Approvals>;

export const APPROVAL_FIELDS: readonly ApprovalField[] = ['plan', 'pr'];
export const FIELD_NAME: Record<ApprovalField, string> = { plan: 'plan', pr: 'PR' };

/** Keys of the parts of a split payload, in the order they are listed; [] for anything else. */
export function splitPartKeys(payload: unknown): string[] {
  const tasks = (payload as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(tasks)) return [];
  const keys = tasks.map((t) => (t as { key?: unknown } | null)?.key).filter((k): k is string => typeof k === 'string' && k.length > 0);
  return [...new Set(keys)];
}

/** Every part starts with the epic's setting. */
export function initialPartApprovals(keys: readonly string[], defaults: Approvals): PartApprovals {
  return Object.fromEntries(keys.map((k) => [k, { ...defaults }]));
}

/** The parts with `field` of `key` set (a part that is missing starts from `fallback`). */
export function setPart(parts: PartApprovals, key: string, field: ApprovalField, value: boolean, fallback: Approvals): PartApprovals {
  return { ...parts, [key]: { ...(parts[key] ?? fallback), [field]: value } };
}

/** The parts with `field` set for all of `keys`. */
export function setAllParts(parts: PartApprovals, keys: readonly string[], field: ApprovalField, value: boolean, fallback: Approvals): PartApprovals {
  return keys.reduce((acc, k) => setPart(acc, k, field, value, fallback), parts);
}

export type GroupState = 'all' | 'none' | 'mixed';

/** Whether all, none or some of the values are on; `none` for an empty list. */
export function groupState(values: readonly boolean[]): GroupState {
  const on = values.filter(Boolean).length;
  return on === 0 ? 'none' : on === values.length ? 'all' : 'mixed';
}

/**
 * Body field `approvals` of the approve call: only the parts that differ from the epic's setting, undefined when none does
 * (the server then lets every part inherit, as before B-106).
 */
export function approvalsBody(parts: PartApprovals, keys: readonly string[], defaults: Approvals): PartApprovals | undefined {
  const differing = keys.filter((k) => parts[k] && (parts[k].plan !== defaults.plan || parts[k].pr !== defaults.pr));
  return differing.length ? Object.fromEntries(differing.map((k) => [k, { ...parts[k]! }])) : undefined;
}

/** "plan + PR", "plan", "PR" or "none". */
export function approvalsLabel(a: Approvals): string {
  return [a.plan && 'plan', a.pr && 'PR'].filter(Boolean).join(' + ') || 'none';
}

/** What the user will be asked once the split is approved, e.g. "You approve the plan of all 3 sessions and the PR of 1.". */
export function splitApprovalsSummary(parts: PartApprovals, keys: readonly string[], fallback: Approvals): string {
  const n = keys.length;
  const count = (f: ApprovalField) => keys.filter((k) => (parts[k] ?? fallback)[f]).length;
  const plan = count('plan');
  const pr = count('pr');
  if (n === 0) return '';
  if (plan === 0 && pr === 0) return n === 1 ? 'The session runs to its PR without asking you.' : `All ${n} sessions run to their PR without asking you.`;
  const of = (c: number) => (n === 1 ? '' : c === n ? ` of all ${n} sessions` : ` of ${c}`);
  const bits = [plan > 0 ? `the plan${of(plan)}` : '', pr > 0 ? `the PR${of(pr)}` : ''].filter(Boolean);
  return `You approve ${bits.join(' and ')}${n === 1 ? ' of this session' : ''}.`;
}

interface Child {
  taskId: string;
  seq: number;
  state: string;
  approvePlan?: boolean;
  approvePR?: boolean;
}

/** Sessions of an epic that can still take a change: every one that has not created its PR. */
export function openChildren<T extends Pick<Child, 'state'>>(children: readonly T[]): T[] {
  return children.filter((c) => c.state !== 'PR_CREATED');
}

const flagOf = (c: Pick<Child, 'approvePlan' | 'approvePR'>, f: ApprovalField): boolean | undefined => (f === 'plan' ? c.approvePlan : c.approvePR);

/**
 * State of one epic checkbox: the sessions that have not created their PR decide it (all / none / mixed); with none left,
 * the epic's own setting (what a later split starts from). `note` says how many sessions ask, only when they differ.
 */
export function epicFlag(epic: { approvePlan?: boolean; approvePR?: boolean; children: readonly Child[] }, field: ApprovalField): { state: GroupState; note: string } {
  const open = openChildren(epic.children).filter((c) => flagOf(c, field) !== undefined);
  if (open.length === 0) return { state: flagOf(epic, field) ? 'all' : 'none', note: '' };
  const state = groupState(open.map((c) => flagOf(c, field) === true));
  return { state, note: state === 'mixed' ? `${open.filter((c) => flagOf(c, field)).length} of ${open.length} sessions` : '' };
}

/** What the epic control needs: the coordinator's board entry, or `endedEpic` once the coordinator is off the board. */
export interface EpicApprovalsTarget {
  taskId: string;
  approvePlan?: boolean;
  approvePR?: boolean;
  children: readonly Child[];
  /** The coordinator has ended: it creates no further session, so the change reaches the existing ones only. */
  ended?: boolean;
}

/**
 * B-107: the epic of a coordinator that has ended, built from its session page (the board lists running coordinators
 * only). Undefined when no session is left that could take a change (each one created its PR), or on an older server
 * that does not send the sessions' approvals.
 */
export function endedEpic(
  task: { id: string; approvePlan?: boolean; approvePR?: boolean },
  sessions: readonly { id: string; seq: number; state: string; approvePlan?: boolean; approvePR?: boolean }[],
): EpicApprovalsTarget | undefined {
  const children = sessions.map((k) => ({ taskId: k.id, seq: k.seq, state: k.state, approvePlan: k.approvePlan, approvePR: k.approvePR }));
  if (!openChildren(children).some((k) => k.approvePlan !== undefined && k.approvePR !== undefined)) return undefined;
  return { taskId: task.id, approvePlan: task.approvePlan, approvePR: task.approvePR, children, ended: true };
}

export interface ApprovalsResult {
  changed: string[];
  skipped: { taskId: string; reason: 'finished' | 'waiting' | string }[];
}

/** What a change on the epic did, in one line; names the sessions that kept an approval because they wait for it now. */
export function describeEpicChange(r: ApprovalsResult, epic: { taskId: string; children: readonly Pick<Child, 'taskId' | 'seq'>[]; ended?: boolean }): string {
  const sessions = r.changed.filter((id) => id !== epic.taskId).length;
  const waiting = r.skipped.filter((s) => s.reason === 'waiting').map((s) => epic.children.find((c) => c.taskId === s.taskId)?.seq).filter((n): n is number => typeof n === 'number');
  const head = sessions === 0 ? 'No session was changed.' : `Changed ${sessions} ${sessions === 1 ? 'session' : 'sessions'}.`;
  const tail = waiting.length ? ` ${waiting.map((n) => `#${n}`).join(', ')} ${waiting.length === 1 ? 'waits' : 'wait'} for an approval right now: decide it in Needs you.` : '';
  // An ended coordinator creates no further session (B-107).
  return `${head}${tail}${epic.ended ? '' : ' New sessions of this epic start with this setting.'}`;
}

const ERRORS: Record<string, string> = {
  finished: 'This session has created its PR, so there is nothing left to approve.',
  waiting: 'The session is waiting for this approval right now. Approve or reject it instead of turning it off.',
  not_found: 'This session no longer exists.',
};

export function describeApprovalsError(err: unknown): string {
  if (!(err instanceof ApiError)) return err instanceof Error ? err.message : String(err);
  const code = (err.body as { code?: string } | undefined)?.code;
  if (err.status === 404 && !code) return 'This server cannot change approvals yet. Restart it on the current version.';
  return (code && ERRORS[code]) || err.message;
}

/** Whether `field` of a session can be changed now (`on` = its current value): not after its PR, and not turned off while it waits for that approval. */
export function canChangeApproval(t: { state: string }, field: ApprovalField, on: boolean): boolean {
  if (t.state === 'PR_CREATED') return false;
  if (on && t.state === (field === 'plan' ? 'AWAITING_PLAN_APPROVAL' : 'AWAITING_PR_APPROVAL')) return false;
  return true;
}
