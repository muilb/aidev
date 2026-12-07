/** Task summary derived purely from the audit events of one task (B-015). */
import { budgetTokens, gateStepStage, type FlowDefinition } from '@aidev/core';

export interface SummaryEvent {
  type: string;
  payload: unknown;
}

export type StepKey = 'plan' | 'approval' | 'implement' | 'gates' | 'review' | 'pr';
export type StepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped' | 'waiting';
type Role = 'implementer' | 'reviewer';
interface Tokens {
  inputTokens: number;
  outputTokens: number;
}

export interface SummaryStep {
  key: StepKey;
  status: StepStatus;
  /** Current iteration for implement/gates/review (null for other steps, or before the first round). */
  iteration: number | null;
}

export interface TurnUsage extends Tokens {
  role: Role;
  phase: string;
  iteration: number;
  /** B-107: size of the conversation at the end of the turn (input tokens of its last model call), when the provider reports it. */
  contextTokens?: number;
  /** B-109: the parts of `inputTokens` read from / written to the prompt cache, when the provider reports them. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface TaskSummary {
  state: string;
  iterations: number;
  steps: SummaryStep[];
  tokens: {
    byTurn: TurnUsage[];
    byRole: Record<Role, Tokens>;
    total: Tokens;
    /** B-109: the parts of `total.inputTokens` read from / written to the prompt cache. */
    cache: { readTokens: number; writeTokens: number };
    /** B-109: what the task has used of its token budget (`tokensUsedBy`): every usage event weighted by kind (D-180). */
    budget: number;
  };
  /** From the latest `diff` event. additions/deletions are null when the stored patch was truncated. */
  diff: { iteration: number; files: number; linesChanged: number; additions: number | null; deletions: number | null; truncated: boolean } | null;
}

export const STEP_KEYS: StepKey[] = ['plan', 'approval', 'implement', 'gates', 'review', 'pr'];

/**
 * B-055: the stepper entries of a flow. Each flow step maps to one of the six display keys (plan gate -> plan, g1/g2 -> gates,
 * verdict/diff-size -> review, PR approval -> pr) and a key appears once, at its first position. `standard` gives exactly
 * the six fixed entries (D-121b).
 */
export function flowStepKeys(flow: Pick<FlowDefinition, 'steps'>): StepKey[] {
  const keys: StepKey[] = [];
  for (const s of flow.steps) {
    let key: StepKey;
    switch (s.kind) {
      case 'plan':
        key = 'plan';
        break;
      case 'approval':
        key = s.point === 'plan' ? 'approval' : 'pr';
        break;
      case 'implement':
      case 'repro':
      case 'fix':
        // repro/fix (bugfix flow, D-144) are writing steps like implement: one "Implement" entry in the stepper
        key = 'implement';
        break;
      case 'gate': {
        const stage = gateStepStage(s);
        key = stage === 'plan' ? 'plan' : stage === 'g1' || stage === 'g2' ? 'gates' : 'review';
        break;
      }
      case 'review':
        key = 'review';
        break;
      case 'pr':
        key = 'pr';
        break;
      default:
        continue;
    }
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}
const TERMINAL = new Set(['PR_CREATED', 'STOPPED', 'FAILED']);

/** Which step a (non-terminal) state belongs to. */
const STATE_STEP: Record<string, StepKey> = {
  PLANNING: 'plan',
  G_PLAN: 'plan',
  AWAITING_PLAN_APPROVAL: 'approval',
  IMPLEMENTING: 'implement',
  G1: 'gates',
  G2: 'gates',
  VERIFYING_FINDINGS: 'review',
  REVIEWING: 'review',
  G3: 'review',
  G4: 'review',
  AWAITING_PR_APPROVAL: 'pr',
};

function countPatch(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const l of patch.split('\n')) {
    if (l.startsWith('+++') || l.startsWith('---')) continue;
    if (l.startsWith('+')) additions++;
    else if (l.startsWith('-')) deletions++;
  }
  return { additions, deletions };
}

/**
 * Stepper from the state alone: everything before the current position is done, everything after is pending.
 * `lastActive` is the last non-terminal state (only used when `state` is terminal: it is the step that failed).
 */
