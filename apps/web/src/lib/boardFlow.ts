import { childCounts, proposalSummary, proposalTitle, sessionGroup, type BoardCoordinator, type BoardSession } from './board';
import { EPIC_END_LABEL, sessionNow, type BoardEpic, type SessionGroup } from './boardLayout';
import { plural } from './format';
import { sessionTitle } from './sessions';
import { buildSwimlane } from './swimlane';

/* B-100: pure helpers of the Live board flow diagram (docs/design/CrossSession.dc.html): the selected session, the dispatch
   strip, the compact card status, the "@coordinator · proposal" and "back to @coordinator · epic sign-off" boxes.
   Components: pages/Board.tsx, board/FlowDiagram.tsx, board/SessionCard.tsx, board/SessionSwimlane.tsx. */

/* ---- selected session (its swimlane is shown in one wide block below the diagram) ---- */

/** Sessions in the order the cards show them: group by group (epics, then "Other sessions"). */
export function orderedSessions<T>(groups: readonly SessionGroup<T>[]): T[] {
  return groups.flatMap((g) => g.sessions);
}

type Selectable = Pick<BoardSession, 'taskId' | 'pendingApproval' | 'queued' | 'waitingOn' | 'agents' | 'flowSteps' | 'audit' | 'currentStep' | 'steps'>;

/** A session waits for the user: an approval (plan / PR), or a swimlane step that needs you. */
export const needsYou = (s: Selectable): boolean => sessionGroup(s) === 'needs' || sessionNow(s).kind === 'needs-you';

/** Default selection, in card order: the first session that needs you, else the first running one, else the first; null when empty. */
export function defaultSelectedId(ordered: readonly Selectable[]): string | null {
  const pick = ordered.find(needsYou) ?? ordered.find((s) => sessionGroup(s) === 'running') ?? ordered[0];
  return pick?.taskId ?? null;
}

/** The session to show: the one the user clicked while it is still on the board, else the default. */
export function resolveSelectedId(ordered: readonly Selectable[], selected: string | null | undefined): string | null {
  if (selected && ordered.some((s) => s.taskId === selected)) return selected;
  return defaultSelectedId(ordered);
}

