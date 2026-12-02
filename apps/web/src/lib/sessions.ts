import { stateTone, truncate, type Tone } from './format';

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
  return `${s.running}/${s.max}${s.queued > 0 ? ` (+${s.queued} queued)` : ''}`;
}

/** True when every slot is taken. */
export const slotsFull = (s: Slots | undefined): boolean => !!s && s.max > 0 && s.running >= s.max;

/** Applies a `slots_changed` SSE payload (D-124); anything else keeps the previous value. */
export function applySlotsEvent(prev: Slots | undefined, ev: unknown): Slots | undefined {
  const e = ev as { type?: unknown; running?: unknown; max?: unknown; queued?: unknown } | null;
  if (!e || e.type !== 'slots_changed') return prev;
  const { running, max, queued } = e;
  if (![running, max, queued].every((n) => typeof n === 'number' && Number.isFinite(n))) return prev;
  return { running: running as number, max: max as number, queued: queued as number };
}
