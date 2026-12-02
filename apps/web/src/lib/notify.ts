import { NEEDS_LABEL, needsYouKind, sessionTitle, type NeedsKind, type SessionRow } from './sessions';

/* B-030: browser notification when a session turns into "needs you". Pure helpers; the sidebar renders the toggle. */

export const NOTIFY_KEY = 'aidev.notifyNeedsYou';

/** The part of `Storage` used here; the real one can throw (private window, blocked site data) or be missing. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function loadNotifyEnabled(storage: StorageLike | null | undefined): boolean {
  try {
    return storage?.getItem(NOTIFY_KEY) === '1';
  } catch {
    return false;
  }
}

/** Returns false when it could not be saved (the toggle still works for this page view). */
export function saveNotifyEnabled(storage: StorageLike | null | undefined, on: boolean): boolean {
  try {
    if (!storage) return false;
    storage.setItem(NOTIFY_KEY, on ? '1' : '0');
    return true;
  } catch {
    return false;
  }
}

/** `Notification.permission`, or 'unsupported' when the browser has no Notification API. */
export type NotifyPermission = 'default' | 'granted' | 'denied' | 'unsupported';

export interface ToggleOutcome {
  /** Whether the switch ends up on. */
  enabled: boolean;
  /** The browser permission must be asked for before the switch can stay on. */
  ask: boolean;
  /** Why it did not turn on, when it did not. */
  message?: string;
}

/** Turning the switch on asks for permission (only from "default"); off always works. */
export function toggleOutcome(permission: NotifyPermission, wantOn: boolean): ToggleOutcome {
  if (!wantOn) return { enabled: false, ask: false };
  if (permission === 'unsupported') return { enabled: false, ask: false, message: 'This browser does not support notifications.' };
  if (permission === 'denied') return { enabled: false, ask: false, message: 'Notifications are blocked for this site. Allow them in the browser settings, then switch this on again.' };
  return { enabled: true, ask: permission === 'default' };
}

/** What the switch does after the browser answered the permission prompt. */
export function afterPermission(result: NotifyPermission): ToggleOutcome {
  if (result === 'granted') return { enabled: true, ask: false };
  return result === 'default' ? { enabled: false, ask: false, message: 'Notification permission was not granted.' } : toggleOutcome(result, true);
}

/** Session id -> what it is waiting for. */
export type NeedsSnapshot = ReadonlyMap<string, NeedsKind>;

export function needsSnapshot(tasks: readonly SessionRow[]): Map<string, NeedsKind> {
  const m = new Map<string, NeedsKind>();
  for (const t of tasks) {
    const k = needsYouKind(t);
    if (k) m.set(t.id, k);
  }
  return m;
}

/**
 * Sessions that just turned into "needs you": they are in `tasks` with a kind they did not have in `prev`
 * (new to the list, or coming from another status, or from another kind). `prev` undefined = first load: nothing is
 * announced, whatever was already waiting before the page opened stays silent.
 */
export function detectNeedsTransitions<T extends SessionRow>(prev: NeedsSnapshot | undefined, tasks: readonly T[]): { fresh: { task: T; kind: NeedsKind }[]; next: Map<string, NeedsKind> } {
  const next = needsSnapshot(tasks);
  const fresh: { task: T; kind: NeedsKind }[] = [];
  if (prev) {
    for (const task of tasks) {
      const kind = next.get(task.id);
      if (kind && prev.get(task.id) !== kind) fresh.push({ task, kind });
    }
  }
  return { fresh, next };
}

export function notificationContent(task: Pick<SessionRow, 'id' | 'seq' | 'description' | 'projectName'>, kind: NeedsKind): { title: string; body: string; tag: string } {
  return {
    title: `Session #${task.seq} needs you`,
    body: `${NEEDS_LABEL[kind]}: ${sessionTitle(task, 80)}${task.projectName ? ` (${task.projectName})` : ''}`,
    tag: `aidev-${task.id}-${kind}`,
  };
}