/** B-103: the session picked in the URL (`?s=17`) as a #seq; null when absent or not a positive integer. */
export function pickedSeqOf(param: string | null | undefined): number | null {
  if (!param || !/^\d+$/.test(param)) return null;
  const n = Number(param);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Heading of the swimlane block: "#17 Model picker end-to-end · inside the session". */
export const swimlaneTitle = (s: Pick<BoardSession, 'seq' | 'description'>): string => `#${s.seq} ${sessionTitle(s, 80)} · inside the session`;

/** Sub line of the swimlane block: "flow standard · one row per agent · read left → right · 2 running in parallel". */
export function swimlaneSub(s: Pick<BoardSession, 'flow' | 'flowSteps' | 'audit'>): string {
  const n = s.flowSteps && s.flowSteps.length > 0 ? buildSwimlane(s.flowSteps, s.audit ?? []).runningNow.length : 0;
  const running = n === 0 ? 'nothing running' : n === 1 ? '1 running' : `${n} running in parallel`;
  return `flow ${s.flow} · one row per agent · read left → right · ${running}`;
}

/* ---- compact session card ---- */

export interface SessionStatus {
  key: 'needs' | 'running' | 'paused' | 'queued';
  text: string;
  tone: 'wait' | 'run' | 'idle';
}

/**
 * B-103: the one status line of a card, in the same words as the coordinator card (lib/board.ts `childStatus`):
 * "needs you · approve the plan", "waiting for #3, #5" (held by a dependency, started or not), "queued · no free slot",
 * "running · Implement · implementer" (the step and who works on it), "starting".
 */
/** "implement · implementer" says the same thing twice: the agent is dropped when its name starts with the step's. */
function shortNow(part: string): string {
  const [label, row] = part.split(' · ');
  return row && label && row.toLowerCase().startsWith(label.toLowerCase()) ? label : part;
}

export function sessionStatus(s: Selectable): SessionStatus {
  const g = sessionGroup(s);
  if (g === 'needs') return { key: 'needs', text: `needs you · approve the ${s.pendingApproval === 'pr' ? 'PR' : 'plan'}`, tone: 'wait' };
  const w = s.waitingOn ?? [];
  if (w.length > 0) return { key: g === 'queued' ? 'queued' : 'paused', text: `waiting for ${w.map((x) => `#${x.seq}`).join(', ')}`, tone: 'wait' };
  if (g === 'queued') return { key: 'queued', text: 'queued · no free slot', tone: 'idle' };
  const now = sessionNow(s);
  if (now.kind === 'needs-you') return { key: 'needs', text: now.text.replace(/^needs you: /, 'needs you · '), tone: 'wait' };
  return { key: 'running', text: now.kind === 'idle' ? now.text : `running · ${now.text.split(', ').map(shortNow).join(', ')}`, tone: 'run' };
}

/* ---- B-101: motion of a card ---- */

/** An agent of the session is at work right now (not queued, paused or waiting for you): the dispatch dot runs to its card. */
export const isWorking = (s: Selectable): boolean => sessionGroup(s) === 'running' && sessionNow(s).kind === 'running';

/** The card's status dot pulses: an agent works, or the session waits for you. */
export const isLive = (s: Selectable): boolean => isWorking(s) || needsYou(s);

/* ---- dispatch strip ---- */

/**
 * "dispatch to child sessions · 2 running · 1 queued · each in its own worktree" ("dispatch to sessions" without an epic).
 * Running = started sessions (they hold a worktree: running, needing you or paused); queued = not started yet.
 */
export function dispatchText(sessions: readonly Pick<BoardSession, 'queued'>[], hasEpic: boolean): string {
  const queued = sessions.filter((s) => s.queued).length;
  return `dispatch to ${hasEpic ? 'child sessions' : 'sessions'} · ${sessions.length - queued} running · ${queued} queued · each in its own worktree`;
}


/* ---- coordinator boxes of the diagram ---- */

/** Sessions a coordinator's proposals may name (its children, their dependencies, itself), to show #seq instead of ids. */
export function coordinatorKnown(c: Pick<BoardCoordinator, 'taskId' | 'seq' | 'children'>): { taskId: string; seq: number }[] {
  const known = c.children.flatMap((k) => [{ taskId: k.taskId, seq: k.seq }, ...k.waitingOn.map((w) => ({ taskId: w.taskId, seq: w.seq }))]);
  known.push({ taskId: c.taskId, seq: c.seq });
  return known;
}

export interface ProposalBox {
  /** "#20 · Split into sessions" (the coordinator's #seq only when several epics run). */
  title: string;
  /** First summary line of the proposal, '' when it has none. */
  detail: string;
  /** Other open proposals (shown in the coordinator column). */
  more: number;
}

/** "@coordinator · proposal" box: the newest open proposal over all coordinators (highest id); null when none is open. */
export function latestProposal(coordinators: readonly Pick<BoardCoordinator, 'taskId' | 'seq' | 'children' | 'openProposals'>[]): ProposalBox | null {
  let best: { c: (typeof coordinators)[number]; p: BoardCoordinator['openProposals'][number] } | undefined;
  let total = 0;
  for (const c of coordinators)
    for (const p of c.openProposals) {
      total++;
      if (!best || p.id > best.p.id) best = { c, p };
    }
  if (!best) return null;
  const { c, p } = best;
  const title = `${coordinators.length > 1 ? `#${c.seq} · ` : ''}${proposalTitle(p.kind)}`;
  return { title, detail: proposalSummary(p.kind, p.payload, coordinatorKnown(c))[0] ?? '', more: total - 1 };
}

/**
 * "back to @coordinator · epic sign-off" box, one line per epic: a running one "#20: 1 / 3 child PRs created · sign off in
 * the coordinator column"; an ended one (B-098) "#20 signed off · 2 child sessions still on the board".
 */
export function signoffLines(epics: readonly BoardEpic[], coordinators: readonly Pick<BoardCoordinator, 'taskId' | 'children'>[]): string[] {
  return epics.map((e) => {
    if (e.ended) return `#${e.seq} ${EPIC_END_LABEL[e.ended]} · ${plural(e.children, 'child session')} still on the board`;
    const c = coordinators.find((x) => x.taskId === e.taskId);
    const n = childCounts(c?.children ?? []);
    return `#${e.seq}: ${n.done} / ${n.total} child PRs created · sign off in the coordinator column`;
  });
}
