import { z } from 'zod';
import type { Proposal, ProposalKind, Task } from '../db/stores.js';
import type { Actor } from '../types.js';
import type { OrchestratorEventBody } from './events.js';
import { coordinatePrompt, coordinateRetryPrompt } from './prompts.js';
import { parseProposalPayload } from './proposals.js';

/**
 * B-064: the coordinator loop. A task of `kind: coordinator` runs no flow: each turn is one read-only agent turn (phase
 * `coordinate`) that reads the epic and a short summary of its child sessions and replies `{proposals: [...]}`; valid
 * proposals are stored (`open`) for the user to approve or reject (D-140). The agent never executes anything.
 */

/** Turns per coordinator task when Settings does not say otherwise (Q24). */
export const DEFAULT_COORDINATOR_MAX_TURNS = 5;
/** Quiet time after a child session changed state before the next turn starts (Q24). */
export const DEFAULT_COORDINATOR_DEBOUNCE_MS = 30_000;
/** What a coordinator may propose (`handoff` waits for B-060). */
export const COORDINATOR_PROPOSAL_KINDS = ['split', 'depends_on', 'stack', 'brief'] as const satisfies readonly ProposalKind[];
export const MAX_PROPOSALS_PER_TURN = 10;

const Output = z
  .object({
    proposals: z
      .array(z.object({ kind: z.enum(COORDINATOR_PROPOSAL_KINDS), payload: z.unknown(), rationale: z.string().trim().max(2000).optional() }).strict())
      .max(MAX_PROPOSALS_PER_TURN),
  })
  .strict();

export interface CoordinatorProposal {
  kind: ProposalKind;
  payload: unknown;
  rationale?: string;
}

export type CoordinatorOutput = { ok: true; proposals: CoordinatorProposal[] } | { ok: false; issues: string[] };

/** JSON candidates of a reply, in order: every fenced block, the outermost `{…}` span, the whole text. */
function candidates(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/```[a-zA-Z]*[ \t]*\r?\n?([\s\S]*?)```/g)) if (m[1]?.trim()) out.push(m[1].trim());
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) out.push(text.slice(start, end + 1));
  out.push(text.trim());
  return [...new Set(out)];
}

/**
 * Parse a coordinator reply: `{proposals: [{kind, payload, rationale?}]}` (at most MAX_PROPOSALS_PER_TURN), every payload
 * checked by `parseProposalPayload`. One bad proposal makes the whole reply invalid. The first candidate that is valid wins;
 * otherwise the issues of the first candidate that was JSON.
 */
export function parseCoordinatorOutput(text: string): CoordinatorOutput {
  let jsonError: string | undefined;
  let issues: string[] | undefined;
  for (const c of candidates(text)) {
    let raw: unknown;
    try {
      raw = JSON.parse(c);
    } catch (e) {
      jsonError ??= `invalid JSON: ${(e as Error).message}`;
      continue;
    }
    const r = Output.safeParse(raw);
    if (!r.success) {
      issues ??= r.error.issues.map((i) => `${i.path.join('.') || 'reply'}: ${i.message}`);
      continue;
    }
    const bad: string[] = [];
    const proposals: CoordinatorProposal[] = [];
    r.data.proposals.forEach((p, i) => {
      const v = parseProposalPayload(p.kind, p.payload);
      if (!v.ok) bad.push(...v.issues.map((s) => `proposals.${i}.payload (${p.kind}): ${s}`));
      else proposals.push({ kind: p.kind, payload: v.value.payload, ...(p.rationale ? { rationale: p.rationale } : {}) });
    });
    if (bad.length === 0) return { ok: true, proposals };
    issues ??= bad;
  }
  return { ok: false, issues: issues ?? [jsonError ?? 'no JSON object found'] };
}

/**
 * B-110 (D-181): the name of the flow a coordinator task carries for its sessions (`tasks.flow`, or the name inside an
 * edited definition in `flow_def`); undefined when the user chose none (each session then gets its flow as before).
 */
export function epicSessionFlow(task: Pick<Task, 'flow' | 'flowDef'>): string | undefined {
  if (!task.flowDef) return task.flow ?? undefined;
  try {
    const name = (JSON.parse(task.flowDef) as { name?: unknown }).name;
    return typeof name === 'string' && name ? name : 'custom';
  } catch {
    return 'custom';
  }
}

