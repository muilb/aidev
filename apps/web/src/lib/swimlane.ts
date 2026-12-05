/* B-071: pure model of the swimlane (component: Swimlane.tsx). Flow steps + the audit events of one task -> a grid.
   rows = `you` (approval steps, B-103), agents (implementer, reviewer, or the agent named by the step / the agent_prompt
   payload), then `orchestrator` (gate, pr steps) and `jev` (the Decider); columns = the steps of the flow (D-135: the full list, not the six display keys).
   Events carry no step id, so the walk below follows the flow: every state/gate/review/approval event moves a cursor to the
   next matching step at or after it, and a failed gate/review sends it back to the step named by `on_fail` (the loop, "↺"). */

export type SwimStepKind = 'plan' | 'approval' | 'implement' | 'repro' | 'fix' | 'gate' | 'review' | 'pr';

/** One step of the flow, in the shape `/api/flows/:name`, `Task.flowDef` and the board carry (extra fields are ignored). */
export interface SwimStep {
  id: string;
  kind: SwimStepKind;
  title?: string;
  stage?: string;
  gates?: (string | { name: string })[];
  on_fail?: string;
  point?: string;
  agent?: string;
  /** B-070: review step with several reviewers (B-067) and its merge rule. */
  agents?: string[];
  merge?: string;
}

/** An audit event as `GET /api/tasks/:id/history` (full payload) or the board (reduced payload, `reduceAuditEvent`) returns it. */
export interface SwimEvent {
  id: number;
  ts?: string;
  type: string;
  actor?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
}

export type CellStatus = 'none' | 'pending' | 'next' | 'running' | 'done' | 'fail' | 'needs-you' | 'skipped';

export interface SwimCell {
  stepId: string;
  status: CellStatus;
  /** Times this step failed and sent the flow back (only for steps whose `on_fail` is not `fail`). */
  loops: number;
  /** Times the step was entered. */
  runs: number;
  /** True when this is the step that runs next (the status stays when the step already ran in an earlier round). */
  next: boolean;
  /** Provider that ran it (agent cells), or "N call(s)" for the jev row. */
  detail?: string;
  /**
   * B-070: a review step with several reviewers is ONE cell (row `reviewers`) whose status is the merged verdict; the
   * reviewers' votes (`review` events with `vote`, then `review_merged.verdicts`) and the merge rule are details of that cell.
   */
  votes?: SwimVote[];
  merge?: string;
  /** Jev row: at least one call of this cell was answered by the fallback rule, not by Jev (B-103: not shown as a plain "done"). */
  fallback?: boolean;
}

export interface SwimVote {
  agent: string;
  verdict: 'pass' | 'fail' | 'error';
}

export interface SwimRow {
  key: string;
  kind: 'you' | 'agent' | 'orchestrator' | 'jev';
  label: string;
  /** One cell per column. */
  cells: SwimCell[];
}

export interface SwimColumn {
  id: string;
  kind: SwimStepKind;
  label: string;
}

export const JEV_THRESHOLD = 0.8;

export interface JevStats {
  /** Decider calls: skill choice (Auto), flow choice, finding checks, and chooseFlow errors. */
  calls: number;
  /** Calls answered by the fallback (no Jev, low confidence, error). */
  fallbacks: number;
  /** Confidence of the latest decision that carries one (0..1), null when none. */
  lastConfidence: number | null;
  threshold: number;
  /** lastConfidence < threshold (null when no confidence yet). */
  belowThreshold: boolean | null;
}

export interface Swimlane {
  columns: SwimColumn[];
  rows: SwimRow[];
  /** Cells running or waiting for the user right now, in column order. */
  runningNow: { stepId: string; label: string; row: string; status: 'running' | 'needs-you' }[];
  jev: JevStats;
  /** Task not finished (the "next" marker only makes sense then). */
  active: boolean;
}

const WRITE_KINDS: SwimStepKind[] = ['implement', 'repro', 'fix'];

