import type { Task } from './types';

/** Form values for "New session with same settings" (`/new?from=<taskId>`). */
export interface TaskFormValues {
  projectId: string;
  /** `auto` = let aidev choose, otherwise a skill name. */
  skill: string;
  description: string;
  approvePlan: boolean;
  approvePR: boolean;
  /** Empty = use the default. */
  maxIterations: string;
}

/** Copies what the user chose for a task (not what was resolved or defaulted). */
export function taskToFormValues(t: Pick<Task, 'projectId' | 'skill' | 'description' | 'approvePlan' | 'approvePR' | 'maxIterations'>): TaskFormValues {
  return {
    projectId: t.projectId,
    skill: t.skill ?? 'auto',
    description: t.description,
    approvePlan: t.approvePlan,
    approvePR: t.approvePR,
    maxIterations: t.maxIterations === null ? '' : String(t.maxIterations),
  };
}

/** The `from` query value, or undefined when absent or blank. */
export function fromParam(params: URLSearchParams): string | undefined {
  const v = params.get('from')?.trim();
  return v ? v : undefined;
}