/** One line per child session for the prompt: state, end, round, dependencies and the server's summary (never a transcript). */
export function childLine(t: Task, dependsOn: Task[], extra?: string, /** B-115: the session the user started to run this one again */ replacedBy?: Pick<Task, 'seq'>): string {
  const title = (t.description.split('\n')[0] ?? '').slice(0, 160);
  const parts = [`- #${t.seq} id=${t.id} state=${t.state}`];
  if (t.endReason) parts.push(`end=${t.endReason}`);
  if (t.iteration > 0) parts.push(`round=${t.iteration}`);
  // B-114: the flow the session runs. Without it the coordinator compared the fixed six-stage progress (`extra`) with the flow
  // file and reported a wrong flow. A session left to the Decider has no flow until it starts.
  const flow = epicSessionFlow(t) ?? (t.state === 'CREATED' ? undefined : 'standard');
  if (flow) parts.push(`flow=${flow}`);
  if (replacedBy) parts.push(`replaced_by=#${replacedBy.seq}`);
  if (dependsOn.length) parts.push(`after=${dependsOn.map((d) => `#${d.seq}`).join(',')}`);
  if (extra) parts.push(extra);
  // B-111: why a session failed (the harness's own one-line reason), so the coordinator can say what to fix instead of guessing.
  const why = t.state === 'FAILED' && t.endDetail ? t.endDetail.replace(/\s+/g, ' ').trim().slice(0, 400) : '';
  if (why) parts.push(`why=${JSON.stringify(why)}`);
  return `${parts.join(' ')} — ${title}`;
}

/** One line per earlier proposal of this coordinator for the prompt. */
export function proposalLine(p: Proposal): string {
  const payload = JSON.stringify(p.payload);
  const reason = p.status === 'rejected' ? (p.decision as { reason?: unknown } | null)?.reason : undefined;
  return `- proposal ${p.id} ${p.kind} ${p.status}${typeof reason === 'string' && reason ? ` (user's reason: ${reason.slice(0, 300)})` : ''}: ${payload.length > 400 ? `${payload.slice(0, 400)}…` : payload}`;
}

/** What the loop needs from its TaskRunner (which owns state, audit, the worktree and the agent turn). */
export interface CoordinatorLoopHost {
  readonly taskId: string;
  readonly epic: string;
  /** B-110 (D-181): the name of the flow the user chose for the sessions of this epic, if any. */
  readonly sessionFlow?: string;
  /** Read at the start of every turn (Settings may change it). */
  maxTurns(): number;
  /** Prompt lines for the child sessions (`childLine`). */
  childLines(): string[];
  /** There is at least one child session and every one of them is in a terminal state. */
  allChildrenEnded(): boolean;
  proposals(): Proposal[];
  /** B-102 (D-175): take the changes the user asked for since the last turn (prompt lines); absent = none. */
  takeRevisions?(): string[];
  createProposal(p: CoordinatorProposal): Proposal;
  /** Move to PLANNING (a turn runs) or AWAITING_PLAN_APPROVAL (waiting); `turn` becomes `tasks.iteration`. */
  enter(state: 'PLANNING' | 'AWAITING_PLAN_APPROVAL', turn: number): void;
  /** D-143: throws (STOPPED `budget`) when the token cap is used up. */
  checkBudget(): void;
  /** One read-only agent turn; `changed` = files the turn changed (already discarded and audited). */
  turn(prompt: string, sessionId?: string): Promise<{ finalText: string; sessionId: string; changed: string[] }>;
  /**
   * Resolves once a child session ended — PR created, failed or stopped (debounced; B-107, D-178); rejects on stop. B-091 (D-164): the `maxParallel` slot is given
   * back for the wait (`takeSlot` takes one for the next turn). D-164: `settled` (no slot taken) = a
   * proposal decision left no proposal open and no child session unfinished, so there is nothing left to react to.
   */
  waitForChange(): Promise<'change' | 'settled'>;
  /**
   * B-091 (D-164): take a `maxParallel` slot for the next turn (no-op when held; ahead of queued tasks). `settled` = a decision
   * meanwhile left nothing to react to: the slot is given back and no turn may run.
   */
  takeSlot(): Promise<'change' | 'settled'>;
  /** B-092 (D-164): resolves once no proposal is open (slot given back meanwhile); child changes do not wake it; rejects on stop. */
  waitForDecisions(): Promise<void>;
  record(body: OrchestratorEventBody, actor: Actor): void;
  /**
   * Throws (TaskEnd STOPPED) once the run was stopped or signed off (D-163). Called after every agent turn returns and
   * before anything is stored: a sign-off that landed while the turn was finishing must not be followed by new proposals.
   */
  checkStopped(): void;
  /** Ends the task STOPPED `coordinator_done` (throws). */
  done(detail: string): never;
}

/**
 * The loop: turn 1 at once; after each turn wait (AWAITING_PLAN_APPROVAL, no slot held: B-091) for a child session to end
 * (B-107; or for a change the user asked for, D-175), then the next turn. At `maxTurns` turns (B-092): with proposals still open the coordinator waits (no slot) until
 * the user decided every one of them, then ends STOPPED `coordinator_done` — unless the cap was raised meanwhile, then it
 * carries on. An invalid reply is retried once in the same session (as the review, SPEC §4); still invalid, or files changed
 * → the turn ends without proposals (audited) and the loop waits as after any turn.
 */
export async function runCoordinatorLoop(h: CoordinatorLoopHost): Promise<void> {
  for (let turn = 1; ; turn++) {
    if (turn > 1) {
      h.enter('AWAITING_PLAN_APPROVAL', turn - 1);
      // D-164: the user decided the last open proposal while every session had ended: end like the natural end below.
      if ((await h.waitForChange()) === 'settled') h.done(SETTLED_DETAIL);
      // The cap may have been lowered (Settings) while it waited.
      await settleAtCap(h, turn - 1);
      // Every turn after the first runs on a slot taken right here, whichever wait came before (B-091).
      if ((await h.takeSlot()) === 'settled') h.done(SETTLED_DETAIL);
    }
    h.checkBudget();
    const maxTurns = h.maxTurns();
    h.enter('PLANNING', turn);
    await coordinatorTurn(h, turn, maxTurns);
    await settleAtCap(h, turn);
    // Nothing left to react to: every child session ended and no proposal is waiting for the user.
    if (h.allChildrenEnded() && !hasOpen(h)) h.done('every session of the epic has ended');
  }
}

const SETTLED_DETAIL = 'no proposal is open and every session of the epic has ended';

function hasOpen(h: CoordinatorLoopHost): boolean {
  return h.proposals().some((p) => p.status === 'open');
}

/**
 * B-092 (D-164): no further turn is allowed after `turn` → end once no proposal is open, waiting for the user's decisions
 * first (child sessions finishing meanwhile change nothing). Returns only when the cap was raised above `turn` meanwhile.
 */
async function settleAtCap(h: CoordinatorLoopHost, turn: number): Promise<void> {
  while (turn >= h.maxTurns()) {
    if (!hasOpen(h)) h.done(`coordinator used its ${turn} turn(s)`);
    h.enter('AWAITING_PLAN_APPROVAL', turn);
    await h.waitForDecisions();
  }
}

async function coordinatorTurn(h: CoordinatorLoopHost, turn: number, maxTurns: number): Promise<void> {
  const prompt = coordinatePrompt({ epic: h.epic, ...(h.sessionFlow ? { sessionFlow: h.sessionFlow } : {}), turn, maxTurns, children: h.childLines(), proposals: h.proposals().map(proposalLine), revisions: h.takeRevisions?.() });
  let sessionId: string | undefined;
  let lastIssues: string[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await h.turn(attempt === 1 ? prompt : coordinateRetryPrompt({ turn, error: lastIssues.join('; ') }), sessionId);
    // D-163: the user may have signed off (or stopped) while the turn was finishing; nothing is stored after that.
    h.checkStopped();
    sessionId = r.sessionId;
    if (r.changed.length > 0) {
      h.record({ type: 'coordinator_turn_failed', taskId: h.taskId, turn, reason: 'read_only', detail: `files changed during a read-only turn (discarded): ${r.changed.join(', ')}` }, 'system');
      return;
    }
    const out = parseCoordinatorOutput(r.finalText);
    if (out.ok) {
      const stored = out.proposals.map((p) => ({ p: h.createProposal(p), rationale: p.rationale ?? null }));
      if (stored.length > 0) h.record({ type: 'proposals_created', taskId: h.taskId, turn, ids: stored.map((s) => s.p.id), rationales: stored.map((s) => s.rationale) }, 'system');
      return;
    }
    h.record({ type: 'coordinator_output_invalid', taskId: h.taskId, turn, attempt, issues: out.issues }, 'system');
    lastIssues = out.issues;
  }
  h.record({ type: 'coordinator_turn_failed', taskId: h.taskId, turn, reason: 'invalid_output', detail: lastIssues.join('; ') }, 'system');
}
