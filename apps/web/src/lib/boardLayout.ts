import { childDepLabel, sortSessions, stepLabel, type BoardCoordinator, type BoardLogEntry, type BoardSession } from './board';
import { sessionTitle, slotsText, type Slots } from './sessions';
import { buildSwimlane, defaultRowKey } from './swimlane';

/* B-084 / B-085 / B-090: pure layout helpers of the Live board (header summary, agent legend, dispatch cards grouped by
   epic, the epic log). Shapes follow GET /api/board (lib/board.ts). Components: board/Session*.tsx, BoardHeader.tsx, EpicLog.tsx. */

/* ---- agent colours (one colour per agent, the same in the legend, the dispatch cards and the swimlane row heads) ---- */

/**
 * Colour keys; CSS classes `agent-<tone>` in styles.css. Providers keep their design colour (claude orange, codex light,
 * copilot violet); the harness rows and the user have their own; any other agent name gets one of four extra colours by a
 * stable hash, so the same name is always the same colour on the page.
 */
export type AgentTone = 'claude' | 'codex' | 'copilot' | 'harness' | 'jev' | 'you' | 'coord' | 'x1' | 'x2' | 'x3' | 'x4';

const PROVIDER_TONES: Record<string, AgentTone> = { claude: 'claude', codex: 'codex', copilot: 'copilot' };
/** Built-in agents of the bugfix flow are Claude writers (D-149). */
const BUILTIN_TONES: Record<string, AgentTone> = { tester: 'claude', builder: 'claude' };
const EXTRA: AgentTone[] = ['x1', 'x2', 'x3', 'x4'];

function hashTone(name: string): AgentTone {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return EXTRA[h % EXTRA.length]!;
}

/** Colour of a provider id ("claude", "codex", "copilot"; anything else, e.g. "fake", by hash). */
export function providerTone(provider: string): AgentTone {
  return PROVIDER_TONES[provider] ?? hashTone(provider);
}

/**
 * Colour of a swimlane row / agent of one session: `orchestrator`, `jev`, `you`, `coordinator` are fixed; `implementer` and
 * `reviewer` take their provider's colour; `reviewers` (a merged review, B-070) the reviewer's; a named agent its own.
 */
export function agentTone(rowKey: string, s?: Pick<BoardSession, 'agents'>): AgentTone {
  if (rowKey === 'orchestrator') return 'harness';
  if (rowKey === 'jev') return 'jev';
  if (rowKey === 'you') return 'you';
  if (rowKey === 'coordinator') return 'coord';
  if (rowKey === 'implementer') return providerTone(s?.agents.implementer.provider ?? 'claude');
  if (rowKey === 'reviewer' || rowKey === 'reviewers') return providerTone(s?.agents.reviewer.provider ?? 'codex');
  return BUILTIN_TONES[rowKey] ?? hashTone(rowKey);
}

export interface SessionAgent {
  /** Row key of the swimlane (implementer, reviewer, or the agent name). */
  key: string;
  /** "implementer · claude", "@tester", "reviewers: a, b". */
  label: string;
  tone: AgentTone;
}

/**
 * Agents a session uses, in flow order: the agent named by a step (`@name`), the reviewers of a merged review, else the role
 * of the step with its provider. Without flow steps (older server) the implementer and reviewer.
 */
export function sessionAgents(s: Pick<BoardSession, 'agents' | 'flowSteps'>): SessionAgent[] {
  const out: SessionAgent[] = [];
  const add = (key: string, label: string) => {
    if (!out.some((a) => a.key === key)) out.push({ key, label, tone: agentTone(key, s) });
  };
  const role = (key: 'implementer' | 'reviewer') => add(key, `${key} · ${s.agents[key].provider}`);
  const steps = s.flowSteps ?? [];
  if (steps.length === 0) {
    role('implementer');
    role('reviewer');
    return out;
  }
  for (const st of steps) {
    const key = defaultRowKey(st);
    if (key === 'orchestrator' || key === 'you') continue;
    if (key === 'reviewers') for (const a of st.agents ?? []) add(a, `@${a}`);
    else if (key === 'implementer' || key === 'reviewer') role(key);
    else add(key, `@${key}`);
  }
  return out;
}

