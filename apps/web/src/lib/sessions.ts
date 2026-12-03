import { stateTone, truncate, type Tone } from './format';
import { canResumeAny, type Resumable } from './resume';
import { isTerminal, type SummaryStepKey, type SummaryStepStatus } from './types';

/* B-029: pure helpers for the sidebar (recent sessions, slots). The UI says "session", the API keeps `task` (R6). */

export interface SessionLike {
  id: string;
  seq: number;
  description: string;
  state: string;
  pendingApproval: 'plan' | 'pr' | null;
  queued: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Slots {
  running: number;
  max: number;
  queued: number;
  /** B-091 (D-164; absent from an older server): coordinators between two turns, holding no slot. */
  waiting?: number;
}

/** First line of the description, shortened. */
export function sessionTitle(t: { description: string }, max = 48): string {
  return truncate((t.description.split('\n')[0] ?? '').trim() || '(no description)', max);
}

/** Most recently updated first (ties: higher #seq first); `limit` of them. */
export function recentSessions<T extends SessionLike>(tasks: readonly T[], limit = 8): T[] {
  return [...tasks]
    .sort((a, b) => (a.updatedAt === b.updatedAt ? b.seq - a.seq : a.updatedAt < b.updatedAt ? 1 : -1))
    .slice(0, Math.max(0, limit));
}

/** Colour of the status dot: a session waiting for you is "wait" (amber) even while its state reads as running. */
export function sessionDotTone(t: Pick<SessionLike, 'state' | 'pendingApproval' | 'queued'>): Tone {
  if (t.pendingApproval || t.queued) return 'wait';
  return stateTone(t.state);
}

/** "1/2 (+3 queued)": the figures only; the label is rendered by the component. */
export function slotsText(s: Slots | undefined): string {
  if (!s) return '–/–';
  const extra = [...(s.queued > 0 ? [`+${s.queued} queued`] : []), ...(s.waiting ? [`${s.waiting} waiting`] : [])];
  return `${s.running}/${s.max}${extra.length ? ` (${extra.join(', ')})` : ''}`;
}

/** True when every slot is taken. */
export const slotsFull = (s: Slots | undefined): boolean => !!s && s.max > 0 && s.running >= s.max;

/** Applies a `slots_changed` SSE payload (D-124); anything else keeps the previous value. */
export function applySlotsEvent(prev: Slots | undefined, ev: unknown): Slots | undefined {
  const e = ev as { type?: unknown; running?: unknown; max?: unknown; queued?: unknown; waiting?: unknown } | null;
  if (!e || e.type !== 'slots_changed') return prev;
  const { running, max, queued, waiting } = e;
  if (![running, max, queued].every((n) => typeof n === 'number' && Number.isFinite(n))) return prev;
  const w = typeof waiting === 'number' && Number.isFinite(waiting) ? { waiting } : {};
  return { running: running as number, max: max as number, queued: queued as number, ...w };
}

/* ---- B-030: "Needs you", filters, pipeline mini ---- */

export interface SessionRow extends SessionLike {
  projectId: string;
  projectName: string | null;
  iteration: number;
  effectiveMaxIterations: number;
  endReason?: string | null;
  resumable?: Resumable | null;
  steps?: { key: SummaryStepKey; status: SummaryStepStatus; iteration: number | null }[];
  effectiveAgents?: { implementer: { provider: string; model: string | null }; reviewer: { provider: string; model: string | null } };
}

/** `plan`/`pr`: waiting for your approval; `resume`: FAILED/STOPPED and at least one resume target is open (D-114). */
export type NeedsKind = 'plan' | 'pr' | 'resume' | 'budget';

export function needsYouKind(t: Pick<SessionRow, 'state' | 'pendingApproval' | 'resumable'> & { endReason?: string | null }): NeedsKind | null {
  if (t.pendingApproval) return t.pendingApproval;
  // B-072: a session that used up its token budget is resumable with a higher cap (shown as its own kind).
  if ((t.state === 'FAILED' || t.state === 'STOPPED') && canResumeAny(t.resumable)) return t.endReason === 'budget' ? 'budget' : 'resume';
  return null;
}

export const NEEDS_LABEL: Record<NeedsKind, string> = { plan: 'Plan needs approval', pr: 'PR needs approval', resume: 'Can be resumed', budget: 'Token budget reached' };

/** Sessions that need you, the longest-waiting first. */
export function needsYou<T extends SessionRow>(tasks: readonly T[]): { task: T; kind: NeedsKind }[] {
  const out: { task: T; kind: NeedsKind }[] = [];
  for (const task of tasks) {
    const kind = needsYouKind(task);
    if (kind) out.push({ task, kind });
  }
  return out.sort((a, b) => (a.task.updatedAt === b.task.updatedAt ? a.task.seq - b.task.seq : a.task.updatedAt < b.task.updatedAt ? -1 : 1));
}

export type StatusFilter = 'all' | 'needs' | 'running' | 'done' | 'failed';
export const STATUS_FILTERS: { value: StatusFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'needs', label: 'Needs you' },
  { value: 'running', label: 'Running / queued' },
  { value: 'done', label: 'Done' },
  { value: 'failed', label: 'Failed / stopped' },
];

