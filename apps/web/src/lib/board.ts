import { waitText } from './format';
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
  /**
   * B-085: the epic (coordinator) this session was split from, when it has one (absent from an older server). B-098: `ended`
   * once the coordinator ended (`signed_off` after an Epic sign-off, else `ended`); absent while it runs.
   */
  epic?: { taskId: string; seq: number; description: string; ended?: 'signed_off' | 'ended' };
  /** B-104: the plan text while the session waits for its plan approval (absent from an older server). */
  plan?: string;
}

/** B-104: a session that ended and is still shown (server `keepsFinished`): a compact card, no steps. */
export interface BoardFinished {
  finished: true;
  taskId: string;
  seq: number;
  projectId: string;
  description: string;
  state: string;
  endReason: string | null;
  flow: string;
  prUrl: string | null;
  endedAt: string;
  /** B-115: `#seq` of the session the user started to run this one again; it no longer counts for its epic. */
  replacedBy?: number;
  epic?: BoardSession['epic'];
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
  /** B-090: the epic the entry belongs to (the coordinator itself or the coordinator of the task); null = none. */
  epicTaskId?: string | null;
}

export interface BoardData {
  slots: Slots;
  sessions: BoardSession[];
  /** B-104: ended sessions still on the board, by #seq (absent from an older server). */
  finished?: BoardFinished[];
  events: BoardEvent[];
  locks: BoardLock[];
  harnessLog: BoardLogEntry[];
  /** B-064b: epics with their child sessions and open proposals (absent from an older server). */
  coordinators?: BoardCoordinator[];
}

/** SSE event types after which the board is refetched (locks have no event: the page also polls). */
export const BOARD_EVENT_TYPES: readonly string[] = ['task_state', 'awaiting_approval', 'approval', 'overlap_detected', 'slots_changed', 'deps_changed', 'task_paused', 'task_unpaused', 'cross_event_decided', 'handoff_proposed', 'handoff_applied', 'proposals_created', 'proposal_decided'];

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

