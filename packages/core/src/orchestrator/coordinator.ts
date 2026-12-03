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

/** One line per child session for the prompt: state, end, round, dependencies and the server's summary (never a transcript). */
export function childLine(t: Task, dependsOn: Task[], extra?: string): string {
  const title = (t.description.split('\n')[0] ?? '').slice(0, 160);
  const parts = [`- #${t.seq} id=${t.id} state=${t.state}`];
  if (t.endReason) parts.push(`end=${t.endReason}`);
  if (t.iteration > 0) parts.push(`round=${t.iteration}`);
  if (dependsOn.length) parts.push(`after=${dependsOn.map((d) => `#${d.seq}`).join(',')}`);
  if (extra) parts.push(extra);
  return `${parts.join(' ')} — ${title}`;
}

/** One line per earlier proposal of this coordinator for the prompt. */
export function proposalLine(p: Proposal): string {
  const payload = JSON.stringify(p.payload);
  return `- proposal ${p.id} ${p.kind} ${p.status}: ${payload.length > 400 ? `${payload.slice(0, 400)}…` : payload}`;
}

/** What the loop needs from its TaskRunner (which owns state, audit, the worktree and the agent turn). */
export interface CoordinatorLoopHost {
  readonly taskId: string;
  readonly epic: string;
  /** Read at the start of every turn (Settings may change it). */
  maxTurns(): number;
  /** Prompt lines for the child sessions (`childLine`). */
  childLines(): string[];
  /** There is at least one child session and every one of them is in a terminal state. */
  allChildrenEnded(): boolean;
  proposals(): Proposal[];
  createProposal(p: CoordinatorProposal): Proposal;
  /** Move to PLANNING (a turn runs) or AWAITING_PLAN_APPROVAL (waiting); `turn` becomes `tasks.iteration`. */
  enter(state: 'PLANNING' | 'AWAITING_PLAN_APPROVAL', turn: number): void;
  /** D-143: throws (STOPPED `budget`) when the token cap is used up. */
  checkBudget(): void;
  /** One read-only agent turn; `changed` = files the turn changed (already discarded and audited). */
  turn(prompt: string, sessionId?: string): Promise<{ finalText: string; sessionId: string; changed: string[] }>;
  /** Resolves once a child session changed state (debounced); rejects on stop. */
  waitForChange(): Promise<void>;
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
 * The loop: turn 1 at once; after each turn wait (AWAITING_PLAN_APPROVAL, slot kept) for a child session to change state,
 * then the next turn, until `maxTurns` turns ran → STOPPED `coordinator_done`. An invalid reply is retried once in the same
 * session (as the review, SPEC §4); still invalid, or files changed → the turn ends without proposals (audited) and the loop
 * waits as after any turn.
 */
export async function runCoordinatorLoop(h: CoordinatorLoopHost): Promise<void> {
  for (let turn = 1; ; turn++) {
    if (turn > 1) {
      h.enter('AWAITING_PLAN_APPROVAL', turn - 1);
      await h.waitForChange();
    }
    h.checkBudget();
    const maxTurns = h.maxTurns();
    h.enter('PLANNING', turn);
    await coordinatorTurn(h, turn, maxTurns);
    if (turn >= h.maxTurns()) h.done(`coordinator used its ${turn} turn(s)`);
    // Nothing left to react to: every child session ended and no proposal is waiting for the user.
    if (h.allChildrenEnded() && !h.proposals().some((p) => p.status === 'open')) h.done('every session of the epic has ended');
  }
}

async function coordinatorTurn(h: CoordinatorLoopHost, turn: number, maxTurns: number): Promise<void> {
  const prompt = coordinatePrompt({ epic: h.epic, turn, maxTurns, children: h.childLines(), proposals: h.proposals().map(proposalLine) });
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