/** The gate stage a gate step stands for (g1/g2 by `stage`, internal gates by name), mirroring core `gateStepStage`. */
export function swimGateStage(step: Pick<SwimStep, 'kind' | 'stage' | 'gates'>): string | undefined {
  if (step.kind !== 'gate') return undefined;
  if (step.stage) return step.stage;
  const names = (step.gates ?? []).map((g) => (typeof g === 'string' ? g : g.name));
  if (names.includes('plan')) return 'plan';
  if (names.includes('verdict')) return 'g3';
  if (names.includes('diff-size')) return 'g4';
  return undefined;
}

/** The row a step belongs to by default: its named agent, else the role of its kind. */
export function defaultRowKey(step: Pick<SwimStep, 'kind' | 'agent'> & { agents?: string[] }): string {
  if (step.kind === 'approval') return 'you';
  if (step.kind === 'gate' || step.kind === 'pr') return 'orchestrator';
  if (step.kind === 'review' && step.agents && step.agents.length > 0) return 'reviewers';
  if (step.agent) return step.agent;
  return step.kind === 'review' ? 'reviewer' : 'implementer';
}

const STATE_GATE: Record<string, string> = { G_PLAN: 'plan', G1: 'g1', G2: 'g2', G3: 'g3', G4: 'g4' };

interface Work {
  status: CellStatus;
  prev: CellStatus;
  loops: number;
  runs: number;
  /** iteration whose failure was already counted as a loop (several reviewers / attempts of one round count once). */
  loopIter: number;
  /** the result of this (iteration, attempt) so far: false once any part failed. */
  resultKey: string;
  resultOk: boolean;
  detail?: string;
  row: string;
  /** B-070: votes of the current round of a multi-reviewer review step. */
  votes: SwimVote[];
  voteIter: number;
}

/** A gate_results payload passed: reduced form has `status`, the full one lists `results`. */
function gatePassed(d: { status?: string; results?: { status?: string }[] }): boolean {
  if (typeof d.status === 'string') return d.status === 'pass';
  return (d.results ?? []).every((r) => r.status === 'pass');
}

const isJev = (src: unknown) => src === 'jev';

