import { lockText, type BoardLock } from './board';
import { confidenceText, gateText, handoffRoute, type BoardHandoff, type BoardStats } from './boardPanels';
import { plural } from './format';
import type { Slots } from './sessions';

/* B-105 (D-171): Live board, phase 3. Pure helpers of the Harness column (what the harness does on its own, in a few lines:
   slots, gate locks, Jev, gate runs, handoffs). The flow diagram that used to carry this lives on the Harness page now.
   Component: board/HarnessColumn.tsx. */

export type HarnessTone = 'ok' | 'warn' | 'idle';

export interface HarnessLine {
  text: string;
  tone: HarnessTone;
  /** A longer explanation under the line, when the line is a warning. */
  hint?: string;
}

/** "2 / 3 busy" with what else waits: "1 queued", "1 coordinator between turns (holds no slot)". */
export function slotsLine(s: Slots): { text: string; notes: string[]; full: boolean } {
  const notes = [...(s.queued > 0 ? [`${s.queued} queued`] : []), ...((s.waiting ?? 0) > 0 ? [`${plural(s.waiting ?? 0, 'coordinator')} between turns (no slot held)`] : [])];
  return { text: `${s.running} / ${s.max} busy`, notes, full: s.running >= s.max };
}

/** One pip per slot (true = busy), capped so a large `maxParallel` does not flood the column. */
export function slotPips(s: Pick<Slots, 'running' | 'max'>, cap = 12): boolean[] {
  const n = Math.max(0, Math.min(s.max, cap));
  return Array.from({ length: n }, (_, i) => i < s.running);
}

/** Gate locks worth a line: "db: held, 1 waiting". A lock that is free with nobody waiting is not listed. */
export function lockLines(locks: readonly BoardLock[], multiProject: boolean): string[] {
  return locks.filter((l) => l.held || l.waiting > 0).map((l) => `${multiProject ? `${l.projectId}/` : ''}${l.name}: ${lockText(l)}`);
}

/**
 * Jev (the Decider) in one line. A warning when it never answers (every call fell back to the rule) or when calls failed:
 * those are the cases a person has to act on. Otherwise the counts.
 */
export function jevLine(j: BoardStats['jev'] | undefined, hours = 24): HarnessLine {
  if (!j || (j.calls === 0 && j.errors === 0)) return { text: `no decider calls in ${hours}h`, tone: 'idle' };
  if (j.calls > 0 && j.fallbacks >= j.calls)
    return { text: `Jev never answers · ${j.fallbacks} / ${j.calls} fallback`, tone: 'warn', hint: `Every decider call in ${hours}h fell back to the local rule${j.errors > 0 ? ` (${plural(j.errors, 'error')})` : ''}. Check the Jev key and URL in Settings.` };
  if (j.errors > 0) return { text: `${plural(j.errors, 'decider error')} · ${j.fallbacks} / ${j.calls} fallback`, tone: 'warn', hint: 'Some decider calls failed and used the local rule instead.' };
  return { text: `${plural(j.calls, 'call')} · ${j.fallbacks} fallback · p50 ${confidenceText(j)}`, tone: 'ok' };
}

/** Gate runs of the window: a warning tone when some failed to run at all (env_error). */
export function gatesLine(o: BoardStats['orchestrator'] | undefined): HarnessLine {
  if (!o) return { text: 'no stats', tone: 'idle' };
  const env = o.gateEnvError ?? 0;
  if (o.gatePass + o.gateFail + env === 0) return { text: 'no gate run', tone: 'idle' };
  return { text: gateText(o), tone: env > 0 ? 'warn' : 'ok', ...(env > 0 ? { hint: 'env_error: a gate could not run (missing tool, timeout). It is neither a pass nor a fail.' } : {}) };
}

/** Handoffs: the open ones by route ("#2 → #5 · 1 finding"), else how many were decided lately, else "none". */
export function handoffLines(handoffs: readonly BoardHandoff[]): string[] {
  const open = handoffs.filter((h) => h.status === 'open');
  if (open.length > 0) return open.map((h) => `${handoffRoute(h)} · ${plural(h.findingCount, 'finding')} · awaiting approval`);
  return [handoffs.length > 0 ? `none open · ${handoffs.length} decided lately` : 'none'];
}

/* ---- keyboard shortcuts of the board ---- */

/** The one-line hint under the board header. */
export const BOARD_KEYS_HINT = 'Keys: j / k next / previous session · a approve its plan or PR · o open it';
