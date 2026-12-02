import { ApiError } from './api';
import { STEP_LABELS } from './stepper';
import type { SwimEvent, SwimStep } from './swimlane';
import type { Slots } from './sessions';
import type { SummaryStepKey, SummaryStepStatus, WaitingOnRef } from './types';

/* B-062: pure helpers of the Live board (page: pages/Board.tsx). Shapes follow GET /api/board (D-138). */

export interface BoardSession {
  taskId: string;
  seq: number;
  projectId: string;
  description: string;
  state: string;
  iteration: number;
  flow: string;
  currentStep: SummaryStepKey | null;
  steps: { key: SummaryStepKey; status: SummaryStepStatus; iteration: number | null }[];
  agents: { implementer: { provider: string; model: string | null }; reviewer: { provider: string; model: string | null } };
  pendingApproval?: 'plan' | 'pr';
  queued: boolean;
  waitingOn?: WaitingOnRef[];
  /** B-071: full step list of the flow and the reduced audit of the task (swimlane). */
  flowSteps?: SwimStep[];
  audit?: SwimEvent[];
}

export interface BoardEvent {
  id: number;
  kind: string;
  taskIds: string[];
  payload: unknown;
  createdAt: string;
  source: string;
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
}

export interface BoardData {
  slots: Slots;
  sessions: BoardSession[];
  events: BoardEvent[];
  locks: BoardLock[];
  harnessLog: BoardLogEntry[];
}

/** SSE event types after which the board is refetched (locks have no event: the page also polls). */
export const BOARD_EVENT_TYPES: readonly string[] = ['task_state', 'awaiting_approval', 'approval', 'overlap_detected', 'slots_changed', 'deps_changed', 'task_paused', 'task_unpaused', 'cross_event_decided', 'handoff_proposed', 'handoff_applied'];

export function isBoardEvent(ev: { type?: unknown } | null | undefined): boolean {
  return typeof ev?.type === 'string' && BOARD_EVENT_TYPES.includes(ev.type);
}

/** The step to highlight: the server's `currentStep`, else the first running/waiting step; null for a queued session. */
export function currentStepOf(s: Pick<BoardSession, 'currentStep' | 'steps'>): SummaryStepKey | null {
  if (s.currentStep) return s.currentStep;
  return s.steps.find((x) => x.status === 'running' || x.status === 'waiting')?.key ?? null;
}

export type BoardGroup = 'needs' | 'running' | 'paused' | 'queued';

export function sessionGroup(s: Pick<BoardSession, 'pendingApproval' | 'queued' | 'waitingOn'>): BoardGroup {
  if (s.pendingApproval) return 'needs';
  if (s.queued) return 'queued';
  if ((s.waitingOn?.length ?? 0) > 0) return 'paused';
  return 'running';
}

const GROUP_ORDER: BoardGroup[] = ['needs', 'running', 'paused', 'queued'];

/** Needs-you first, then running, paused, queued; by #seq inside a group. Input untouched. */
export function sortSessions<T extends Pick<BoardSession, 'seq' | 'pendingApproval' | 'queued' | 'waitingOn'>>(sessions: readonly T[]): T[] {
  return [...sessions].sort((a, b) => GROUP_ORDER.indexOf(sessionGroup(a)) - GROUP_ORDER.indexOf(sessionGroup(b)) || a.seq - b.seq);
}

export interface SessionLabel {
  key: 'queued' | 'paused' | 'waiting_on' | 'approval';
  text: string;
  tone: 'wait' | 'idle';
}

/** "waiting on #3" / "waiting on #3, #5". */
export function waitingOnText(w: readonly Pick<WaitingOnRef, 'seq'>[]): string {
  return w.length === 0 ? '' : `waiting on ${w.map((x) => `#${x.seq}`).join(', ')}`;
}

