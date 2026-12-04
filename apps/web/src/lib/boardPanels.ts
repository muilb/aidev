import { JEV_THRESHOLD } from './swimlane';

/* B-087..B-089: pure helpers of the Live board right column (Decision inbox, Orchestrator, Jev, Handoff outbox).
   Shapes follow GET /api/board `stats` and `handoffs` (apps/server/src/board.ts). */

export interface BoardStats {
  windowHours: number;
  /** Gate runs by run status; `gateEnvError` = runs that could not run (D-163; absent from an older server). Empty runs are not counted. */
  orchestrator: { gatePass: number; gateFail: number; gateEnvError?: number; approvalsWaiting: number; prsCreated: number };
  jev: { calls: number; fallbacks: number; errors: number; p50Confidence: number | null; threshold: number };
}

export interface BoardHandoff {
  id: number;
  status: 'open' | 'approved' | 'applied' | 'rejected';
  from: string;
  fromSeq: number | null;
  to: string;
  toSeq: number | null;
  findingCount: number;
  summary: string;
  createdAt: string;
  updatedAt: string;
}

/** Extra fields of the board payload (absent from an older server). */
export interface BoardPanelsData {
  stats?: BoardStats;
  handoffs?: BoardHandoff[];
}

/** Open proposals over all epics (shown on the coordinator cards; the inbox only counts them). */
export const proposalCount = (coordinators: readonly { openProposals: readonly unknown[] }[] | undefined): number =>
  (coordinators ?? []).reduce((n, c) => n + c.openProposals.length, 0);

/** "pending n" of the inbox header: open cross events plus open coordinator proposals. */
export const pendingCount = (events: readonly unknown[], coordinators: readonly { openProposals: readonly unknown[] }[] | undefined): number => events.length + proposalCount(coordinators);

export const proposalsLine = (n: number): string => `${n} coordinator proposal${n === 1 ? '' : 's'} — decide in Needs you`;

/** B-104: the cross events moved to the "Needs you" queue; the inbox keeps one line. */
export const eventsLine = (n: number): string => `${n} harness event${n === 1 ? '' : 's'} — decide in Needs you`;

/** Live counters of the gate locks, for the "auto-rules" line. */
export function lockSummary(locks: readonly { held: boolean; waiting: number }[]): { held: number; waiting: number } {
  return { held: locks.filter((l) => l.held).length, waiting: locks.reduce((n, l) => n + l.waiting, 0) };
}

export function autoRulesText(locks: readonly { held: boolean; waiting: number }[]): string {
  const { held, waiting } = lockSummary(locks);
  return `rebase before PR · gate lock (${held} held, ${waiting} waiting) — the harness does these without asking`;
}

/** "3 pass · 1 fail", plus "· 2 env_error" when some runs could not run (env_error is neither a pass nor a fail, D-163). */
export const gateText = (o: BoardStats['orchestrator']): string => `${o.gatePass} pass · ${o.gateFail} fail${o.gateEnvError ? ` · ${o.gateEnvError} env_error` : ''}`;

/** Median confidence as `0.82`, with the verdict against the threshold; "n/a" when no decision carried a confidence. */
export function confidenceText(j: Pick<BoardStats['jev'], 'p50Confidence' | 'threshold'>): string {
  if (j.p50Confidence === null) return 'n/a';
  return `${j.p50Confidence.toFixed(2)} ${j.p50Confidence < j.threshold ? '<' : '>='} ${j.threshold}`;
}

export const hasJevCalls = (j: Pick<BoardStats['jev'], 'calls' | 'errors'>): boolean => j.calls > 0 || j.errors > 0;

/** Threshold used when the server sent none (kept in step with the swimlane). */
export const DEFAULT_THRESHOLD = JEV_THRESHOLD;

export const windowText = (hours: number): string => `last ${hours}h`;

const seqText = (seq: number | null, id: string) => (seq !== null ? `#${seq}` : id.slice(0, 8));

/** `#from → #to` of an outbox entry. */
export const handoffRoute = (h: Pick<BoardHandoff, 'from' | 'fromSeq' | 'to' | 'toSeq'>): string => `${seqText(h.fromSeq, h.from)} → ${seqText(h.toSeq, h.to)}`;

export const findingsText = (n: number): string => `${n} finding${n === 1 ? '' : 's'}`;

export const HANDOFF_STATUS_LABEL: Record<BoardHandoff['status'], string> = {
  open: 'awaiting approval',
  approved: 'approved',
  applied: 'applied',
  rejected: 'rejected',
};

export const handoffTone = (s: BoardHandoff['status']): 'wait' | 'ok' | 'bad' | 'muted' => (s === 'open' ? 'wait' : s === 'rejected' ? 'bad' : s === 'applied' ? 'ok' : 'muted');
