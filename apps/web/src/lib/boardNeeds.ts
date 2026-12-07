import { childStatus, type BoardCoordinator, type BoardData, type BoardEvent, type BoardFinished, type BoardSession, type StatusTone } from './board';
import { needsYou } from './boardFlow';
import { groupSessionsByEpic, type SessionGroup } from './boardLayout';
import { reasonLabel } from './format';
import { sessionTitle } from './sessions';

/* B-104 (D-170): Live board, phase 2. Pure helpers of the "Needs you" queue, the finished sessions that stay on the board,
   the summary line of an epic and the epic picker. Components: board/NeedsQueue.tsx, board/SessionGroups.tsx,
   board/EpicPicker.tsx, pages/Board.tsx. */

/* ---- "Needs you" queue ---- */

type Proposal = BoardCoordinator['openProposals'][number];

export type NeedsItem =
  | { key: string; kind: 'plan' | 'pr'; taskId: string; seq: number; title: string; plan?: string }
  | { key: string; kind: 'proposal'; coordinator: BoardCoordinator; proposal: Proposal }
  | { key: string; kind: 'event'; event: BoardEvent };

/**
 * Everything that waits for a decision, in one list: plan / PR approvals by #seq (a session stands still until you answer),
 * then coordinator proposals (oldest first), then harness events (overlap, handoff; oldest first).
 */
export function needsItems(b: Pick<BoardData, 'sessions' | 'events' | 'coordinators'>): NeedsItem[] {
  const approvals: NeedsItem[] = [...b.sessions]
    .filter((s) => s.pendingApproval)
    .sort((a, c) => a.seq - c.seq)
    .map((s) => ({ key: `approval:${s.taskId}`, kind: s.pendingApproval!, taskId: s.taskId, seq: s.seq, title: sessionTitle(s, 160), ...(s.plan ? { plan: s.plan } : {}) }));
  const proposals: NeedsItem[] = (b.coordinators ?? [])
    .flatMap((c) => c.openProposals.map((p) => ({ key: `proposal:${p.id}`, kind: 'proposal' as const, coordinator: c, proposal: p })))
    .sort((a, c) => a.proposal.id - c.proposal.id);
  const events: NeedsItem[] = [...b.events].sort((a, c) => a.id - c.id).map((e) => ({ key: `event:${e.id}`, kind: 'event' as const, event: e }));
  return [...approvals, ...proposals, ...events];
}

/** Items shown before "Show n more". */
export const NEEDS_VISIBLE = 4;

/** "Approve plan" / "Approve PR": the primary button of an approval says what it approves. */
export const approveLabel = (kind: 'plan' | 'pr'): string => (kind === 'plan' ? 'Approve plan' : 'Approve PR');

/* ---- finished sessions ---- */

/** Status of a finished card, in the board vocabulary: "PR created", "failed · max iterations reached", "stopped". */
export function finishedStatus(f: Pick<BoardFinished, 'state' | 'endReason' | 'replacedBy'>): { text: string; tone: StatusTone } {
  // B-115: "failed · run again as #81" says more than the old reason once the session was run again.
  if (f.replacedBy && f.state !== 'PR_CREATED') return childStatus({ state: f.state, waitingOn: [], replacedBy: f.replacedBy });
  const st = childStatus({ state: f.state, waitingOn: [] });
  const why = f.state === 'PR_CREATED' ? '' : reasonLabel(f.endReason);
  return { text: why ? `${st.text} · ${why}` : st.text, tone: st.tone };
}

/* ---- groups: active sessions and finished ones under their epic ---- */

export interface BoardGroup extends SessionGroup<BoardSession> {
  finished: BoardFinished[];
  /** "2 / 5 PRs created · 1 running · 1 needs you · 1 failed". */
  summary: string;
  /** Key of the group in the epic picker and the URL: the epic's #seq, or "other". */
  pick: string;
  /** Short chip label: "Epic #20" / "Other". */
  chip: string;
}

