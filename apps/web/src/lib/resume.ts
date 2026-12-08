import { parseBudgetCap } from './budget';
import { checkRole, choicePayload, isModelBlock, type AgentChoice, type AgentChoicePayload, type RoleCheck } from './models';
import type { ModelBlock, ModelView } from './types';

/* B-022: resume a FAILED/STOPPED task from review or implement (D-114, D-115, D-116). Pure helpers; the panel only renders. */

export type ResumeFrom = 'REVIEWING' | 'IMPLEMENTING';
/** `TaskView.resumable`: blocker code per target, null = allowed. */
export interface Resumable {
  reviewing: string | null;
  implementing: string | null;
  /** B-116: the flow step a resume from implement starts at (flows other than `standard`, when it is allowed). */
  implementingStep?: string;
}

/** Same bound as the server (`MAX_RESUME_NOTE_CHARS`). */
export const MAX_NOTE_CHARS = 4000;

export const FROM_LABEL: Record<ResumeFrom, string> = { REVIEWING: 'review', IMPLEMENTING: 'implement' };
export const FROM_BUTTON: Record<ResumeFrom, string> = { REVIEWING: 'Resume from review', IMPLEMENTING: 'Resume from implement' };

/** Every blocker / error code the resume API can return, in plain words. */
export const BLOCKER_TEXT: Record<string, string> = {
  not_resumable_state: 'The task is not in a failed or stopped state (it may be running, queued or already finished).',
  no_worktree: 'The task worktree no longer exists, so there is nothing to continue from.',
  no_baseline: 'The task has no saved baseline for the integrity check.',
  integrity_failed: 'The integrity check failed in the last round (protected files were changed), so there is nothing ready to review. Resume from implement instead: the agent gets the findings of that check.',
  integrity_unverified: 'The integrity check never ran for the last round, so the code cannot be trusted for review.',
  gates_not_passed: 'The latest quick and full checks did not all pass, so there is nothing ready to review yet.',
  verifying_findings: 'The task ended while it was verifying review findings. Resume from implement instead.',
  head_changed: 'The worktree is not at the last checked commit any more. Resume from implement instead.',
  empty_diff: 'The task branch has no changes against its base. Resume from implement instead.',
  base_sync_incomplete: 'A rebase onto a new base was interrupted. Resume from implement to finish it; if that is refused too, the branch no longer matches the state before or after the rebase.',
  no_plan: 'The task failed before any plan was written, so there is nothing to implement. Start a new session instead.',
  unsupported: 'This kind of resume is not supported.',
  not_found: 'The task no longer exists.',
  invalid_reviewer: 'The reviewer override is not valid. Check the provider and effort.',
  invalid_note: `The note is too long (at most ${MAX_NOTE_CHARS} characters).`,
  invalid_max_iterations: 'Max iterations must be a whole number above the rounds already used.',
  invalid_budget_cap: 'The token budget must be a whole number above the tokens already used.',
  budget_exhausted: 'The token budget is used up. Enter a higher budget to resume.',
};

/** B-116: a blocker that reads differently for one target. */
const BLOCKER_TEXT_FROM: Record<string, string> = {
  'integrity_failed:IMPLEMENTING':
    'The integrity check failed in the last round (protected files were changed) and this flow does not run it again after its last writing step, so the task cannot continue.',
};

export function blockerText(code: string, from?: ResumeFrom): string {
  return (from && BLOCKER_TEXT_FROM[`${code}:${from}`]) ?? BLOCKER_TEXT[code] ?? `The task cannot be resumed (${code}).`;
}

/** B-116: where a resume from implement starts in a flow with several writing steps. */
export function resumeStepHint(step: string): string {
  return `Continues at step "${step}" of the flow, with the findings of the last round. Steps before it are not run again.`;
}

export interface ResumeAction {
  from: ResumeFrom;
  label: string;
  /** Blocker code when locked. */
  blocker: string | null;
  /** Why it is locked, in plain words. */
  reason?: string;
  /** B-116: where an open resume from implement starts (`resumeStepHint`). */
  hint?: string;
}

/** The two buttons of the error card; a locked one carries the reason. Empty when `resumable` is unknown. */
export function resumeActions(resumable: Resumable | null | undefined): ResumeAction[] {
  if (!resumable) return [];
  return (['REVIEWING', 'IMPLEMENTING'] as const).map((from) => {
    const blocker = from === 'REVIEWING' ? resumable.reviewing : resumable.implementing;
    const step = from === 'IMPLEMENTING' && !blocker ? resumable.implementingStep : undefined;
    return { from, label: FROM_BUTTON[from], blocker, ...(blocker ? { reason: blockerText(blocker, from) } : {}), ...(step ? { hint: resumeStepHint(step) } : {}) };
  });
}

