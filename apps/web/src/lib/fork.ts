import type { Task } from './types';

export type ForkAt = 'last_commit' | 'base';

/** Forking needs a worktree to branch from: the task must have started (its base commit is known). */
export function canFork(t: Pick<Task, 'baseRef'>): boolean {
  return !!t.baseRef;
}

/** The choices of the Fork dialog, in display order. */
export const FORK_CHOICES: { at: ForkAt; label: string; hint: string }[] = [
  { at: 'last_commit', label: 'From the last commit', hint: 'Continue from what the task has committed so far; the new session plans the remaining work.' },
  { at: 'base', label: 'From the base', hint: 'Start over from where the task started, without its changes.' },
];

/** POST /api/tasks/:id/fork body; a blank or unchanged description is left out (the server copies it). */
export function forkBody(at: ForkAt, description: string, original: string): { at: ForkAt; description?: string } {
  const d = description.trim();
  return d && d !== original.trim() ? { at, description: d } : { at };
}

/** "forked from #3 at abc1234" text, or undefined for an ordinary task. */
export function forkedFromLabel(t: Pick<Task, 'forkedFrom' | 'forkedFromSeq' | 'forkPoint'>): string | undefined {
  if (!t.forkedFrom) return undefined;
  const sha = t.forkPoint ? ` at ${t.forkPoint.slice(0, 7)}` : '';
  return `forked from #${t.forkedFromSeq ?? '?'}${sha}`;
}

/** A user-facing message for a failed fork (the server's text, plus what to try for `no_commit`). */
export function forkErrorMessage(status: number | undefined, body: unknown, fallback: string): string {
  const b = body as { error?: string; code?: string } | undefined;
  if (b?.code === 'no_commit') return 'This task has not committed anything yet. Fork it from the base instead.';
  return status === 404 ? 'Task not found.' : (b?.error ?? fallback);
}
