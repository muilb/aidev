import { childCounts, proposalSummary, proposalTitle, sessionGroup, type BoardCoordinator, type BoardSession } from './board';
import { EPIC_END_LABEL, agentTone, sessionAgents, sessionNow, type AgentTone, type BoardEpic, type SessionGroup } from './boardLayout';
import { plural } from './format';
import { sessionTitle } from './sessions';
import { buildSwimlane, type CellStatus } from './swimlane';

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

/** One status badge per card: needs you (what to approve), running, paused (waiting on a dependency), queued. */
export function sessionStatus(s: Selectable): SessionStatus {
  const g = sessionGroup(s);
  if (g === 'needs') return { key: 'needs', text: `needs you · ${s.pendingApproval === 'pr' ? 'PR' : 'plan'}`, tone: 'wait' };
  if (g === 'queued') return { key: 'queued', text: 'queued', tone: 'idle' };
  if (g === 'paused') return { key: 'paused', text: 'paused', tone: 'wait' };
  if (sessionNow(s).kind === 'needs-you') return { key: 'needs', text: 'needs you', tone: 'wait' };
  return { key: 'running', text: 'running', tone: 'run' };
}

/* ---- B-101: motion and agents of a card ---- */

/** An agent of the session is at work right now (not queued, paused or waiting for you): the dispatch dot runs to its card. */
export const isWorking = (s: Selectable): boolean => sessionGroup(s) === 'running' && sessionNow(s).kind === 'running';

/** The card's status dot pulses: an agent works, or the session waits for you. */
export const isLive = (s: Selectable): boolean => isWorking(s) || needsYou(s);

export type CardAgentState = 'running' | 'needs-you' | 'done' | 'waiting' | 'failed' | 'idle';

export interface CardAgent {
  /** Swimlane row key (implementer, reviewer, tester, orchestrator, jev) or, for a merged review, the reviewer's name. */
  key: string;
  /** "implementer", "@tester", "orchestrator". */
  name: string;
  /** Provider of a role ("claude"), or what Jev did ("2 answers"). */
  sub?: string;
  tone: AgentTone;
  state: CardAgentState;
  /** "running", "needs you", "done", "waiting", "failed", "idle". */
  text: string;
}

const STATE_TEXT: Record<CardAgentState, string> = { running: 'running', 'needs-you': 'needs you', done: 'done', waiting: 'waiting', failed: 'failed', idle: 'idle' };

/** State of one swimlane row from its cells: running, needs you, all done, still to run (task alive), failed, else idle. */
function rowState(cells: readonly CellStatus[], active: boolean): CardAgentState {
  const own = cells.filter((c) => c !== 'none');
  if (own.includes('running')) return 'running';
  if (own.includes('needs-you')) return 'needs-you';
  if (own.length > 0 && own.every((c) => c === 'done' || c === 'skipped')) return own.includes('done') ? 'done' : 'idle';
  if (active && own.some((c) => c === 'pending' || c === 'next' || c === 'fail')) return 'waiting';
  if (own.includes('fail')) return 'failed';
  return 'idle';
}

/**
 * The agents listed on a card, from the session's swimlane (the same `buildSwimlane` as the wide block): every agent row in
 * flow order (implementer / reviewer with their provider, `@tester`, `@builder`, …; a merged review gives one entry per
 * reviewer, done once it voted), then the orchestrator only while one of its steps runs or waits for you, and Jev only while
 * the session is alive and Jev itself answered for it (calls answered by the fallback rule do not count). Without flow steps (older server): implementer and reviewer, idle.
 */
export function cardAgents(s: Pick<BoardSession, 'agents' | 'flowSteps' | 'audit'>): CardAgent[] {
  const steps = s.flowSteps ?? [];
  const role = (key: string) => (key === 'implementer' || key === 'reviewer' ? s.agents[key].provider : undefined);
  if (steps.length === 0)
    return sessionAgents(s).map((a) => ({ key: a.key, name: a.key, sub: role(a.key), tone: a.tone, state: 'idle', text: STATE_TEXT.idle }));
  const lane = buildSwimlane(steps, s.audit ?? []);
  const out: CardAgent[] = [];
  const push = (key: string, name: string, state: CardAgentState, sub?: string, tone = agentTone(key, s)) =>
    out.push({ key, name, ...(sub ? { sub } : {}), tone, state, text: STATE_TEXT[state] });
  for (const row of lane.rows) {
    const state = rowState(
      row.cells.map((c) => c.status),
      lane.active,
    );
    if (row.kind === 'agent') {
      if (row.key === 'reviewers') {
        const cell = row.cells.find((c) => c.status !== 'none');
        const names = steps.find((st) => st.id === cell?.stepId)?.agents ?? [];
        for (const a of names) push(a, `@${a}`, state === 'running' && cell?.votes?.some((v) => v.agent === a) ? 'done' : state, undefined, agentTone(a, s));
      } else push(row.key, row.key === 'implementer' || row.key === 'reviewer' ? row.key : `@${row.key}`, state, role(row.key));
    } else if (row.kind === 'orchestrator') {
      if (state === 'running' || state === 'needs-you') push('orchestrator', 'orchestrator', state);
    } else if (lane.active && lane.jev.calls > lane.jev.fallbacks) {
      const n = lane.jev.calls - lane.jev.fallbacks;
      push('jev', 'jev', 'done', `${n} answer${n === 1 ? '' : 's'}`);
    }
  }
  return out;
}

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