export function buildSwimlane(steps: readonly SwimStep[], events: readonly SwimEvent[]): Swimlane {
  const n = steps.length;
  const work: Work[] = steps.map((s) => ({ status: 'pending', prev: 'pending', loops: 0, runs: 0, loopIter: -1, resultKey: '', resultOk: true, row: defaultRowKey(s), votes: [], voteIter: -1 }));
  let cur = -1;
  let base = 0;
  let terminal = false;
  let approvePlan = true;
  let approvePR = true;

  let jevCalls = 0;
  let jevFallbacks = 0;
  let lastConfidence: number | null = null;
  const jevAt = new Map<number, { calls: number; fallbacks: number; error: boolean }>();
  const firstReview = Math.max(0, steps.findIndex((s) => s.kind === 'review'));

  const seek = (pred: (s: SwimStep) => boolean): number => {
    for (let i = base; i < n; i++) if (pred(steps[i]!)) return i;
    for (let i = 0; i < base && i < n; i++) if (pred(steps[i]!)) return i;
    return -1;
  };
  const closeRunning = (idx: number) => {
    const w = work[idx];
    if (!w || w.status !== 'running') return;
    // An agent step ends when the flow moves on; a gate/review that never reported (skipped round) goes back to what it was.
    w.status = WRITE_KINDS.includes(steps[idx]!.kind) || steps[idx]!.kind === 'plan' ? 'done' : w.prev;
  };
  const enter = (idx: number) => {
    if (idx < 0) return;
    if (cur !== idx) closeRunning(cur);
    const w = work[idx]!;
    if (w.status !== 'running' && w.status !== 'needs-you') {
      w.prev = w.status;
      w.status = 'running';
      w.runs++;
    }
    cur = idx;
    base = idx;
  };
  const onFailTarget = (idx: number): number => {
    const t = steps[idx]!.on_fail;
    if (!t || t === 'fail') return -1;
    return steps.findIndex((s) => s.id === t);
  };
  /** Record the result of a gate/review step for one (iteration, attempt); several reviewers of a round merge (fail wins). */
  const result = (idx: number, ok: boolean, iteration: number, attempt: number, defer = false) => {
    if (idx < 0) return;
    const w = work[idx]!;
    const key = `${iteration}/${attempt}`;
    const merged = w.resultKey === key ? w.resultOk && ok : ok;
    w.resultKey = key;
    w.resultOk = merged;
    if (merged) {
      w.status = 'done';
      return;
    }
    w.status = 'fail';
    const target = defer ? -1 : onFailTarget(idx);
    if (target >= 0) {
      if (w.loopIter !== iteration) {
        w.loops++;
        w.loopIter = iteration;
      }
      base = target;
    }
    cur = idx;
  };

  for (const e of events) {
    const d = e.data ?? {};
    switch (e.type) {
      case 'task_created':
        approvePlan = d.approvePlan !== false;
        approvePR = d.approvePR !== false;
        steps.forEach((s, i) => {
          if (s.kind === 'approval' && ((s.point === 'plan' && !approvePlan) || (s.point === 'pr' && !approvePR))) work[i]!.status = 'skipped';
        });
        break;
      case 'approvals_changed':
        // B-106: the flags changed after creation; an approval step that has not run follows them.
        approvePlan = d.approvePlan !== false;
        approvePR = d.approvePR !== false;
        steps.forEach((s, i) => {
          const w = work[i]!;
          if (s.kind !== 'approval' || (w.status !== 'pending' && w.status !== 'skipped')) return;
          w.status = (s.point === 'plan' ? approvePlan : approvePR) ? 'pending' : 'skipped';
        });
        break;
      case 'task_state': {
        const to = String(d.to);
        terminal = to === 'PR_CREATED' || to === 'STOPPED' || to === 'FAILED';
        if (to === 'PLANNING') enter(seek((s) => s.kind === 'plan'));
        else if (STATE_GATE[to]) enter(seek((s) => swimGateStage(s) === STATE_GATE[to]));
        else if (to === 'IMPLEMENTING') {
          if (!(cur >= 0 && WRITE_KINDS.includes(steps[cur]!.kind) && work[cur]!.status === 'running')) enter(seek((s) => WRITE_KINDS.includes(s.kind)));
        } else if (to === 'REVIEWING' || to === 'VERIFYING_FINDINGS') {
          if (!(cur >= 0 && steps[cur]!.kind === 'review')) enter(seek((s) => s.kind === 'review'));
        } else if (to === 'AWAITING_PLAN_APPROVAL') enter(seek((s) => s.kind === 'approval' && s.point === 'plan'));
        else if (to === 'AWAITING_PR_APPROVAL') enter(seek((s) => s.kind === 'approval' && s.point === 'pr'));
        else if (terminal) {
          for (let i = 0; i < n; i++) {
            const w = work[i]!;
            if (w.status === 'running' || w.status === 'needs-you') w.status = to === 'PR_CREATED' ? 'done' : 'fail';
          }
        }
        break;
      }
      case 'agent_prompt': {
        // B-102: a question answered at an approval is not a step of the flow.
        if (e.data?.phase === 'ask') break;
        const idx = e.data?.phase === 'plan' ? seek((s) => s.kind === 'plan') : e.data?.phase === 'review' ? seek((s) => s.kind === 'review') : -1;
        if (e.data?.phase === 'implement') {
          // Two writing steps in a row (repro -> fix) share one IMPLEMENTING state: a second prompt of the round moves on.
          const sameRound = cur >= 0 && WRITE_KINDS.includes(steps[cur]!.kind) && work[cur]!.status === 'running';
          const nextIsWrite = sameRound && cur + 1 < n && WRITE_KINDS.includes(steps[cur + 1]!.kind) && work[cur]!.detail !== undefined && work[cur + 1]!.status !== 'running';
          enter(nextIsWrite ? cur + 1 : sameRound ? cur : seek((s) => WRITE_KINDS.includes(s.kind)));
        } else enter(idx);
        if (cur >= 0 && typeof d.providerId === 'string') {
          const w = work[cur]!;
          w.detail = d.providerId;
          if (typeof d.agent === 'string' && d.agent && !steps[cur]!.agent && !steps[cur]!.agents) w.row = d.agent;
        }
        break;
      }
      case 'gate_results': {
        const idx = seek((s) => swimGateStage(s) === d.stage);
        if (idx < 0) break;
        if (cur !== idx) enter(idx);
        result(idx, gatePassed(d), Number(d.iteration ?? 0), Number(d.attempt ?? 1));
        break;
      }
      case 'review': {
        const idx = seek((s) => s.kind === 'review');
        if (idx < 0) break;
        if (cur !== idx) enter(idx);
        if (d.vote) {
          // One reviewer's vote of a merged review (B-067): it decides nothing alone, `review_merged` carries the result.
          const w = work[idx]!;
          const iteration = Number(d.iteration ?? 0);
          if (w.voteIter !== iteration) w.votes = [];
          w.voteIter = iteration;
          const verdict: SwimVote['verdict'] = d.parseError ? 'error' : (d.verdict ?? d.review?.verdict) === 'pass' ? 'pass' : 'fail';
          w.votes = [...w.votes.filter((v) => v.agent !== d.agent), { agent: String(d.agent ?? '?'), verdict }];
          break;
        }
        const ok = !d.parseError && (d.verdict ?? d.review?.verdict) === 'pass';
        if (typeof d.providerId === 'string') work[idx]!.detail = d.providerId;
        // A failing verdict is carried to the verdict gate (G3), which sends the flow back: the loop is counted there.
        const defer = !ok && steps.some((s, i) => i > idx && swimGateStage(s) === 'g3');
        result(idx, ok, Number(d.iteration ?? 0), Number(d.attempt ?? 1), defer);
        break;
      }
      case 'review_merged': {
        const idx = seek((s) => s.id === d.step && s.kind === 'review') >= 0 ? seek((s) => s.id === d.step && s.kind === 'review') : seek((s) => s.kind === 'review');
        if (idx < 0) break;
        if (cur !== idx) enter(idx);
        const w = work[idx]!;
        if (Array.isArray(d.verdicts)) {
          w.votes = d.verdicts.map((v: { agent?: string; verdict?: string }) => ({ agent: String(v.agent ?? '?'), verdict: v.verdict === 'pass' ? 'pass' : v.verdict === 'fail' ? 'fail' : 'error' }));
          w.voteIter = Number(d.iteration ?? 0);
        }
        const ok = d.verdict === 'pass' && !d.error;
        const defer = !ok && steps.some((s, i) => i > idx && swimGateStage(s) === 'g3');
        result(idx, ok, Number(d.iteration ?? 0), 1, defer);
        break;
      }
      case 'awaiting_approval': {
        const idx = seek((s) => s.kind === 'approval' && s.point === d.kind);
        if (idx < 0) break;
        enter(idx);
        work[idx]!.status = 'needs-you';
        break;
      }
      case 'approval': {
        const idx = seek((s) => s.kind === 'approval' && s.point === d.kind);
        if (idx < 0) break;
        work[idx]!.status = d.approved ? 'done' : 'fail';
        // D-176: sent back for changes (the flow goes on), not rejected.
        work[idx]!.detail = !d.approved && d.changes ? 'changes requested' : undefined;
        cur = idx;
        base = idx;
        break;
      }
      case 'pr_created': {
        const idx = seek((s) => s.kind === 'pr');
        if (idx < 0) break;
        enter(idx);
        work[idx]!.status = 'done';
        break;
      }
      case 'skill_selected':
      case 'flow_selected': {
        if (e.type === 'skill_selected' && d.auto === false) break;
        const src = d.choice?.source;
        jevCalls++;
        if (!isJev(src)) jevFallbacks++;
        if (typeof d.choice?.confidence === 'number') lastConfidence = d.choice.confidence;
        const j = jevAt.get(0) ?? { calls: 0, fallbacks: 0, error: false };
        j.calls++;
        if (!isJev(src)) j.fallbacks++;
        jevAt.set(0, j);
        break;
      }
      case 'finding_check': {
        const src = d.resolution?.source;
        jevCalls++;
        if (!isJev(src)) jevFallbacks++;
        if (typeof d.resolution?.confidence === 'number') lastConfidence = d.resolution.confidence;
        const j = jevAt.get(firstReview) ?? { calls: 0, fallbacks: 0, error: false };
        j.calls++;
        if (!isJev(src)) j.fallbacks++;
        jevAt.set(firstReview, j);
        break;
      }
      case 'decider_error': {
        // chooseSkill / isFindingResolved are followed by a decision that carries the fallback; chooseFlow is not.
        const at = d.call === 'isFindingResolved' ? firstReview : 0;
        const j = jevAt.get(at) ?? { calls: 0, fallbacks: 0, error: false };
        j.error = true;
        if (d.call === 'chooseFlow') {
          jevCalls++;
          jevFallbacks++;
          j.calls++;
          j.fallbacks++;
        }
        jevAt.set(at, j);
        break;
      }
    }
  }

  // The step that runs next (only while the task is alive and nothing is running or waiting).
  const busy = work.some((w) => w.status === 'running' || w.status === 'needs-you');
  const active = !terminal;
  let nextIdx = -1;
  if (active && !busy) {
    const afterFail = cur >= 0 && work[cur]!.status === 'fail' && onFailTarget(cur) >= 0;
    if (afterFail) nextIdx = base;
    else for (let i = cur + 1; i < n; i++) if (work[i]!.status !== 'skipped') { nextIdx = i; break; }
  }
  const nextOf = (i: number) => i === nextIdx;

  const columns: SwimColumn[] = steps.map((s) => ({ id: s.id, kind: s.kind, label: s.title ?? s.id }));
  const rowKeys: string[] = [];
  for (const w of work) if (w.row !== 'orchestrator' && w.row !== 'you' && !rowKeys.includes(w.row)) rowKeys.push(w.row);
  const rowOf = (key: string, kind: SwimRow['kind']): SwimRow => ({
    key,
    kind,
    label: key,
    cells: steps.map((s, i) => (work[i]!.row === key ? cell(s, work[i]!, nextOf(i)) : { stepId: s.id, status: 'none' as const, loops: 0, runs: 0, next: false })),
  });
  // B-103: the user's approvals are a row of their own, first, so "where does it wait for me" reads at a glance.
  const rows: SwimRow[] = work.some((w) => w.row === 'you') ? [rowOf('you', 'you')] : [];
  for (const key of rowKeys) rows.push(rowOf(key, 'agent'));
  if (work.some((w) => w.row === 'orchestrator')) rows.push(rowOf('orchestrator', 'orchestrator'));
  rows.push({
    key: 'jev',
    kind: 'jev',
    label: 'jev',
    cells: steps.map((s, i) => {
      const j = jevAt.get(i);
      if (!j) return { stepId: s.id, status: 'none' as const, loops: 0, runs: 0, next: false };
      return { stepId: s.id, status: j.error ? ('fail' as const) : ('done' as const), loops: 0, runs: j.calls, next: false, detail: `${j.calls} call${j.calls === 1 ? '' : 's'}${j.fallbacks > 0 ? `, ${j.fallbacks} fallback` : ''}`, ...(j.fallbacks > 0 ? { fallback: true } : {}) };
    }),
  });

  const runningNow: Swimlane['runningNow'] = [];
  steps.forEach((s, i) => {
    const w = work[i]!;
    if (w.status === 'running' || w.status === 'needs-you') runningNow.push({ stepId: s.id, label: s.title ?? s.id, row: w.row, status: w.status });
  });

  return {
    columns,
    rows,
    runningNow,
    jev: { calls: jevCalls, fallbacks: jevFallbacks, lastConfidence, threshold: JEV_THRESHOLD, belowThreshold: lastConfidence === null ? null : lastConfidence < JEV_THRESHOLD },
    active,
  };
}