export function matchesStatus(t: SessionRow, f: StatusFilter): boolean {
  switch (f) {
    case 'all':
      return true;
    case 'needs':
      return needsYouKind(t) !== null;
    case 'running':
      return !isTerminal(t.state) && !t.pendingApproval;
    case 'done':
      return t.state === 'PR_CREATED';
    case 'failed':
      return t.state === 'FAILED' || t.state === 'STOPPED';
  }
}

/** Status and project filter (`projectId` '' = every project); order is kept. */
export function filterSessions<T extends SessionRow>(tasks: readonly T[], f: { status: StatusFilter; projectId: string }): T[] {
  return tasks.filter((t) => matchesStatus(t, f.status) && (!f.projectId || t.projectId === f.projectId));
}

/** Projects that have at least one session, by name (for the filter's options). */
export function projectOptions(tasks: readonly SessionRow[]): { id: string; name: string }[] {
  const seen = new Map<string, string>();
  for (const t of tasks) if (!seen.has(t.projectId)) seen.set(t.projectId, t.projectName ?? t.projectId);
  return [...seen].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
}

const STEP_SHORT: Record<SummaryStepKey, string> = { plan: 'Plan', approval: 'Appr', implement: 'Impl', gates: 'Gates', review: 'Rev', pr: 'PR' };
const STEP_FULL: Record<SummaryStepKey, string> = { plan: 'Plan', approval: 'Approval', implement: 'Implement', gates: 'Gates', review: 'Review', pr: 'PR' };

export interface PipelineCell {
  key: SummaryStepKey;
  status: SummaryStepStatus;
  short: string;
  title: string;
}

/** The mini pipeline of a row; empty when the server sent no `steps` (older server). */
export function pipelineMini(t: Pick<SessionRow, 'steps'>): PipelineCell[] {
  return (t.steps ?? []).map((s) => ({ key: s.key, status: s.status, short: STEP_SHORT[s.key], title: `${STEP_FULL[s.key]}: ${s.status}${s.iteration ? ` (round ${s.iteration})` : ''}` }));
}

/** "claude/sonnet · codex/gpt-5"; a model the provider picks itself shows as "default". */
export function modelText(t: Pick<SessionRow, 'effectiveAgents'>): string {
  const a = t.effectiveAgents;
  if (!a) return '';
  const one = (r: { provider: string; model: string | null }) => `${r.provider}/${r.model ?? 'default'}`;
  return `${one(a.implementer)} · ${one(a.reviewer)}`;
}

/**
 * B-082: the round cap to show. The server already raises it to a round granted on resume (D-116); the guard also
 * covers a cap lowered in Settings after the run, so the text is never "3 / 2".
 */
export function roundCap(t: Pick<SessionRow, 'iteration' | 'effectiveMaxIterations'>): number {
  return Math.max(t.effectiveMaxIterations, t.iteration);
}

/** "2/5": rounds used out of the maximum; "–" before the first round. */
export function roundsText(t: Pick<SessionRow, 'iteration' | 'effectiveMaxIterations'>): string {
  return t.iteration > 0 ? `${t.iteration}/${roundCap(t)}` : '–';
}
