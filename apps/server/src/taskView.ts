import { effectiveBudgetCap, epicSessionFlow, loadFlow, resumedRunMaxIterations, loadGatesConfig, parseFlow, parseGatesConfig, type Orchestrator, type Project, type RerunBlocker, type ResumeBlocker, type Skill, type Task, type TaskDepRef, type TaskState, type WaitingOn } from '@aidev/core';

import { committedGatesConfig } from './projects.js';
import { flowStepKeys, guessLastActive, stepsFor, type StepKey, type SummaryStep } from './summary.js';
import type { SettingsStore } from './settings.js';

export type AgentSource = 'task' | 'skill' | 'settings' | 'env' | 'default';
export interface EffectiveAgent {
  provider: string;
  model: string | null;
  effort: string | null;
  /** Where each field comes from; an unset model/effort is 'default' (the provider's own). */
  source: { provider: AgentSource; model: AgentSource; effort: AgentSource };
}
export interface EffectiveAgents {
  implementer: EffectiveAgent;
  reviewer: EffectiveAgent;
}

function resumableOf(orch: Orchestrator, taskId: string): TaskView['resumable'] {
  const implementing = orch.resumeCheck(taskId, 'IMPLEMENTING');
  const step = implementing === null ? orch.resumeStep(taskId) : undefined;
  return { reviewing: orch.resumeCheck(taskId, 'REVIEWING'), implementing, ...(step ? { implementingStep: step } : {}) };
}

/**
 * B-007/B-031: the agent each role runs with: task > skill `agents.<role>` > Settings default (only when its provider
 * matches) > env > built-in. `skill` is the skill the task uses (explicit or resolved), if any. A skill's model/effort
 * apply only to its own provider (or, when it names none, when the task picked no provider), like at run time.
 */
export function effectiveAgents(task: Task, settings: SettingsStore, env: NodeJS.ProcessEnv, skill?: Skill): EffectiveAgents {
  const s = settings.get();
  const saved = settings.saved();
  const role = (
    taskSel: { provider: string | null; model: string | null; effort: string | null },
    def: { provider: string; model?: string; effort?: string },
    isSaved: boolean,
    fixedProvider: string | null,
    sk: { provider?: string; model?: string; effort?: string } = {},
  ): EffectiveAgent => {
    let provider: string;
    let ps: AgentSource;
    if (fixedProvider) [provider, ps] = [fixedProvider, taskSel.provider ? 'task' : sk.provider ? 'skill' : 'default'];
    else if (taskSel.provider) [provider, ps] = [taskSel.provider, 'task'];
    else if (sk.provider) [provider, ps] = [sk.provider, 'skill'];
    else [provider, ps] = [def.provider, isSaved ? 'settings' : env.AIDEV_REVIEWER?.trim() ? 'env' : 'default'];
    const settingsApplies = def.provider === provider && isSaved;
    const skillApplies = (sk.provider ?? (taskSel.provider ? undefined : provider)) === provider;
    const pick = (t: string | null, k: string | undefined, d: string | undefined): [string | null, AgentSource] =>
      t ? [t, 'task'] : skillApplies && k ? [k, 'skill'] : settingsApplies && d ? [d, 'settings'] : [null, 'default'];
    const [model, ms] = pick(taskSel.model, sk.model, def.model);
    const [effort, es] = pick(taskSel.effort, sk.effort, def.effort);
    return { provider, model, effort, source: { provider: ps, model: ms, effort: es } };
  };
  // B-108: a coordinator runs as the implementer role with its own Settings default (`defaultCoordinator`), whose unset
  // fields follow the implementer default.
  const co = task.kind === 'coordinator' ? s.defaultCoordinator : undefined;
  const coModel = co?.model ?? s.defaultImplementer.model;
  const coEffort = co?.effort ?? s.defaultImplementer.effort;
  const implDefault = co ? { provider: 'claude', ...(coModel ? { model: coModel } : {}), ...(coEffort ? { effort: coEffort } : {}) } : s.defaultImplementer;
  return {
    implementer: role({ provider: task.implementerProvider, model: task.implementerModel, effort: task.implementerEffort }, implDefault, saved.defaultImplementer || !!(co?.model || co?.effort), 'claude', skill?.agents?.implementer),
    reviewer: role({ provider: task.reviewerProvider, model: task.reviewerModel, effort: task.reviewerEffort }, s.defaultReviewer, saved.defaultReviewer, null, skill?.agents?.reviewer),
  };
}