/* ---- B-084: header summary, banner, legend ---- */

export interface SummaryPart {
  key: 'project' | 'epic' | 'children' | 'sessions' | 'slots';
  text: string;
}

/** How an epic whose coordinator left the board ended (B-098): Epic sign-off, or anything else (stopped, failed). */
export type EpicEnd = 'signed_off' | 'ended';

/** An epic on the board: a running coordinator, or (B-098) an ended one whose child sessions are still on the board. */
export interface BoardEpic {
  taskId: string;
  seq: number;
  description: string;
  /** null while the coordinator runs; set once it left the board while some of its child sessions remain. */
  ended: EpicEnd | null;
  /** Child sessions: all of a running coordinator's children; of an ended epic, those still on the board. */
  children: number;
}

export const EPIC_END_LABEL: Record<EpicEnd, string> = { signed_off: 'signed off', ended: 'ended' };

/**
 * B-098: the epics of the board, by #seq. A running coordinator is one; a coordinator that ended (Epic sign-off) leaves
 * `coordinators`, but its children still on the board carry `epic` from the server (with `ended`), so the epic stays,
 * marked "signed off" (or "ended" when it was stopped or failed; also when an older server sent no `ended`).
 */
export function boardEpics(b: {
  sessions: readonly Pick<BoardSession, 'taskId' | 'epic'>[];
  coordinators?: readonly Pick<BoardCoordinator, 'taskId' | 'seq' | 'description' | 'children'>[];
}): BoardEpic[] {
  const out: BoardEpic[] = (b.coordinators ?? []).map((c) => ({ taskId: c.taskId, seq: c.seq, description: c.description, ended: null, children: c.children.length }));
  for (const s of b.sessions) {
    const epic = s.epic;
    if (!epic) continue;
    const e = out.find((x) => x.taskId === epic.taskId);
    // A child of a running coordinator is already counted in its `children`.
    if (e && !e.ended) continue;
    if (e) e.children++;
    else out.push({ taskId: epic.taskId, seq: epic.seq, description: epic.description, ended: epic.ended ?? 'ended', children: 1 });
  }
  return out.sort((a, z) => a.seq - z.seq);
}

const epicRef = (e: Pick<BoardEpic, 'seq' | 'ended'>) => `#${e.seq}${e.ended ? ` (${EPIC_END_LABEL[e.ended]})` : ''}`;

/**
 * "project aidev · epic #20 · 5 child sessions · slots 4/4". Projects are the ones on the board (sessions and coordinators),
 * named from `projectNames` when known; epics are `boardEpics` (B-098: a signed-off epic stays while its children are on the
 * board: "epic #20 (signed off)"); child sessions are the epics' children (all of a running coordinator's, not only those
 * still on the board), and without an epic the number of sessions on the board.
 */
export function boardSummary(
  b: { sessions: readonly Pick<BoardSession, 'projectId' | 'taskId' | 'epic'>[]; coordinators?: readonly Pick<BoardCoordinator, 'projectId' | 'taskId' | 'seq' | 'description' | 'children'>[]; slots: Slots },
  projectNames: Readonly<Record<string, string>> = {},
): SummaryPart[] {
  const coords = b.coordinators ?? [];
  const epics = boardEpics(b);
  const projects = [...new Set([...coords.map((c) => c.projectId), ...b.sessions.map((s) => s.projectId)])];
  const parts: SummaryPart[] = [];
  if (projects.length === 1) parts.push({ key: 'project', text: `project ${projectNames[projects[0]!] ?? projects[0]!.slice(0, 8)}` });
  else if (projects.length > 1) parts.push({ key: 'project', text: `${projects.length} projects` });
  if (epics.length > 0) {
    parts.push({ key: 'epic', text: `${epics.length === 1 ? 'epic' : 'epics'} ${epics.map(epicRef).join(', ')}` });
    const n = epics.reduce((sum, e) => sum + e.children, 0);
    parts.push({ key: 'children', text: `${n} child session${n === 1 ? '' : 's'}` });
  } else {
    const n = b.sessions.length;
    parts.push({ key: 'sessions', text: `${n} session${n === 1 ? '' : 's'}` });
  }
  parts.push({ key: 'slots', text: `slots ${slotsText(b.slots)}` });
  return parts;
}