function cell(s: SwimStep, w: Work, next: boolean): SwimCell {
  const status: CellStatus = next && w.status === 'pending' ? 'next' : w.status;
  return { stepId: s.id, status, loops: w.loops, runs: w.runs, next, ...(w.detail ? { detail: w.detail } : {}), ...(s.agents && s.agents.length > 0 ? { votes: w.votes, merge: s.merge ?? 'all-pass' } : {}) };
}

/** B-070: the votes of a merged review as one line: "security ✓ · perf ✕ · lint !" (`!` = the reviewer failed). Empty when there are none. */
export function votesText(votes: readonly SwimVote[] | undefined): string {
  return (votes ?? []).map((v) => `${v.agent} ${v.verdict === 'pass' ? '✓' : v.verdict === 'fail' ? '✕' : '!'}`).join(' · ');
}

const CELL_LABELS: Record<CellStatus, string> = { none: '', pending: 'TO DO', next: 'NEXT', running: 'RUNNING', done: 'DONE', fail: 'FAIL', 'needs-you': 'NEEDS YOU', skipped: 'SKIPPED' };

/** B-103: the state of one cell in words (a Jev cell: "ANSWERED", "FALLBACK", "ERROR"): "RUNNING", "DONE", "FAIL ↺2", "DONE ↺1" (passed after looping), "NEEDS YOU", "NEXT", "TO DO", "SKIPPED". */
export function cellLabel(c: Pick<SwimCell, 'status' | 'loops' | 'fallback'>, rowKind?: SwimRow['kind']): string {
  if (rowKind === 'jev') return c.status === 'none' ? '' : c.status === 'fail' ? 'ERROR' : c.fallback ? 'FALLBACK' : 'ANSWERED';
  const label = CELL_LABELS[c.status];
  return label && c.loops > 0 && c.status !== 'needs-you' && c.status !== 'skipped' ? `${label} ↺${c.loops}` : label;
}

