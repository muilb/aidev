import type { Task } from './types';

/**
 * B-115: "Run again from the start" for a failed or stopped session. A new session with the same settings starts on the
 * commit the repository is at now and takes the old one's place; the old session, its branch and its history stay.
 */
export const RERUN_LABEL = 'Run again from the start';

/** Can the button be shown? (`rerunBlocker` is absent from an older server: no button.) */
export function canRerun(t: Pick<Task, 'rerunBlocker'>): boolean {
  return t.rerunBlocker === null;
}

/** What the button does, under it. `inEpic`: the session belongs to an epic (other sessions may wait for it). */
export function rerunHint(t: Pick<Task, 'parentTaskId'>): string {
  const base = 'Starts a new session with the same settings on the current commit of the repository. This session and its branch stay as they are.';
  return t.parentTaskId ? `${base} The new session takes its place in the epic: sessions that wait for this one will wait for the new one.` : base;
}

/** A user-facing message for a refused run-again (the server's text; `not_committed` already says what to do). */
export function rerunErrorMessage(status: number | undefined, body: unknown, fallback: string): string {
  const b = (body ?? {}) as { error?: unknown; code?: unknown };
  const text = typeof b.error === 'string' && b.error ? b.error : fallback;
  if (b.code === 'already_rerun') return `${text}. Reload the page to see it.`;
  if (status === 422) return `${text} Change the model in a new session ("New session with same settings").`;
  return text;
}