export const BANNER_TEXT = 'COORDINATOR PROPOSES · HARNESS ENFORCES · YOU APPROVE';

export interface BannerPart {
  text: string;
  /** Role colour (`agent-<tone>`); null = plain text. */
  tone: AgentTone | null;
}

/**
 * B-100: the rule banner in parts, each phrase in its role colour (coordinator, harness, you), prefixed by "EPIC #20" when
 * exactly one epic is on the board ("EPIC #20 (SIGNED OFF)" once signed off, B-098).
 */
export function bannerParts(epics: readonly Pick<BoardEpic, 'seq' | 'ended'>[] = []): BannerPart[] {
  const rule: BannerPart[] = [
    { text: 'COORDINATOR PROPOSES', tone: 'coord' },
    { text: 'HARNESS ENFORCES', tone: 'harness' },
    { text: 'YOU APPROVE', tone: 'you' },
  ];
  return epics.length === 1 ? [{ text: `EPIC ${epicRef(epics[0]!).toUpperCase()}`, tone: null }, ...rule] : rule;
}

/** "EPIC #20 · COORDINATOR PROPOSES · …" with one epic on the board, the bare rule otherwise. */
export function bannerText(epics: readonly Pick<BoardEpic, 'seq' | 'ended'>[] = []): string {
  return bannerParts(epics)
    .map((p) => p.text)
    .join(' · ');
}

export interface LegendItem {
  key: string;
  label: string;
  sub: string;
  tone: AgentTone;
}

/**
 * Colour legend of the agents present on the board: the coordinator (when an epic is on the board, B-098: signed off too), the orchestrator and jev rows of
 * every swimlane, each agent of the sessions (same colour as in their swimlane), and you (approvals). One item per agent
 * and colour: two sessions reviewing with different providers give two "reviewer" items.
 */
export function boardLegend(sessions: readonly Pick<BoardSession, 'agents' | 'flowSteps'>[], coordinators: readonly unknown[] = []): LegendItem[] {
  const out: LegendItem[] = [];
  if (coordinators.length > 0) out.push({ key: 'coordinator', label: '@coordinator', sub: 'proposes · read-only', tone: 'coord' });
  out.push({ key: 'orchestrator', label: 'orchestrator', sub: 'aidev harness · gates', tone: 'harness' });
  out.push({ key: 'jev', label: 'jev', sub: 'decider', tone: 'jev' });
  for (const s of sessions) {
    for (const a of sessionAgents(s)) {
      const key = `${a.key}:${a.tone}`;
      if (out.some((x) => x.key === key)) continue;
      const [name, provider] = a.label.split(' · ');
      out.push({ key, label: name!, sub: provider ?? 'agent', tone: a.tone });
    }
  }
  out.push({ key: 'you', label: 'you', sub: 'approvals', tone: 'you' });
  return out;
}

/* ---- B-085: dispatch card ---- */

export interface SessionNow {
  text: string;
  /** Colour of the agent doing the work (absent when nobody works: queued, paused, needs you). */
  tone?: AgentTone;
  kind: 'running' | 'needs-you' | 'waiting' | 'idle';
}

/**
 * What the session is doing now: "needs you: approve the plan", "waiting for #3", "waiting for a free slot", else the running
 * step of the swimlane with its agent ("Implement · implementer"), else the current display step.
 */
