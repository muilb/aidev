import type { TimelineModel } from './timeline';
import type { SummaryStepKey, SummaryStepStatus, TaskSummary } from './types';

export const STEP_LABELS: Record<SummaryStepKey, string> = {
  plan: 'Plan',
  approval: 'Approval',
  implement: 'Implement',
  gates: 'Gates',
  review: 'Review',
  pr: 'PR',
};

export interface StepView {
  key: SummaryStepKey;
  label: string;
  status: SummaryStepStatus;
  /** "round 2" for the steps that repeat, only when the task has more than one round. */
  round?: string;
  /** DOM id of the transcript element to scroll to, if the step has produced one. */
  anchor?: string;
}

export const itemDomId = (id: number): string => `tl-${id}`;

/** Id of the newest timeline item that belongs to a step. */
export function stepAnchorId(key: SummaryStepKey, model: TimelineModel): number | undefined {
  let found: number | undefined;
  for (const s of model.sections) {
    for (const i of s.items) {
      const hit =
        (key === 'plan' && i.kind === 'agent' && i.phase === 'plan') ||
        (key === 'approval' && (i.kind === 'approval_wait' || i.kind === 'approval')) ||
        (key === 'implement' && i.kind === 'agent' && i.phase === 'implement') ||
        (key === 'gates' && i.kind === 'gate') ||
        (key === 'review' && (i.kind === 'review' || (i.kind === 'agent' && i.phase === 'review'))) ||
        (key === 'pr' && (i.kind === 'pr' || i.kind === 'finished'));
      if (hit) found = i.id;
    }
  }
  return found;
}

const REPEATING: SummaryStepKey[] = ['implement', 'gates', 'review'];

/** Stepper entries from the server summary and the timeline (for the scroll targets). */
export function buildStepper(summary: TaskSummary | undefined, model: TimelineModel): StepView[] {
  if (!summary) return [];
  return summary.steps.map((s) => {
    const id = stepAnchorId(s.key, model);
    return {
      key: s.key,
      label: STEP_LABELS[s.key],
      status: s.status,
      ...(REPEATING.includes(s.key) && summary.iterations > 1 && s.iteration !== null ? { round: `round ${s.iteration}` } : {}),
      ...(id !== undefined ? { anchor: itemDomId(id) } : {}),
    };
  });
}

const STATUS_MARK: Record<SummaryStepStatus, string> = { pending: '○', running: '●', done: '✓', failed: '✕', skipped: '–', waiting: '◔' };
export const stepMark = (s: SummaryStepStatus): string => STATUS_MARK[s];

/** Input + output tokens of the whole task (0 while the summary is not loaded). */
export function totalTokens(summary: TaskSummary | undefined): number {
  return summary ? summary.tokens.total.inputTokens + summary.tokens.total.outputTokens : 0;
}

/**
 * B-109: what the task has used of its token budget: the server's weighted figure (`tokens.budget`); a server from before
 * B-109 sends none, and its budget was the plain total.
 */
export function budgetUsed(summary: TaskSummary | undefined): number {
  return summary ? (summary.tokens.budget ?? totalTokens(summary)) : 0;
}