/** True when at least one resume target is open. */
export const canResumeAny = (resumable: Resumable | null | undefined): boolean => resumeActions(resumable).some((a) => !a.blocker);

export function noteStatus(note: string): { count: number; over: boolean; text: string } {
  const count = note.length;
  return { count, over: count > MAX_NOTE_CHARS, text: `${count} / ${MAX_NOTE_CHARS}` };
}

/** Parses the optional max-iterations box: '' = unset (server grants one more round if the cap is used up). */
export function parseMaxIterations(raw: string, iteration: number): { value?: number; error?: string } {
  const s = raw.trim();
  if (!s) return {};
  if (!/^\d+$/.test(s)) return { error: 'Max iterations must be a whole number' };
  const n = Number(s);
  if (n <= iteration) return { error: `Max iterations must be above the ${iteration} round${iteration === 1 ? '' : 's'} already used` };
  if (n > 1000) return { error: 'Max iterations is at most 1000' };
  return { value: n };
}

export interface ResumeForm {
  from: ResumeFrom;
  note: string;
  maxIterations: string;
  /** B-072: new token cap, '' = unset (the server refuses when the current cap is used up). */
  budgetCap?: string;
  /** Tokens the session has used so far (the new cap must exceed it). */
  tokensUsed?: number;
  /** Reviewer override is only sent when the user opened it. */
  reviewerOpen: boolean;
  reviewer: AgentChoice;
  iteration: number;
}

export interface ResumeBody {
  from: ResumeFrom;
  note?: string;
  maxIterations?: number;
  budgetCap?: number;
  reviewer?: AgentChoicePayload;
}

/** Request body, or the first validation error. */
export function buildResumeBody(f: ResumeForm): { body?: ResumeBody; error?: string } {
  const note = f.note.trim();
  if (note.length > MAX_NOTE_CHARS) return { error: blockerText('invalid_note') };
  const max = parseMaxIterations(f.maxIterations, f.iteration);
  if (max.error) return { error: max.error };
  const cap = parseBudgetCap(f.budgetCap ?? '', f.tokensUsed ?? 0);
  if (cap.error) return { error: cap.error };
  const reviewer = f.reviewerOpen ? choicePayload(f.reviewer) : undefined;
  return {
    body: {
      from: f.from,
      ...(note ? { note } : {}),
      ...(max.value !== undefined ? { maxIterations: max.value } : {}),
      ...(cap.value !== undefined ? { budgetCap: cap.value } : {}),
      ...(reviewer ? { reviewer } : {}),
    },
  };
}

export interface EffectiveReviewer {
  provider: string;
  model: string | null;
}

/** Reviewer override check: the model that would run (override, else the task's own when the provider is unchanged) against /api/models. */
export function checkResumeReviewer(choice: AgentChoice, current: EffectiveReviewer, rows: readonly ModelView[] | undefined): RoleCheck {
  const provider = choice.provider || current.provider;
  const model = choice.model.trim() || (provider === current.provider ? (current.model ?? '') : '');
  return checkRole('reviewer', { provider, model, effort: '' }, { settings: undefined }, rows);
}

export interface ResumeErrorView {
  text: string;
  code?: string;
  /** 409 head_changed / empty_diff / verifying_findings: offer the implement route. */
  suggestImplement: boolean;
  modelBlock?: ModelBlock;
}

/** Friendly text for a failed POST /resume (400 / 404 / 409 / 422). */
export function resumeErrorView(status: number, body: unknown, from: ResumeFrom): ResumeErrorView {
  if (status === 422 && isModelBlock(body)) {
    const hint = body.suggestions.length ? ` Try ${body.suggestions.slice(0, 3).join(', ')}.` : '';
    return { text: `${body.model} is not available for ${body.provider}.${hint}`, suggestImplement: false, modelBlock: body };
  }
  const b = (body ?? {}) as { error?: string; code?: string };
  const code = typeof b.code === 'string' ? b.code : undefined;
  const text = code && code in BLOCKER_TEXT ? blockerText(code) : (b.error ?? `Resume failed (HTTP ${status})`);
  const suggestImplement = status === 409 && from === 'REVIEWING' && (code === 'head_changed' || code === 'empty_diff' || code === 'verifying_findings');
  return { text, ...(code ? { code } : {}), suggestImplement };
}

/** Warning shown before the buttons are enabled (D-114: resume restores the worktree to the last commit). */
export const DISCARD_WARNING = 'Resuming discards uncommitted changes in the task worktree (reset to the last commit; untracked files are removed). Committed work is kept.';