export interface TaskView extends Task {
  projectName: string | null;
  projectPath: string | null;
  /** The approval this task is waiting for right now, if any. */
  pendingApproval: 'plan' | 'pr' | null;
  queued: boolean;
  /**
   * task override > skill `maxIterations` (B-031) > gates.yaml `loop.max_iterations` > the app default (D-23), raised to
   * the round a resume into IMPLEMENTING granted (D-116, B-082: `resumedRunMaxIterations`), so it is the cap of the
   * latest run and matches "max_iterations=N reached".
   */
  effectiveMaxIterations: number;
  /** B-072: token cap in force (task > skill > Settings); null = no limit. */
  effectiveBudgetCap: number | null;
  /** B-007: provider/model/effort each role runs with, with the source of every field. */
  effectiveAgents: EffectiveAgents;
  /** B-054: the flow the task runs: `override` (`flowDef` holds it), else the stored name, else `standard`. A queued task left to the Decider shows `standard` until it starts. B-110 (D-181): for a coordinator, the flow of its sessions (null = chosen per session). */
  flow: string | null;
  /**
   * B-021: why the task cannot be resumed into each state (a ResumeBlocker code), null = allowed.
   * From Orchestrator.resumeCheck: synchronous, so it does not check `head_changed`/`empty_diff`
   * (only resume() does) and `from: IMPLEMENTING` may still be refused as `unsupported` by resume().
   * Resuming discards uncommitted changes in the worktree (D-114).
   */
  /** B-023: `#seq` of the task this one was forked from (`forkedFrom` is its id, `forkPoint` the commit sha); null = not a fork. */
  forkedFromSeq: number | null;
  /** `implementingStep` (B-116): the flow step a resume into IMPLEMENTING starts at (flows other than `standard`, when it is allowed). */
  resumable: { reviewing: ResumeBlocker | null; implementing: ResumeBlocker | null; implementingStep?: string };
  /** B-030: the stepper of the summary (same shape, `stepsFor`), computed from state/plan/iteration only (no audit read). For FAILED/STOPPED the failed step is a guess (`guessLastActive`). */
  steps: SummaryStep[];
  /** B-058: what the task depends on (`after` / `stack`). */
  dependsOn: TaskDepRef[];
  /** B-058: dependencies not PR_CREATED yet (`{taskId, seq, state, kind}`): why a queued task has not started or a running one is paused. */
  waitingOn: WaitingOn[];
  /** B-058: running but held at a step boundary until `waitingOn` is empty. */
  paused: boolean;
  /** B-115: `#seq` of the ended session this one was started for with "Run again from the start" (`rerunOf` is its id); null otherwise. */
  rerunOfSeq: number | null;
  /** B-115: the session the user started to run this one again; null = none. */
  replacedBy: { id: string; seq: number } | null;
  /** B-115: why this session cannot be run again from the start (a RerunBlocker code); null = it can. */
  rerunBlocker: RerunBlocker | null;
  /** B-063: the tasks a coordinator created (its `split` approvals); empty for other tasks. */
  /** B-107: `approvePlan` / `approvePR` of each one, so the epic's approvals can still be changed after the coordinator ended. */
  children: { id: string; seq: number; state: TaskState; approvePlan: boolean; approvePR: boolean; /** B-115: `#seq` of the session that replaced it */ replacedBy?: number }[];
}

