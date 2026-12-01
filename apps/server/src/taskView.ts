import type { Orchestrator, Project, Task } from '@aidev/core';

export interface TaskView extends Task {
  projectName: string | null;
  projectPath: string | null;
  /** The approval this task is waiting for right now, if any. */
  pendingApproval: 'plan' | 'pr' | null;
  queued: boolean;
}

export function toTaskView(task: Task, project: Project | undefined, orch: Orchestrator): TaskView {
  const p = orch.pendingApproval();
  return {
    ...task,
    projectName: project?.name ?? null,
    projectPath: project?.path ?? null,
    pendingApproval: p && p.taskId === task.id ? p.kind : null,
    queued: orch.queuedTaskIds().includes(task.id),
  };
}