export function stepsFor(state: string, lastActive: string, approvePlan: boolean, iteration: number, stepKeys: StepKey[] = STEP_KEYS): SummaryStep[] {
  const terminal = TERMINAL.has(state);
  let pos: number;
  if (state === 'PR_CREATED') pos = stepKeys.length;
  else {
    const key = STATE_STEP[terminal ? lastActive : state];
    pos = key ? stepKeys.indexOf(key) : -1;
  }
  return stepKeys.map((key, i) => {
    let status: StepStatus;
    if (i < pos) status = 'done';
    else if (i > pos) status = 'pending';
    else if (terminal) status = 'failed'; // the step the task ended in (FAILED or STOPPED)
    else status = key === 'approval' || state === 'AWAITING_PR_APPROVAL' ? 'waiting' : 'running';
    if (key === 'approval' && !approvePlan) status = 'skipped';
    const hasIter = key === 'implement' || key === 'gates' || key === 'review';
    return { key, status, iteration: hasIter && status !== 'pending' && iteration > 0 ? iteration : null };
  });
}

/**
 * B-030: best guess of `lastActive` for a FAILED/STOPPED task without reading its audit log (the list must stay cheap).
 * Exact for every non-terminal state; for terminal ones it is inferred from the plan, the round counter and `endReason`.
 * `stepKeys`: the stepper of the task's flow (`flowStepKeys`); default the six fixed steps of `standard`.
 */
export function guessLastActive(t: { state: string; plan: string | null; iteration: number; endReason: string | null }, stepKeys: StepKey[] = STEP_KEYS): string {
  if (!TERMINAL.has(t.state)) return t.state;
  if (t.endReason === 'pr_error' || t.endReason === 'pr_rejected') return 'AWAITING_PR_APPROVAL';
  // No plan yet means PLANNING only for a flow that has a plan step (B-052: quick/docs go straight to IMPLEMENTING).
  if (t.plan === null && stepKeys.includes('plan')) return 'PLANNING';
  if (t.iteration === 0) return 'IMPLEMENTING';
  if (t.endReason === 'gate_env_error') return 'G1';
  if (t.endReason === 'max_iterations' || t.endReason === 'stuck' || t.endReason === 'review_parse_error' || t.endReason === 'model_unavailable') return 'REVIEWING';
  return 'IMPLEMENTING';
}