/** Progress of a group in one line; zero counts are left out (the PR count always shows). */
export function groupSummary(sessions: readonly BoardSession[], all: readonly Pick<BoardFinished, 'state' | 'replacedBy'>[]): string {
  // B-115: a session that was run again is history; the session that replaced it is the one counted.
  const finished = all.filter((f) => !f.replacedBy);
  const total = sessions.length + finished.length;
  const done = finished.filter((f) => f.state === 'PR_CREATED').length;
  const failed = finished.filter((f) => f.state === 'FAILED').length;
  const stopped = finished.filter((f) => f.state === 'STOPPED').length;
  const needs = sessions.filter(needsYou).length;
  const waiting = sessions.filter((s) => !needsYou(s) && (s.queued || (s.waitingOn?.length ?? 0) > 0)).length;
  const running = sessions.length - needs - waiting;
  const part = (n: number, text: string) => (n > 0 ? [`${n} ${text}`] : []);
  return [`${done} / ${total} PR${total === 1 ? '' : 's'} created`, ...part(running, 'running'), ...part(needs, needs === 1 ? 'needs you' : 'need you'), ...part(waiting, 'waiting'), ...part(failed, 'failed'), ...part(stopped, 'stopped')].join(' · ');
}

/**
 * The groups of the board: as `groupSessionsByEpic`, with the finished sessions of each group next to its active ones
 * (a group may hold finished sessions only: an epic whose sessions all ended keeps its place until it is signed off).
 */
export function groupBoard(
  sessions: readonly BoardSession[],
  finished: readonly BoardFinished[] = [],
  coordinators: readonly Pick<BoardCoordinator, 'taskId' | 'seq' | 'description' | 'children'>[] = [],
): BoardGroup[] {
  const all: (BoardSession | BoardFinished)[] = [...sessions, ...finished];
  const groups = groupSessionsByEpic(all, coordinators).map((g) => {
    const active = g.sessions.filter((x): x is BoardSession => !('finished' in x));
    const fin = g.sessions.filter((x): x is BoardFinished => 'finished' in x);
    const seq = g.epicTaskId ? (coordinators.find((c) => c.taskId === g.epicTaskId)?.seq ?? g.sessions.find((x) => x.epic?.taskId === g.epicTaskId)?.epic?.seq) : undefined;
    return { ...g, sessions: active, finished: fin, summary: groupSummary(active, fin), pick: seq !== undefined ? String(seq) : 'other', chip: seq !== undefined ? `Epic #${seq}` : 'Other' };
  });
  // Work that is still going comes first: a group that holds only finished sessions goes below the ones with cards
  // (stable otherwise: epics by #seq, then "Other sessions").
  return [...groups.filter((g) => g.sessions.length > 0), ...groups.filter((g) => g.sessions.length === 0)];
}

/** Finished rows are shown as they are up to this many; more are folded behind "n finished". */
export const FINISHED_FOLD_OVER = 3;

/* ---- epic picker (?e=20,22,other) ---- */

/** The groups picked in the URL: #seq numbers and "other", in the order given, without repeats; [] = no pick (show all). */
export function pickedEpicsOf(param: string | null | undefined): string[] {
  if (!param) return [];
  return [...new Set(param.split(',').map((x) => x.trim()).filter((x) => x === 'other' || /^[1-9]\d*$/.test(x)))];
}

/** Click on a chip: add the group to the pick, or take it out. */
export function toggleEpic(picked: readonly string[], key: string): string[] {
  return picked.includes(key) ? picked.filter((k) => k !== key) : [...picked, key];
}

/**
 * The groups to show. No pick, or a pick that matches no group on the board (a stale link): all of them, so the board is
 * never empty because of the filter.
 */
export function visibleGroups<T extends { pick: string }>(groups: readonly T[], picked: readonly string[]): T[] {
  const hit = groups.filter((g) => picked.includes(g.pick));
  return hit.length > 0 ? hit : [...groups];
}

/** The picker shows only when there is something to choose between. */
export const showsEpicPicker = (groups: readonly { title: string | null }[]): boolean => groups.filter((g) => g.title !== null).length > 1;
