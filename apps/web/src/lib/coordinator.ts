import { childCounts, coordinatorAtCap, isChildRunning, proposalSummary, proposalTitle, type BoardCoordinator } from './board';

/*
 * B-083: the session page of a `kind: coordinator` task (D-154, D-155). A coordinator runs no flow: PLANNING = a turn
 * is running, AWAITING_PLAN_APPROVAL = waiting for you (open proposals) or for its sessions. There is no plan approval;
 * its proposals are approved one by one (here or on the Live board).
 */

export function isCoordinator(t: { kind?: string | null }): boolean {
  return t.kind === 'coordinator';
}

export interface CoordinatorBadge {
  label: string;
  /** Proposals wait for a decision: point to them (and to the Live board). */
  needsYou: boolean;
}

/**
 * Badge of a coordinator session. `openProposals` = number of open proposals, undefined while unknown (board not
 * loaded, or the coordinator already ended and is not on the board any more).
 */
export function coordinatorBadge(t: { state: string; endReason: string | null; queued?: boolean }, openProposals: number | undefined, atCap = false): CoordinatorBadge {
  const n = openProposals ?? 0;
  if (t.state === 'STOPPED' || t.state === 'FAILED') {
    if (t.endReason === 'coordinator_done') return { label: 'Coordinator done', needsYou: false };
    if (t.endReason === 'user_stop') return { label: 'Coordinator stopped', needsYou: false };
    if (t.endReason === 'budget') return { label: 'Stopped: token budget used up', needsYou: false };
    return { label: t.state === 'FAILED' ? 'Coordinator failed' : 'Coordinator stopped', needsYou: false };
  }
  if (t.queued || t.state === 'CREATED') return { label: 'Queued', needsYou: false };
  if (t.state === 'PLANNING') return { label: 'Coordinator turn running', needsYou: false };
  // B-092: `atCap` = no turn left (coordinatorAtCap of its board entry): it ends once these are decided.
  if (n > 0) return { label: `${atCap ? 'Turn cap reached: ' : ''}${n === 1 ? '1 proposal to review' : `${n} proposals to review`}`, needsYou: true };
  if (openProposals === undefined) return { label: 'Waiting', needsYou: false };
  return { label: 'Waiting for its sessions', needsYou: false };
}

/**
 * Real-run fix: the end note of a coordinator that finished normally (`coordinator_done`): a calm "done" line, not the
 * yellow "Stopped: <reason> (<detail>)" of a stopped session (it repeated "every session of the epic ended").
 * Null for any other end (user stop, budget, failure keep the usual note).
 */
export function coordinatorEndNote(t: { state: string; endReason: string | null; endDetail?: string | null }): string | null {
  if (t.endReason !== 'coordinator_done') return null;
  const detail = (t.endDetail ?? '').trim().replace(/\.$/, '');
  return `Coordinator done${detail ? `: ${detail}` : ''}.`;
}

/**
 * B-086: the live "now" line of a coordinator card: what it is doing right now (D-154: PLANNING = a turn is running,
 * AWAITING_PLAN_APPROVAL = waiting for your decision or for its sessions).
 */
export function coordinatorNow(c: Pick<BoardCoordinator, 'state' | 'turn' | 'maxTurns' | 'queued' | 'children' | 'openProposals'> & Partial<Pick<BoardCoordinator, 'slot'>>): string {
  const n = c.openProposals.length;
  const k = childCounts(c.children);
  if (c.queued || c.state === 'CREATED') return 'queued: waiting for a free slot';
  if (c.state === 'PLANNING') {
    const turn = `turn ${coordinatorTurnText(c.turn, c.maxTurns)}`;
    return k.total === 0 ? `${turn}: reading the epic` : `${turn}: reading ${k.total === 1 ? '1 session' : `${k.total} sessions`}`;
  }
  // B-092: no turn is left; it ends once you decided every open proposal.
  if (n > 0 && coordinatorAtCap(c)) return `turn cap reached: decide the remaining ${n === 1 ? 'proposal' : `${n} proposals`}`;
  if (n > 0) return n === 1 ? '1 proposal waits for you' : `${n} proposals wait for you`;
  // B-091: its next turn is due but every parallel slot is busy (it holds none while waiting).
  if (c.slot === 'requested') return `turn ${c.turn + 1} waits for a free slot`;
  if (k.total === 0) return 'waiting: no session yet';
  if (k.running + k.waiting === 0) return 'every session ended: wraps up next turn';
  const running = c.children.filter((x) => isChildRunning(x.state)).map((x) => `#${x.seq}`);
  // B-097: also name the queued (not started) children
  const queued = c.children.filter((x) => x.state === 'CREATED').map((x) => `#${x.seq}`);
  if (running.length > 0) return `waiting for ${running.join(' ')}${queued.length > 0 ? ` (${queued.join(' ')} queued)` : ''}`;
  return `waiting: ${k.waiting === 1 ? '1 session' : `${k.waiting} sessions`} not started yet`;
}

/** "Turn 2 / 5"; the cap only when known. */
export function coordinatorTurnText(turn: number, maxTurns: number | undefined): string {
  return maxTurns && maxTurns > 0 ? `${turn} / ${maxTurns}` : String(turn);
}

export interface ReadableProposal {
  kind: string;
  title: string;
  lines: string[];
  rationale?: string;
}

/** JSON candidates of a reply like the core parser (D-154): fenced blocks, the outermost `{…}`, the whole text. */
function candidates(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/```[a-zA-Z]*[ \t]*\r?\n?([\s\S]*?)```/g)) if (m[1]?.trim()) out.push(m[1].trim());
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) out.push(text.slice(start, end + 1));
  out.push(text.trim());
  return [...new Set(out)];
}

/**
 * The proposals of a coordinator turn's output (`{proposals: [{kind, payload, rationale?}]}`), as titles and summary
 * lines (same wording as the Live board). null when the text holds no such JSON, so the caller shows the text as is.
 */
export function readableCoordinatorOutput(text: string): ReadableProposal[] | null {
  for (const c of candidates(text)) {
    let raw: unknown;
    try {
      raw = JSON.parse(c);
    } catch {
      continue;
    }
    const list = (raw as { proposals?: unknown } | null)?.proposals;
    if (!Array.isArray(list)) continue;
    return list.flatMap((p) => {
      const o = (p ?? {}) as { kind?: unknown; payload?: unknown; rationale?: unknown };
      if (typeof o.kind !== 'string') return [];
      const rationale = typeof o.rationale === 'string' && o.rationale.trim() ? o.rationale.trim() : undefined;
      return [{ kind: o.kind, title: proposalTitle(o.kind), lines: proposalSummary(o.kind, o.payload), ...(rationale ? { rationale } : {}) }];
    });
  }
  return null;
}