/** One short label for the Sessions list / task page: "paused, waiting on #3", "waiting on #3" or '' (B-058). */
export function depLabel(t: { waitingOn?: readonly Pick<WaitingOnRef, 'seq'>[]; paused?: boolean }): string {
  const w = waitingOnText(t.waitingOn ?? []);
  if (!w) return t.paused ? 'paused' : '';
  return t.paused ? `paused, ${w}` : w;
}

/** Labels of a session row: queued / paused / waiting on #N / waiting for plan|PR approval. */
export function sessionLabels(s: Pick<BoardSession, 'pendingApproval' | 'queued' | 'waitingOn'>): SessionLabel[] {
  const out: SessionLabel[] = [];
  if (s.queued) out.push({ key: 'queued', text: 'queued', tone: 'idle' });
  const w = s.waitingOn ?? [];
  if (!s.queued && w.length > 0) out.push({ key: 'paused', text: 'paused', tone: 'wait' });
  if (w.length > 0) out.push({ key: 'waiting_on', text: waitingOnText(w), tone: 'wait' });
  if (s.pendingApproval) out.push({ key: 'approval', text: s.pendingApproval === 'plan' ? 'needs plan approval' : 'needs PR approval', tone: 'wait' });
  return out;
}

export function stepLabel(key: SummaryStepKey): string {
  return STEP_LABELS[key];
}

/* ---- cross-session events ---- */

export const SOURCE_LABELS: Record<string, string> = {
  harness_detected: 'HARNESS DETECTED',
  harness_rule: 'HARNESS RULE',
  coordinator: 'COORDINATOR',
};

/** Unknown sources are shown upper-cased with spaces. */
export function sourceLabel(source: string): string {
  return SOURCE_LABELS[source] ?? source.replace(/_/g, ' ').toUpperCase();
}

export type DecideAction = 'sequence' | 'stack' | 'ignore' | 'approve' | 'reject';

export interface EventButton {
  action: DecideAction;
  label: string;
  /** Lets the user choose who goes first (a select; empty = the server's default order). */
  choosesFirst: boolean;
}

/**
 * Decision buttons of an event: `overlap` (D-137; sequence/stack need exactly two sessions) and `handoff` (B-060: the
 * finding goes into the next implement prompt of the receiving session only when approved).
 */
export function eventButtons(e: Pick<BoardEvent, 'kind' | 'taskIds'>): EventButton[] {
  if (e.kind === 'handoff') {
    return [
      { action: 'approve', label: 'Approve', choosesFirst: false },
      { action: 'reject', label: 'Reject', choosesFirst: false },
    ];
  }
  if (e.kind !== 'overlap') return [];
  const two = e.taskIds.length === 2;
  return [
    ...(two
      ? ([
          { action: 'sequence', label: 'Sequence', choosesFirst: true },
          { action: 'stack', label: 'Stack', choosesFirst: true },
        ] as EventButton[])
      : []),
    { action: 'ignore', label: 'Ignore', choosesFirst: false },
  ];
}

/** Files of an overlap payload (empty for other kinds / malformed payloads). */
export function overlapFiles(payload: unknown): string[] {
  const f = (payload as { files?: unknown } | null | undefined)?.files;
  return Array.isArray(f) ? f.filter((x): x is string => typeof x === 'string') : [];
}

export function eventTitle(e: Pick<BoardEvent, 'kind'>): string {
  return e.kind === 'overlap' ? 'Overlap' : e.kind === 'handoff' ? 'Handoff' : e.kind;
}

/** Findings of a handoff payload as `file:line message` lines (empty for other kinds / malformed payloads). */
export function handoffFindings(payload: unknown): string[] {
  const f = (payload as { findings?: unknown } | null | undefined)?.findings;
  if (!Array.isArray(f)) return [];
  return f.flatMap((x) => {
    const o = x as { file?: unknown; line?: unknown; message?: unknown } | null;
    if (!o || typeof o.message !== 'string') return [];
    const loc = typeof o.file === 'string' && o.file ? `${o.file}${typeof o.line === 'number' && o.line ? `:${o.line}` : ''} ` : '';
    return [`${loc}${o.message}`];
  });
}