/**
 * B-055: stepper entries of the task's flow. `flowDef` is parsed; a named flow other than `standard` is loaded like at run time
 * (built-in, global, then the committed copy in the worktree; a queued task reads the repo's working directory). `standard`
 * and anything unreadable give undefined = the six fixed steps, so the list never fails and `standard` costs nothing extra.
 */
export async function taskStepKeys(task: Task, project: Project | undefined, env: NodeJS.ProcessEnv, allowFlowsWithoutReview: boolean): Promise<StepKey[] | undefined> {
  try {
    if (task.flowDef) {
      const r = parseFlow(JSON.parse(task.flowDef), 'flowOverride', { allowFlowsWithoutReview });
      return r.flow ? flowStepKeys(r.flow) : undefined;
    }
    if (!task.flow || task.flow === 'standard') return undefined;
    return flowStepKeys(await loadFlow(task.flow, { env, repoPath: task.worktreePath ?? project?.path, allowFlowsWithoutReview }));
  } catch {
    return undefined;
  }
}

export async function toTaskView(task: Task, project: Project | undefined, orch: Orchestrator, defaultMax: number, agentCtx: { settings: SettingsStore; env: NodeJS.ProcessEnv; seqOf?: (id: string) => number | undefined; skillOf?: (task: Task, project: Project | undefined) => Promise<Skill | undefined>; /** B-115 */ replacedBy?: (taskId: string) => { id: string; seq: number } | undefined; lastResumed?: (taskId: string) => { to: string; iteration: number } | undefined }): Promise<TaskView> {
  const skill = await agentCtx.skillOf?.(task, project).catch(() => undefined);
  // B-025: several tasks can wait for an approval at the same time.
  const p = orch.pendingApprovals().find((a) => a.taskId === task.id);
  let effective = task.maxIterations ?? skill?.maxIterations;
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
  let maxIterations = effective ?? defaultMax;
  // B-082: only a task that used its cap can have been granted a round on resume (the audit is read only then).
  if (task.iteration >= maxIterations) maxIterations = resumedRunMaxIterations(maxIterations, agentCtx.lastResumed?.(task.id));
  const stepKeys = await taskStepKeys(task, project, agentCtx.env, agentCtx.settings.get().allowFlowsWithoutReview);
  return {
    ...task,
    projectName: project?.name ?? null,
    projectPath: project?.path ?? null,
    pendingApproval: p ? p.kind : null,
    queued: orch.queuedTaskIds().includes(task.id),
    effectiveMaxIterations: maxIterations,
    effectiveBudgetCap: effectiveBudgetCap(task, skill, agentCtx.settings.get().defaultBudgetCap),
    effectiveAgents: effectiveAgents(task, agentCtx.settings, agentCtx.env, skill),
    // B-110 (D-181): a coordinator runs no flow; what it carries is the flow of its sessions (null = chosen per session).
    flow: task.kind === 'coordinator' ? (epicSessionFlow(task) ?? null) : task.flowDef ? 'override' : (task.flow ?? 'standard'),
    forkedFromSeq: (task.forkedFrom && agentCtx.seqOf?.(task.forkedFrom)) || null,
    resumable: resumableOf(orch, task.id),
    steps: stepsFor(task.state, guessLastActive(task, stepKeys), task.approvePlan, task.iteration, stepKeys),
    dependsOn: orch.dependencies(task.id),
    waitingOn: orch.waitingOn(task.id),
    paused: orch.pausedTaskIds().includes(task.id),
    rerunOfSeq: (task.rerunOf && agentCtx.seqOf?.(task.rerunOf)) || null,
    replacedBy: agentCtx.replacedBy?.(task.id) ?? null,
    rerunBlocker: orch.rerunCheck(task.id),
    children: orch.children(task.id).map((c) => {
      const by = agentCtx.replacedBy?.(c.id);
      return { id: c.id, seq: c.seq, state: c.state, approvePlan: c.approvePlan, approvePR: c.approvePR, ...(by ? { replacedBy: by.seq } : {}) };
    }),
  };
}