/** B-103: sessions by #seq (creation = split order), whatever their state: a card keeps its place while the session runs. Input untouched. */
export function sortSessions<T extends Pick<BoardSession, 'seq'>>(sessions: readonly T[]): T[] {
  return [...sessions].sort((a, b) => a.seq - b.seq);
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

/**
 * B-079: why a queued session has not started. Dependencies not yet at PR_CREATED hold it back (D-137), whatever the slots;
 * "slots are busy" is shown only when nothing else explains the wait. '' when the session is not queued.
 */
export function queuedNote(t: { queued?: boolean; waitingOn?: readonly Pick<WaitingOnRef, 'seq'>[] }): string {
  if (!t.queued) return '';
  const w = t.waitingOn ?? [];
  if (w.length > 0) return `Queued: waiting for ${w.map((x) => `#${x.seq}`).join(', ')} to reach a pull request. This session starts after that.`;
  return 'Queued: all parallel slots are busy. This session starts when one frees up.';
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
  // B-112: a temporary provider error; the same turn runs again after the wait.
  else if (e.type === 'agent_retry' && p) detail = `${String(p.step ?? p.phase ?? 'turn')}, retry ${Number(p.attempt) || 1} of ${Number(p.retries) || 1} in ${waitText(Number(p.waitMs) || 0)}`;
  return `${who}${e.type.replace(/_/g, ' ')}${detail ? `: ${detail}` : ''}`;
}

export function lockText(l: Pick<BoardLock, 'held' | 'waiting'>): string {
  if (!l.held) return l.waiting > 0 ? `free, ${l.waiting} waiting` : 'free';
  return l.waiting > 0 ? `held, ${l.waiting} waiting` : 'held';
}

/* ---- B-064b: coordinator strip ---- */

export interface BoardCoordinatorChild {
  taskId: string;
  seq: number;
  state: string;
  /** B-106 (absent from an older server): what this session asks the user to approve. */
  approvePlan?: boolean;
  approvePR?: boolean;
  /** B-115: `#seq` of the session the user started to run this one again; such a session no longer counts for the epic. */
  replacedBy?: number;
  waitingOn: { taskId: string; seq: number; state: string; kind: 'after' | 'stack' | string }[];
}

export interface BoardProposal {
  id: number;
  kind: string;
  payload: unknown;
  rationale?: string;
}

export interface BoardCoordinator {
  taskId: string;
  seq: number;
  projectId: string;
  description: string;
  state: string;
  endReason: string | null;
  turn: number;
  maxTurns: number;
  /** B-106 (D-177; absent from an older server): what the sessions of a later split ask to approve unless chosen otherwise. */
  approvePlan?: boolean;
  approvePR?: boolean;
  /** B-110 (D-181; absent from an older server): the flow chosen for the sessions of this epic; null = chosen per session. */
  sessionFlow?: string | null;
  children: BoardCoordinatorChild[];
  openProposals: BoardProposal[];
  /** B-086 (absent from an older server): waiting in the queue for a slot. */
  queued?: boolean;
  /**
   * B-091 (D-164; absent from an older server or when not running): `held` = a turn runs and holds a parallel slot,
   * `released` = waiting between turns (no slot), `requested` = its next turn waits for a free slot.
   */
  slot?: 'held' | 'released' | 'requested';
  /** B-086: tokens used by the epic (coordinator + children). */
  tokensUsed?: number;
  /** B-086: parts of every approved split, in creation order. */
  split?: BoardSplitPart[];
}

/** B-086: one part of an approved split (server `BoardSplitPart`). */
export interface BoardSplitPart {
  /** D-163: the approved split this part belongs to; keys (and `after` / `stackOn`) are only unique within it. Absent from an older server. */
  proposalId?: number;
  key: string;
  description: string;
  taskId: string | null;
  seq: number | null;
  after: string[];
  stackOn: string | null;
}

/* ---- B-086: coordinator card ---- */

export interface ChildCounts {
  /** Reached PR_CREATED. */
  done: number;
  /** Started and not ended (a turn running or waiting for an approval). */
  running: number;
  /** Not started yet (queued, or waiting for a dependency). */
  waiting: number;
  /** Ended without a PR (STOPPED / FAILED). */
  ended: number;
  total: number;
}

const ENDED = new Set(['PR_CREATED', 'STOPPED', 'FAILED']);

/** Started and not ended: a running (or approval-waiting) child session. */
export function isChildRunning(state: string): boolean {
  return state !== 'CREATED' && !ENDED.has(state);
}

/** Done / running / waiting / ended counts of a coordinator's child sessions. */
export function childCounts(all: readonly Pick<BoardCoordinatorChild, 'state' | 'replacedBy'>[]): ChildCounts {
  // B-115: a session that was run again is history; the session that replaced it is the one that counts.
  const children = all.filter((k) => !k.replacedBy);
  const c: ChildCounts = { done: 0, running: 0, waiting: 0, ended: 0, total: children.length };
  for (const k of children) {
    if (k.state === 'PR_CREATED') c.done++;
    else if (ENDED.has(k.state)) c.ended++;
    else if (k.state === 'CREATED') c.waiting++;
    else c.running++;
  }
  return c;
}

/**
 * "Split & order" lines of a coordinator card: one per split part, in creation order, e.g. "#12 api", "#14 ui · after #12",
 * "#17 pow · on top of #12". A part without a session (gone) shows its key only; dependencies name sessions when known.
 */
export function splitLines(parts: readonly BoardSplitPart[]): string[] {
  const notes = splitNotes(parts);
  return parts.map((p, i) => `${p.seq !== null ? `#${p.seq} ` : ''}${p.key}${notes[i] ? ` · ${notes[i]}` : ''}`);
}

/** The dependencies of each split part as approved, one string per part: "on top of #12 · after #14", '' when none. */
export function splitNotes(parts: readonly BoardSplitPart[]): string[] {
  // D-163: two splits may both have a part `api`; a reference resolves within its own proposal only.
  const id = (proposalId: number | undefined, key: string) => `${proposalId ?? ''}\u0000${key}`;
  const seqOf = new Map(parts.filter((p) => p.seq !== null).map((p) => [id(p.proposalId, p.key), p.seq as number]));
  return parts.map((p) => {
    const ref = (key: string) => {
      const seq = seqOf.get(id(p.proposalId, key));
      return seq !== undefined ? `#${seq}` : key;
    };
    return [...(p.stackOn ? [`on top of ${ref(p.stackOn)}`] : []), ...(p.after.length ? [`after ${p.after.map(ref).join(', ')}`] : [])].join(' · ');
  });
}

/** Text of the Epic sign-off confirmation (D-162): what the sign-off does and does not do. */
export function signoffConfirmText(c: Pick<BoardCoordinator, 'seq' | 'openProposals' | 'children'>): string {
  const open = c.openProposals.length;
  const live = c.children.filter((k) => !ENDED.has(k.state)).length;
  const rejected = open === 0 ? 'No proposal is open.' : `${open === 1 ? 'The open proposal' : `The ${open} open proposals`} will be rejected.`;
  const kids = live === 0 ? '' : ` ${live === 1 ? 'Its unfinished session keeps' : `Its ${live} unfinished sessions keep`} running; their PRs need no sign-off.`;
  return `Sign off epic #${c.seq}? The coordinator stops for good. ${rejected}${kids}`;
}

const SIGNOFF_ERRORS: Record<string, string> = {
  terminal: 'This coordinator has already ended (or is being stopped).',
  not_found: 'This coordinator no longer exists.',
  not_coordinator: 'This session is not a coordinator.',
};

/**
 * What the Epic sign-off section shows (D-163): the button, the confirmation, or — once a sign-off succeeded — only a note,
 * until the board drops the coordinator (no second sign-off from the same card).
 */
export function signoffStage(s: { confirming: boolean; signedOff: boolean }): 'button' | 'confirm' | 'done' {
  if (s.signedOff) return 'done';
  return s.confirming ? 'confirm' : 'button';
}

/** Message of a failed sign-off call, shown under the button. */
export function describeSignoffError(err: unknown): string {
  if (!(err instanceof ApiError)) return err instanceof Error ? err.message : String(err);
  const code = (err.body as { code?: string } | undefined)?.code;
  return (code && SIGNOFF_ERRORS[code]) || err.message;
}

/** "turn 2/5"; the cap is not shown when unknown. */
export function turnText(c: Pick<BoardCoordinator, 'turn' | 'maxTurns'>): string {
  return c.maxTurns > 0 ? `turn ${c.turn}/${c.maxTurns}` : `turn ${c.turn}`;
}

/** What a coordinator is doing now (D-154: PLANNING = a turn is running, AWAITING_PLAN_APPROVAL = waiting for you or its sessions). */
export function coordinatorStatus(c: Pick<BoardCoordinator, 'state' | 'endReason' | 'openProposals'> & Partial<Pick<BoardCoordinator, 'turn' | 'maxTurns' | 'slot'>>): string {
  if (c.endReason === 'coordinator_done') return 'done';
  if (c.state === 'STOPPED' || c.state === 'FAILED') return c.endReason ? `stopped (${c.endReason.replace(/_/g, ' ')})` : 'stopped';
  if (c.state === 'PLANNING') return 'thinking';
  if (c.openProposals.length > 0) return coordinatorAtCap(c) ? 'turn cap reached: waiting for your decision' : 'waiting for your decision';
  if (c.slot === 'requested') return 'waiting for a free slot';
  return 'waiting for its sessions';
}

/**
 * B-092 (D-164): the coordinator used its last turn and now only waits for you to decide its open proposals; it ends once
 * none is open (its sessions finishing meanwhile start no turn).
 */
export function coordinatorAtCap(c: Pick<BoardCoordinator, 'state'> & Partial<Pick<BoardCoordinator, 'turn' | 'maxTurns'>>): boolean {
  return c.state === 'AWAITING_PLAN_APPROVAL' && !!c.maxTurns && c.maxTurns > 0 && (c.turn ?? 0) >= c.maxTurns;
}

/** Dependency label of a child session: "after #3", "stacked on #3, after #5" or ''. */
export function childDepLabel(c: Pick<BoardCoordinatorChild, 'waitingOn'>): string {
  return c.waitingOn.map((w) => (w.kind === 'stack' ? `stacked on #${w.seq}` : `after #${w.seq}`)).join(', ');
}

/* ---- B-103: one status vocabulary for a session, wherever the board names it ---- */

export type StatusTone = 'ok' | 'run' | 'wait' | 'bad' | 'idle';

/**
 * The status of a child session in the board's words (the same words as the session cards, lib/boardFlow.ts `sessionStatus`):
 * "PR created", "failed", "stopped", "needs you", "waiting for #3, #5" (not started, held by a dependency), "queued"
 * (not started, waits for a slot), else "running".
 */
export function childStatus(k: Pick<BoardCoordinatorChild, 'state' | 'waitingOn' | 'replacedBy'>): { text: string; tone: StatusTone } {
  if (k.state === 'PR_CREATED') return { text: 'PR created', tone: 'ok' };
  // B-115: the failure is history once the session was run again.
  if (k.replacedBy) return { text: `${k.state === 'FAILED' ? 'failed' : 'stopped'} · run again as #${k.replacedBy}`, tone: 'idle' };
  if (k.state === 'FAILED') return { text: 'failed', tone: 'bad' };
  if (k.state === 'STOPPED') return { text: 'stopped', tone: 'idle' };
  if (k.state === 'AWAITING_PLAN_APPROVAL' || k.state === 'AWAITING_PR_APPROVAL') return { text: 'needs you', tone: 'wait' };
  if (k.waitingOn.length > 0) return { text: `waiting for ${k.waitingOn.map((w) => `#${w.seq}`).join(', ')}`, tone: 'wait' };
  if (k.state === 'CREATED') return { text: 'queued', tone: 'idle' };
  return { text: 'running', tone: 'run' };
}

export interface EpicSessionRow {
  key: string;
  taskId: string | null;
  seq: number | null;
  /** Key of the split part the session came from ("cart"); '' for a session added outside a split. */
  name: string;
  status: string;
  tone: StatusTone;
  /** Raw task state ('' for a part without a session). */
  state: string;
  /** Dependencies as approved in the split ("on top of #12"), else the live ones ("stacked on #12"). */
  dep: string;
}

/**
 * B-103: the sessions of an epic as ONE list for the coordinator card (it replaces the split list and the child list, which
 * said the same thing twice): the children by #seq with the name of their split part, their status and their dependency,
 * then the split parts that have no session.
 */
/**
 * B-103: the dependency line under a status. Dropped when the status already says it ("waiting for #3" over "after #3");
 * kept when it adds something ("on top of #3", or the session no longer waits).
 */
export function depNote(status: string, dep: string): string {
  if (!status.startsWith('waiting for ')) return dep;
  const refs = dep.split(', ').map((d) => (d.startsWith('after ') ? d.slice('after '.length) : null));
  return refs.every((r) => r !== null) && refs.join(', ') === status.slice('waiting for '.length) ? '' : dep;
}

export function epicSessionRows(c: Pick<BoardCoordinator, 'children'> & { split?: readonly BoardSplitPart[] }): EpicSessionRow[] {
  const parts = c.split ?? [];
  const notes = splitNotes(parts);
  const used = new Set<number>();
  const rows: EpicSessionRow[] = [...c.children]
    .sort((a, b) => a.seq - b.seq)
    .map((k) => {
      // B-115: a session that runs another one again carries the name of that one's split part.
      let src = k;
      for (let hop = 0; hop < 20 && !parts.some((p) => p.taskId === src.taskId); hop++) {
        const replaced = c.children.find((o) => o.replacedBy === src.seq);
        if (!replaced) break;
        src = replaced;
      }
      const i = src === k ? parts.findIndex((p) => p.taskId === k.taskId) : -1;
      const named = src === k ? i : parts.findIndex((p) => p.taskId === src.taskId);
      if (i >= 0) used.add(i);
      const st = childStatus(k);
      return { key: k.taskId, taskId: k.taskId, seq: k.seq, name: named >= 0 ? parts[named]!.key : '', status: st.text, tone: st.tone, state: k.state, dep: depNote(st.text, (i >= 0 ? notes[i] : '') || childDepLabel(k)) };
    });
  parts.forEach((p, i) => {
    if (!used.has(i)) rows.push({ key: `part:${p.proposalId ?? ''}:${p.key}`, taskId: null, seq: p.seq, name: p.key, status: 'no session', tone: 'idle', state: '', dep: notes[i]! });
  });
  return rows;
}

const PROPOSAL_TITLES: Record<string, string> = { split: 'Split into sessions', depends_on: 'Add dependency', stack: 'Stack sessions', brief: 'Brief', handoff: 'Handoff' };

export function proposalTitle(kind: string): string {
  return PROPOSAL_TITLES[kind] ?? kind.replace(/_/g, ' ');
}

/**
 * Short summary of a proposal payload, one line each (never throws on a malformed payload):
 * split: one line per part with its dependencies and its flow (`sessionFlow` = the epic's, used by a part without one); depends_on / stack: who goes after / on whom; brief: its text.
 */
export function proposalSummary(kind: string, payload: unknown, known: readonly { taskId: string; seq: number }[] = [], sessionFlow?: string | null): string[] {
  const p = (payload ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const ref = (id: string) => {
    const k = known.find((x) => x.taskId === id);
    return k ? `#${k.seq}` : id.slice(0, 8);
  };
  if (kind === 'split') {
    const tasks = Array.isArray(p.tasks) ? p.tasks : [];
    return tasks.flatMap((t) => {
      const o = (t ?? {}) as Record<string, unknown>;
      if (!str(o.key) && !str(o.description)) return [];
      const stackOn = str(o.stackOn);
      const deps = (Array.isArray(o.dependsOn) ? o.dependsOn.filter((d): d is string => typeof d === 'string') : []).filter((d) => d !== stackOn);
      const desc = str(o.description).replace(/\s+/g, ' ').trim();
      // B-110 (D-181): the flow the session of this part will run: its own, else the one chosen for the epic.
      const flow = str(o.flow) || sessionFlow || '';
      const notes = [...(stackOn ? [`on top of ${stackOn}`] : []), ...(deps.length ? [`after ${deps.join(', ')}`] : []), ...(flow ? [`flow ${flow}`] : [])];
      return [`${str(o.key)}: ${desc.length > 120 ? `${desc.slice(0, 117)}...` : desc}${notes.length ? ` (${notes.join('; ')})` : ''}`];
    });
  }
  if (kind === 'depends_on') return str(p.taskId) && str(p.dependsOn) ? [`${ref(str(p.taskId))} starts after ${ref(str(p.dependsOn))}`] : [];
  if (kind === 'stack') return str(p.taskId) && str(p.on) ? [`${ref(str(p.taskId))} is stacked on ${ref(str(p.on))}`] : [];
  if (kind === 'brief') return str(p.text) ? [str(p.text)] : [];
  return [];
}

const PROPOSAL_ERRORS: Record<string, string> = {
  cycle: 'That would make a dependency cycle between the sessions.',
  stack_started: 'Stack needs a session that has not started yet. Fork the session that already started instead.',
  not_open: 'This proposal was already decided.',
  not_found: 'This proposal no longer exists.',
  unsupported: 'This kind of proposal cannot be approved yet.',
  invalid_payload: 'The proposal is not valid and was marked failed.',
  already_finished: 'A session in this proposal already finished.',
  ask_in_progress: 'The coordinator is answering a question. Decide once the answer is in.',
  turn_cap: 'The coordinator has no turn left, so it cannot propose again. Raise "Coordinator turns" in Settings, or reject this proposal and create the sessions yourself.',
  coordinator_ended: 'The coordinator has ended, so this proposal can only be rejected.',
  invalid_approvals: 'The approvals do not match this proposal any more. Reload the board and choose again.',
};

/** Message of a failed approve/reject call, shown where the buttons are. */
export function describeProposalError(err: unknown): string {
  if (!(err instanceof ApiError)) return err instanceof Error ? err.message : String(err);
  const code = (err.body as { code?: string } | undefined)?.code;
  return (code && PROPOSAL_ERRORS[code]) || err.message;
}

const COORDINATOR_CREATE_ERRORS: Record<string, string> = {
  coordinator_disabled: 'The coordinator is turned off. Turn on "Allow coordinator sessions" in Settings first.',
};

/** Message of a failed coordinator create (409); null when the error is not a coordinator one. */
export function describeCoordinatorCreateError(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const code = (err.body as { code?: string } | undefined)?.code;
  return (code && COORDINATOR_CREATE_ERRORS[code]) || null;
}

/** Body of POST /api/proposals/:id/reject: the reason only when typed. */
export function rejectBody(reason: string): { reason?: string } {
  const r = reason.trim();
  return r ? { reason: r } : {};
}