/** `stepKeys`: the stepper of the task's flow (`flowStepKeys`); default the six fixed steps of `standard`. */
export function buildSummary(events: SummaryEvent[], stepKeys: StepKey[] = STEP_KEYS): TaskSummary {
  let approvePlan = true;
  let state = 'CREATED';
  let lastActive = 'CREATED';
  let iteration = 0;
  // Usage of every finished run (a resumed task has several task_finished, B-019), plus the turns of
  // the run in progress after the last one.
  let finishedUsage: Record<Role, Tokens> | undefined;
  const zero = (): Record<Role, Tokens> => ({ implementer: { inputTokens: 0, outputTokens: 0 }, reviewer: { inputTokens: 0, outputTokens: 0 } });
  let sinceFinished = zero();
  // B-107: turns that ran while the task was ended (a question to a failed / stopped session, B-102). They belong to no
  // run, so no `task_finished` carries them and the reset below must not drop them.
  let whileEnded = zero();
  let ended = false;
  let finishedIterations: number | undefined;
  let diff: TaskSummary['diff'] = null;
  const byTurn: TurnUsage[] = [];
  // B-109: straight sums over every usage event (same events and weights as the budget check in core).
  const cache = { readTokens: 0, writeTokens: 0 };
  let budget = 0;

  for (const e of events) {
    const p = (e.payload ?? {}) as Record<string, any>;
    switch (e.type) {
      case 'task_created':
      case 'approvals_changed': // B-106: the flag changed after creation
        approvePlan = p.approvePlan !== false;
        break;
      case 'task_state':
        state = p.to;
        if (!TERMINAL.has(p.to)) lastActive = p.to;
        if (typeof p.iteration === 'number') iteration = p.iteration;
        finishedIterations = undefined; // a resumed run is in progress again (B-019)
        ended = false;
        break;
      case 'task_finished':
        ended = true;
        if (p.usage) {
          finishedUsage ??= zero();
          for (const role of ['implementer', 'reviewer'] as const) {
            finishedUsage[role].inputTokens += p.usage[role]?.inputTokens ?? 0;
            finishedUsage[role].outputTokens += p.usage[role]?.outputTokens ?? 0;
          }
          sinceFinished = zero();
        }
        if (typeof p.iterations === 'number') finishedIterations = p.iterations;
        break;
      case 'diff': {
        const d = p.diff ?? {};
        const truncated = p.truncated === true;
        diff = {
          iteration: p.iteration,
          files: Array.isArray(d.files) ? d.files.length : 0,
          linesChanged: d.linesChanged ?? 0,
          ...(truncated ? { additions: null, deletions: null } : countPatch(String(d.patch ?? ''))),
          truncated,
        };
        break;
      }
      case 'agent_event': {
        const ev = p.event;
        if (ev?.type !== 'usage') break;
        if (p.role === 'implementer' || p.role === 'reviewer') {
          const into = ended ? whileEnded : sinceFinished;
          into[p.role as Role].inputTokens += ev.inputTokens ?? 0;
          into[p.role as Role].outputTokens += ev.outputTokens ?? 0;
        }
        budget += budgetTokens(ev);
        const read = typeof ev.cacheReadTokens === 'number' && ev.cacheReadTokens > 0 ? ev.cacheReadTokens : 0;
        const write = typeof ev.cacheWriteTokens === 'number' && ev.cacheWriteTokens > 0 ? ev.cacheWriteTokens : 0;
        cache.readTokens += read;
        cache.writeTokens += write;
        const turn = byTurn.find((t) => t.role === p.role && t.phase === p.phase && t.iteration === p.iteration);
        const context = typeof ev.contextTokens === 'number' && ev.contextTokens > 0 ? { contextTokens: ev.contextTokens } : {};
        if (turn) {
          turn.inputTokens += ev.inputTokens ?? 0;
          turn.outputTokens += ev.outputTokens ?? 0;
          if (read > 0) turn.cacheReadTokens = (turn.cacheReadTokens ?? 0) + read;
          if (write > 0) turn.cacheWriteTokens = (turn.cacheWriteTokens ?? 0) + write;
          Object.assign(turn, context);
        } else {
          byTurn.push({ role: p.role, phase: p.phase, iteration: p.iteration, inputTokens: ev.inputTokens ?? 0, outputTokens: ev.outputTokens ?? 0, ...(read > 0 ? { cacheReadTokens: read } : {}), ...(write > 0 ? { cacheWriteTokens: write } : {}), ...context });
        }
        break;
      }
    }
  }

  const steps = stepsFor(state, lastActive, approvePlan, iteration, stepKeys);

  // ---- tokens
  const sum = (role: Role): Tokens =>
    byTurn.filter((t) => t.role === role).reduce((a, t) => ({ inputTokens: a.inputTokens + t.inputTokens, outputTokens: a.outputTokens + t.outputTokens }), { inputTokens: 0, outputTokens: 0 });
  const plus = (a: Tokens, b: Tokens): Tokens => ({ inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens });
  const byRole = finishedUsage
    ? {
        implementer: plus(plus(finishedUsage.implementer, sinceFinished.implementer), whileEnded.implementer),
        reviewer: plus(plus(finishedUsage.reviewer, sinceFinished.reviewer), whileEnded.reviewer),
      }
    : { implementer: sum('implementer'), reviewer: sum('reviewer') };
  const total = {
    inputTokens: byRole.implementer.inputTokens + byRole.reviewer.inputTokens,
    outputTokens: byRole.implementer.outputTokens + byRole.reviewer.outputTokens,
  };

  return { state, iterations: finishedIterations ?? iteration, steps, tokens: { byTurn, byRole, total, cache, budget: Math.round(budget) }, diff };
}

/**
 * B-064: one-line summary of a child session for its coordinator's prompt, from the same audit-derived summary as `/summary`
 * (stepper of the fixed six steps, tokens, last diff); never a transcript. B-114: named `progress`, not `steps`: these are not
 * the steps of the session's flow (the prompt says so).
 */
export function childStepSummary(audit: { list(filter: { taskId: string; limit?: number }): SummaryEvent[] }, task: { id: string }): string {
  const s = buildSummary(audit.list({ taskId: task.id, limit: 1_000_000 }));
  const steps = s.steps.map((st) => `${st.key}:${st.status}`).join(',');
  const tokens = s.tokens.total.inputTokens + s.tokens.total.outputTokens;
  return `progress=${steps} tokens=${tokens}${s.diff ? ` diff=${s.diff.files}files/${s.diff.linesChanged}lines` : ''}`;
}
