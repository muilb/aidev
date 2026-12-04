/**
 * Keyboard shortcuts (B-073). Pure functions so the rules can be tested without a DOM; App.tsx holds the one listener.
 *
 * - `n`: new session
 * - `j` / `k`: next / previous session in the recent list (wraps around)
 * - `a`: approve the plan or the PR when the open session is waiting for approval
 * - `o`: open the selected session (Live board only, B-105)
 *
 * On the Live board `j` / `k` / `a` act on the selected card instead (pages/Board.tsx); App.tsx leaves them alone there.
 *
 * Keys are ignored while the user types (input, textarea, select, contentEditable) and when Ctrl, Meta or Alt is held.
 */

export type ShortcutAction = 'new-session' | 'next-session' | 'prev-session' | 'approve' | 'open';

/** The parts of a KeyboardEvent the rules look at. */
export interface KeyEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  target?: { tagName?: string; isContentEditable?: boolean } | null;
}

const TYPING_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

/** True when the key event comes from a field the user types into. */
export function isTypingTarget(target: KeyEventLike['target']): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  return TYPING_TAGS.has((target.tagName ?? '').toUpperCase());
}

const KEY_ACTIONS: Record<string, ShortcutAction> = {
  n: 'new-session',
  j: 'next-session',
  k: 'prev-session',
  a: 'approve',
  o: 'open',
};

/** B-105: on the Live board every action but `new-session` belongs to the board (the selected card), not to the app shell. */
export const isBoardAction = (a: ShortcutAction): boolean => a !== 'new-session';

/** The action a key press triggers, or null when it should be left alone. */
export function shortcutFor(ev: KeyEventLike): ShortcutAction | null {
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return null;
  if (isTypingTarget(ev.target)) return null;
  const key = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key;
  return Object.prototype.hasOwnProperty.call(KEY_ACTIONS, key) ? KEY_ACTIONS[key]! : null;
}

/**
 * The session id `dir` steps away from `current` in `ids` (+1 next, -1 previous), wrapping at both ends.
 * When `current` is not in the list, the first (next) or last (previous) id is returned. Null for an empty list.
 */
export function nextSessionId(ids: readonly string[], current: string | undefined, dir: 1 | -1): string | null {
  if (ids.length === 0) return null;
  const idx = current === undefined ? -1 : ids.indexOf(current);
  if (idx === -1) return dir > 0 ? ids[0]! : ids[ids.length - 1]!;
  const n = ids.length;
  return ids[(idx + dir + n) % n]!;
}

/** The one-line hint shown in the sidebar. */
export const SHORTCUT_HINT = 'Keys: N new · j/k next/prev · a approve · o open (board)';