/** Who reports to whom: `#from → #to` of a handoff payload, using the board's sessions; null when the payload has no from/to. */
export function handoffDirection(payload: unknown, sessions: readonly Pick<BoardSession, 'taskId' | 'seq'>[]): string | null {
  const p = payload as { from?: unknown; to?: unknown } | null | undefined;
  return typeof p?.from === 'string' && typeof p?.to === 'string' ? `${taskRef(p.from, sessions)} → ${taskRef(p.to, sessions)}` : null;
}

/** `#seq` of a task id, from the board's sessions; the short id when the session is not on the board any more. */
export function taskRef(taskId: string, sessions: readonly Pick<BoardSession, 'taskId' | 'seq'>[]): string {
  const s = sessions.find((x) => x.taskId === taskId);
  return s ? `#${s.seq}` : taskId.slice(0, 8);
}

/** Options of the "first" select: the server default, then each involved task. */
export function firstOptions(taskIds: readonly string[], sessions: readonly Pick<BoardSession, 'taskId' | 'seq'>[]): { value: string; label: string }[] {
  return [{ value: '', label: 'Default order' }, ...taskIds.map((id) => ({ value: id, label: `${taskRef(id, sessions)} first` }))];
}

/** Body of POST /api/cross-events/:id/decide (`first` only when chosen). */
export function decideBody(action: DecideAction, first: string): { action: DecideAction; first?: string } {
  return (action === 'sequence' || action === 'stack') && first ? { action, first } : { action };
}

export interface DecideFailure {
  message: string;
  /** The session to fork, when the server hints `fork` (409 stack_started). */
  forkTaskId?: string;
}

const DECIDE_MESSAGES: Record<string, string> = {
  stack_started: 'Stack needs a session that has not started yet, and both have started. Fork the session that goes first instead.',
  not_open: 'This event was already decided.',
  not_found: 'This event no longer exists.',
  invalid_decision: 'That choice is not valid for this event.',
  cycle: 'That order would make a dependency cycle.',
  already_finished: 'A session in this event already finished.',
};

/** Describe a failed decide call. For 409 `stack_started` (hint `fork`) the session going first (or the first listed) is the one to fork. */
export function describeDecideError(err: unknown, taskIds: readonly string[], first: string): DecideFailure {
  if (!(err instanceof ApiError)) return { message: err instanceof Error ? err.message : String(err) };
  const body = err.body as { code?: string; hint?: string } | undefined;
  const code = body?.code;
  const message = (code && DECIDE_MESSAGES[code]) || err.message;
  if (err.status === 409 && code === 'stack_started' && body?.hint === 'fork') {
    const target = first || taskIds[0];
    return { message, ...(target ? { forkTaskId: target } : {}) };
  }
  return { message };
}

/* ---- harness log & locks ---- */

/** One line of the harness log. */
export function logLine(e: BoardLogEntry): string {
  const who = e.seq ? `#${e.seq} ` : '';
  const p = e.payload as Record<string, unknown> | null;
  let detail = '';
  if (e.type === 'task_state' && p) detail = `${String(p.from ?? '')} → ${String(p.to ?? '')}`;
  else if (e.type === 'overlap_detected' && p) detail = overlapFiles(p).join(', ');
  else if (e.type === 'awaiting_approval' && p) detail = String(p.kind ?? '');
  return `${who}${e.type.replace(/_/g, ' ')}${detail ? `: ${detail}` : ''}`;
}

export function lockText(l: Pick<BoardLock, 'held' | 'waiting'>): string {
  if (!l.held) return l.waiting > 0 ? `free, ${l.waiting} waiting` : 'free';
  return l.waiting > 0 ? `held, ${l.waiting} waiting` : 'held';
}