/**
 * B-103: the second line of a cell, from what the board knows about the step (no transcript): a gate step names its gates
 * ("quick, integrity"), an approval says what is asked or how it ended, the PR step "open the PR", an agent step the
 * provider that ran it (else the step kind), a Jev cell its calls. '' for an empty cell.
 */
export function cellNote(step: (Pick<SwimStep, 'kind' | 'gates' | 'point' | 'stage'> & { id?: string }) | undefined, c: Pick<SwimCell, 'status' | 'detail'>): string {
  if (c.status === 'none') return '';
  if (!step) return c.detail ?? '';
  if (step.kind === 'gate') {
    const names = (step.gates ?? []).map((g) => (typeof g === 'string' ? g : g.name));
    const text = names.join(', ');
    return text === step.id ? '' : text; // a gate named like its step: the column head already says it
  }
  if (step.kind === 'approval') {
    const what = step.point === 'pr' ? 'PR' : 'plan';
    if (c.status === 'done') return `${what} approved`;
    if (c.status === 'fail') return c.detail ?? `${what} rejected`;
    if (c.status === 'skipped') return 'auto-approved';
    return `approve the ${what}`;
  }
  if (step.kind === 'pr') return c.status === 'done' ? 'PR opened' : 'open the PR';
  return c.detail ?? '';
}

