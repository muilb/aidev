/** Upper bound of maxParallel / maxPerProject; same as the server's MAX_SLOTS (apps/server/src/settings.ts). */
export const MAX_SLOTS = 16;

/** Parses a slot-count input (1–MAX_SLOTS); throws a message naming the field otherwise. */
export function parseSlots(label: string, raw: string): number {
  const n = Number(raw.trim());
  if (raw.trim() === '' || !Number.isInteger(n) || n < 1 || n > MAX_SLOTS) throw new Error(`${label} must be a whole number from 1 to ${MAX_SLOTS}`);
  return n;
}

/** Note shown when the per-project limit can never be reached because the app-wide limit is lower. */
export function perProjectNote(maxParallel: number, maxPerProject: number): string | null {
  return maxPerProject > maxParallel ? `Only ${maxParallel} can run at once overall, so a project never gets more than ${maxParallel}.` : null;
}
