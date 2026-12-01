import { loadGatesConfig, type Orchestrator, type Project, type Task } from '@aidev/core';

export interface TaskView extends Task {
  projectName: string | null;
  projectPath: string | null;
  /** The approval this task is waiting for right now, if any. */
  pendingApproval: 'plan' | 'pr' | null;
  queued: boolean;
  /** task override > gates.yaml `loop.max_iterations` > the app default (D-23). */
  effectiveMaxIterations: number;
}

export async function toTaskView(task: Task, project: Project | undefined, orch: Orchestrator, defaultMax: number): Promise<TaskView> {
  const p = orch.pendingApproval();
  let effective = task.maxIterations ?? undefined;
  if (effective === undefined) {
    try {
      effective = (await loadGatesConfig(task.worktreePath ?? project?.path ?? '')).maxIterations;
    } catch {
      // no readable gates.yaml: the default applies
    }
  }
  return {
    ...task,
    projectName: project?.name ?? null,
    projectPath: project?.path ?? null,
    pendingApproval: p && p.taskId === task.id ? p.kind : null,
    queued: orch.queuedTaskIds().includes(task.id),
    effectiveMaxIterations: effective ?? defaultMax,
  };
}