export function sessionNow(s: Pick<BoardSession, 'agents' | 'flowSteps' | 'audit' | 'pendingApproval' | 'queued' | 'waitingOn' | 'currentStep' | 'steps'>): SessionNow {
  if (s.pendingApproval) return { text: `needs you: approve the ${s.pendingApproval === 'plan' ? 'plan' : 'pull request'}`, kind: 'needs-you' };
  const w = s.waitingOn ?? [];
  if (w.length > 0) return { text: `${s.queued ? 'waiting' : 'paused, waiting'} for ${w.map((x) => `#${x.seq}`).join(', ')}`, kind: 'waiting' };
  if (s.queued) return { text: 'waiting for a free slot', kind: 'waiting' };
  if (s.flowSteps && s.flowSteps.length > 0) {
    const run = buildSwimlane(s.flowSteps, s.audit ?? []).runningNow;
    if (run.length > 0) {
      const needs = run.find((r) => r.status === 'needs-you');
      if (needs) return { text: `needs you: ${needs.label}`, kind: 'needs-you' };
      return { text: run.map((r) => `${r.label} · ${r.row}`).join(', '), tone: agentTone(run[0]!.row, s), kind: 'running' };
    }
  }
  const cur = s.currentStep ?? s.steps.find((x) => x.status === 'running' || x.status === 'waiting')?.key ?? null;
  return cur ? { text: stepLabel(cur), kind: 'running' } : { text: 'starting', kind: 'idle' };
}

/** Dependencies of a card: "after #3", "stacked on #3, after #5"; '' when none. */
export function sessionDeps(s: Pick<BoardSession, 'waitingOn'>): string {
  return childDepLabel({ waitingOn: s.waitingOn ?? [] });
}

export interface SessionGroup<T> {
  key: string;
  /** "Epic #20: model selection" or "Other sessions"; null when no epic has sessions on the board (no headings then). */
  title: string | null;
  epicTaskId: string | null;
  sessions: T[];
}

/**
 * Sessions grouped under their epic (a coordinator's `children`, else the session's own `epic` from the server), epics in
 * #seq order, then "Other sessions". Inside a group by #seq (B-103: a card keeps its place whatever its state). Empty groups are dropped.
 */
export function groupSessionsByEpic<T extends Pick<BoardSession, 'taskId' | 'seq' | 'epic'>>(
  sessions: readonly T[],
  coordinators: readonly Pick<BoardCoordinator, 'taskId' | 'seq' | 'description' | 'children'>[] = [],
): SessionGroup<T>[] {
  const epics = new Map<string, { seq: number; description: string; ended: EpicEnd | null }>();
  for (const c of coordinators) epics.set(c.taskId, { seq: c.seq, description: c.description, ended: null });
  const epicOf = (s: T): string | null => {
    const c = coordinators.find((x) => x.children.some((ch) => ch.taskId === s.taskId));
    if (c) return c.taskId;
    if (s.epic) {
      if (!epics.has(s.epic.taskId)) epics.set(s.epic.taskId, { seq: s.epic.seq, description: s.epic.description, ended: s.epic.ended ?? 'ended' });
      return s.epic.taskId;
    }
    return null;
  };
  const by = new Map<string | null, T[]>();
  for (const s of sortSessions(sessions)) {
    const k = epicOf(s);
    by.set(k, [...(by.get(k) ?? []), s]);
  }
  const epicIds = [...epics.keys()].filter((id) => by.has(id)).sort((a, b) => epics.get(a)!.seq - epics.get(b)!.seq);
  if (epicIds.length === 0) return sessions.length === 0 ? [] : [{ key: 'all', title: null, epicTaskId: null, sessions: by.get(null) ?? [] }];
  const groups: SessionGroup<T>[] = epicIds.map((id) => {
    const e = epics.get(id)!;
    // B-098: an epic whose coordinator left the board keeps its heading, marked "signed off" / "ended".
    return { key: id, title: `Epic #${e.seq}${e.ended ? ` (${EPIC_END_LABEL[e.ended]})` : ''}: ${sessionTitle(e, 60)}`, epicTaskId: id, sessions: by.get(id)! };
  });
  const rest = by.get(null);
  if (rest?.length) groups.push({ key: 'other', title: 'Other sessions', epicTaskId: null, sessions: rest });
  return groups;
}

/* ---- B-090: epic log ---- */

export interface LogGroup {
  key: string;
  title: string;
  epicTaskId: string | null;
  /** Oldest first (tail -f: the newest line is at the bottom). */
  entries: BoardLogEntry[];
}

/**
 * The harness log split by epic: an entry belongs to an epic when it is the coordinator's own or one of its children's
 * (`epicTaskId` from the server, else the board's coordinators). Epics first (#seq order), then "Other". Newest at the bottom.
 */
export function groupLog(
  entries: readonly BoardLogEntry[],
  coordinators: readonly Pick<BoardCoordinator, 'taskId' | 'seq' | 'description' | 'children'>[] = [],
  sessions: readonly Pick<BoardSession, 'taskId' | 'epic'>[] = [],
): LogGroup[] {
  const epicOf = (e: BoardLogEntry): string | null => {
    if (e.epicTaskId) return e.epicTaskId;
    if (!e.taskId) return null;
    const c = coordinators.find((x) => x.taskId === e.taskId || x.children.some((ch) => ch.taskId === e.taskId));
    return c?.taskId ?? sessions.find((s) => s.taskId === e.taskId)?.epic?.taskId ?? null;
  };
  const ordered = [...entries].sort((a, b) => a.id - b.id);
  const by = new Map<string | null, BoardLogEntry[]>();
  for (const e of ordered) {
    const k = epicOf(e);
    by.set(k, [...(by.get(k) ?? []), e]);
  }
  const seqOf = (id: string): number | null => {
    const c = coordinators.find((x) => x.taskId === id);
    if (c) return c.seq;
    const s = sessions.find((x) => x.epic?.taskId === id);
    if (s?.epic) return s.epic.seq;
    return by.get(id)?.find((e) => e.taskId === id)?.seq ?? null;
  };
  const titleOf = (id: string): string => {
    const seq = seqOf(id);
    const desc = coordinators.find((x) => x.taskId === id)?.description ?? sessions.find((x) => x.epic?.taskId === id)?.epic?.description;
    return `Epic ${seq ? `#${seq}` : id.slice(0, 8)}${desc ? `: ${sessionTitle({ description: desc }, 60)}` : ''}`;
  };
  const epicIds = [...by.keys()].filter((k): k is string => k !== null).sort((a, b) => (seqOf(a) ?? 1e9) - (seqOf(b) ?? 1e9));
  const groups: LogGroup[] = epicIds.map((id) => ({ key: id, title: titleOf(id), epicTaskId: id, entries: by.get(id)! }));
  const rest = by.get(null);
  if (rest?.length) groups.push({ key: 'other', title: epicIds.length > 0 ? 'Other' : 'All sessions', epicTaskId: null, entries: rest });
  return groups;
}

const ACTOR_TONES: Record<string, AgentTone> = { gate: 'harness', system: 'harness', user: 'you', jev: 'jev', claude: 'claude', codex: 'codex', copilot: 'copilot' };
const ACTOR_LABELS: Record<string, string> = { gate: 'orchestrator · gate', system: 'orchestrator', user: 'you' };

/** Who wrote a log entry (audit `actor`), named and coloured like the legend: gate/system = orchestrator, user = you. */
export function logActor(e: Pick<BoardLogEntry, 'actor'>): { label: string; tone: AgentTone } {
  return { label: ACTOR_LABELS[e.actor] ?? e.actor, tone: ACTOR_TONES[e.actor] ?? agentTone(e.actor) };
}

/** tail -f: keep following the bottom only while the reader is (nearly) at the bottom; scrolling up stops it. */
export function isAtBottom(el: { scrollTop: number; scrollHeight: number; clientHeight: number }, slack = 24): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= slack;
}

/** "14:03:21" of an ISO timestamp (UTC kept as the browser shows it); the input when unreadable. */
export function logTime(ts: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}