export const jevText = (j: JevStats): string =>
  `${j.calls} call${j.calls === 1 ? '' : 's'} · ${j.fallbacks} fallback${j.fallbacks === 1 ? '' : 's'} · confidence ${j.lastConfidence === null ? 'n/a' : `${j.lastConfidence.toFixed(2)} ${j.belowThreshold ? '<' : '>='} ${j.threshold}`}`;

/** Newest handoff cross-event (kind `handoff`, B-060) that involves the task, as one line; null when there is none. */
export function latestHandoff(events: readonly { kind: string; taskIds: string[]; payload: unknown; createdAt?: string }[], taskId: string): string | null {
  const mine = events.filter((e) => e.kind === 'handoff' && e.taskIds.includes(taskId));
  const e = mine[mine.length - 1];
  if (!e) return null;
  const p = (e.payload ?? {}) as Record<string, unknown>;
  const text = [p.summary, p.message, p.text, p.note].find((v): v is string => typeof v === 'string' && v.trim() !== '');
  return text ?? 'handoff';
}

/** Flow steps of a task from `Task.flowDef` (JSON of an override flow), or undefined when it has none or is unreadable. */
export function stepsFromFlowDef(flowDef: string | null | undefined): SwimStep[] | undefined {
  if (!flowDef) return undefined;
  try {
    const f = JSON.parse(flowDef) as { steps?: SwimStep[] };
    return Array.isArray(f.steps) ? f.steps : undefined;
  } catch {
    return undefined;
  }
}
