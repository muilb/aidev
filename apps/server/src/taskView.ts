import { loadGatesConfig, parseGatesConfig, type Orchestrator, type Project, type Task } from '@aidev/core';

import { committedGatesConfig } from './projects.js';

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
      // Started tasks: the config the task actually uses (worktree = committed files). Queued: HEAD of the repo, not the working copy.
      effective = task.worktreePath
        ? (await loadGatesConfig(task.worktreePath)).maxIterations
        : project
          ? (await committedGatesConfig(project.path))?.maxIterations
          : undefined;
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
