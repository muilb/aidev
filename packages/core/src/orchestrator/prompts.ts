import type { Finding } from '../types.js';
import type { Skill } from '../skills/types.js';
import { phaseMarker } from '../providers/phase.js';

/** Default cap for a patch stored in audit events or embedded in prompts. */
export const DEFAULT_MAX_PATCH_CHARS = 200_000;

export function truncateText(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}\n… [truncated ${text.length - max} characters]`, truncated: true };
}

/** A backtick fence longer than any backtick run inside `body`, so the body cannot close it. */
export function fenceFor(body: string): string {
  const longest = Math.max(0, ...[...body.matchAll(/`+/g)].map((m) => m[0].length));
  return '`'.repeat(Math.max(3, longest + 1));
}

export const REVIEW_JSON_SCHEMA =
  '{"verdict":"pass|fail","findings":[{"id":"F1","file":"","line":0,"severity":"critical|major|minor","message":""}]}';

function formatFindings(findings: readonly Finding[]): string {
  return findings
    .map((f, i) => {
      const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '(no file)';
      return `${i + 1}. [${f.severity}]${f.source ? ` (${f.source})` : ''} ${loc} — ${f.message}`;
    })
    .join('\n');
}

export function planPrompt(input: { task: string; skill?: Skill; feedback?: string }): string {
  return [
    phaseMarker('plan', 0),
    'You are planning a change to this repository. Do NOT modify any files in this step.',
    input.skill ? `Skill: ${input.skill.name} — ${input.skill.description}` : '',
    `## Task\n${input.task}`,
    input.feedback ? `## Reviewer feedback on your previous plan\n${input.feedback}` : '',
    'Reply with a concise, numbered implementation plan only.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * What `repro` and `fix` steps are for (B-053). The step's own `prompt` (flow YAML) comes before this and may add the
 * project's test conventions. `repro` must fail for the right reason; `fix` must leave the reproducing tests alone.
 */
function kindInstructions(kind: 'repro' | 'fix', reproFiles: readonly string[]): string {
  if (kind === 'repro') {
    return [
      '## Reproduce the bug',
      'Write an automated test that reproduces the bug described in the task. Only add or edit test files; do not change product code in this step.',
      'The test must FAIL right now, for the reason the bug exists (not because of a typo, a missing import or a broken setup), and it should pass once the bug is fixed.',
      'Do not weaken, skip or delete existing tests and do not edit .aidev/**.',
    ].join('\n');
  }
  return [
    '## Fix the bug',
    reproFiles.length > 0
      ? `A test that reproduces the bug already exists (${reproFiles.join(', ')}). Change the product code so that it passes and the rest of the suite still passes.`
      : 'A test that reproduces the bug already exists in the working directory. Change the product code so that it passes and the rest of the suite still passes.',
    'Do not modify, move, skip, weaken or delete the reproducing test(s), and do not edit .aidev/**.',
  ].join('\n');
}

export function implementPrompt(input: {
  task: string;
  /** Undefined: the flow has no plan step (B-052), so the prompt has no plan section. */
  plan: string | undefined;
  iteration: number;
  skill?: Skill;
  findings: readonly Finding[];
  /** Free-text guidance from the user, given with a resume (B-020); first round after the resume only. */
  note?: string;
  /** B-102 (D-176): what the user asked to change when they sent the finished change back at the PR approval. */
  changeRequest?: string;
  /** The flow step's own instructions (`prompt`, B-052). */
  stepPrompt?: string;
  /** `repro` / `fix` step of the `bugfix` flow (B-053); unset = an ordinary `implement` step. */
  kind?: 'repro' | 'fix';
  /** Test files the `repro` step(s) wrote; named in the `fix` prompt. */
  reproFiles?: readonly string[];
}): string {
  const fixing = input.findings.length > 0;
  const hasPlan = input.plan !== undefined;
  const stepInstructions = input.kind ? kindInstructions(input.kind, input.reproFiles ?? []) : '';
  return [
    phaseMarker('implement', input.iteration),
    input.skill?.implementPrompt ?? '',
    `## Task\n${input.task}`,
    hasPlan ? `## Plan\n${input.plan}` : '',
    input.stepPrompt?.trim() ? `## Step instructions\n${input.stepPrompt.trim()}` : '',
    stepInstructions,
    fixing
      ? `## Fix these findings (round ${input.iteration})\n${formatFindings(input.findings)}\n\nAddress every finding. Do not weaken, skip or delete tests and do not edit .aidev/**.`
      : stepInstructions
        ? ''
        : input.changeRequest
          ? ''
          : `${hasPlan ? 'Implement the plan' : 'Implement the task'} in the working directory. Do not weaken, skip or delete tests and do not edit .aidev/**.`,
    input.changeRequest
      ? `## Changes the user asked for (round ${input.iteration})\nThe work is implemented and committed in this worktree, and it passed the gates and the review. Before the pull request the user looked at it and asked for the changes below. Make them on top of the existing work and keep everything else as it is. Do not weaken, skip or delete tests and do not edit .aidev/**.\n${input.changeRequest}`
      : '',
    input.note ? `## User guidance\nThe user added this guidance when resuming the task. Follow it together with the instructions above.\n${input.note}` : '',
    input.skill?.outputFormat ? `## Output format\n${input.skill.outputFormat}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** `plan` undefined: the flow has no plan step (B-052); the diff is reviewed against the task only. */
export function reviewPrompt(input: { task: string; plan: string | undefined; iteration: number; diff: string; skill?: Skill }): string {
  return [
    phaseMarker('review', input.iteration),
    `You are a strict code reviewer. Review the diff below against the task${input.plan !== undefined ? ' and plan' : ''}.`,
    `## Task\n${input.task}`,
    input.plan !== undefined ? `## Plan\n${input.plan}` : '',
    input.skill?.reviewCriteria ? `## Review criteria\n${input.skill.reviewCriteria}` : '',
    (() => {
      const fence = fenceFor(input.diff);
      return `## Diff\n${fence}diff\n${input.diff}\n${fence}`;
    })(),
    `Reply with ONLY a JSON object matching this schema, no prose:\n${REVIEW_JSON_SCHEMA}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function reviewRetryPrompt(input: { iteration: number; error: string }): string {
  return [
    phaseMarker('review', input.iteration),
    `Your previous reply could not be parsed (${input.error}).`,
    `Reply again with ONLY a JSON object matching this schema, no prose and no code fences:\n${REVIEW_JSON_SCHEMA}`,
  ].join('\n\n');
}

/** B-064: the reply a coordinator turn must give (each `payload` as checked by `parseProposalPayload`). */
export const COORDINATE_JSON_SCHEMA =
  '{"proposals":[{"kind":"split|depends_on|stack|brief","payload":{},"rationale":"why (optional)"}]}\n' +
  'payload by kind:\n' +
  '- split: {"tasks":[{"key":"a","description":"…","dependsOn":["other key of this split"]},{"key":"b","description":"…","stackOn":"a"}]} (1–10 parts)\n' +
  '  Optional per part: "skill" (a skill name), "flow" (a flow name), "dependsOn", "stackOn" (one other key). Leave out a field you do not need; never send it empty.\n' +
  '  dependsOn only ORDERS the parts: each part still starts from the base branch, so two parts that change the same files conflict when merged. ' +
  'When a part changes files another part changes (or needs its code), use stackOn: it starts after that part reaches a PR and builds on its branch.\n' +
  '- depends_on: {"taskId":"<session id>","dependsOn":"<session id>"} (the first waits for the second)\n' +
  '- stack: {"taskId":"<session id that has not started>","on":"<session id>"}\n' +
  '- brief: {"text":"a note for the user"}';

/**
 * B-064: one coordinator turn. `children` / `proposals` are short summaries (never transcripts), one line each.
 * The coordinator only reads; everything it suggests waits for the user.
 */
/**
 * B-114: how to read a session line. `progress` is the same six stages for every flow; a coordinator that took it for the
 * flow's step list reported "the sessions do not run the chosen flow".
 */
const SESSION_LINE_LEGEND =
  'How to read a line: "flow" is the flow the session runs. "progress" is a fixed summary of six stages (plan, approval, implement, gates, review, pr), the same for every flow. ' +
  'It is not the list of the steps of the flow: a step of the flow that is not named there (a test step, a docs step) still runs. Do not report a wrong flow because of "progress". ' +
  '"replaced_by=#N": the user ran that session again from the start as session #N; the old one is history, judge the work by session #N.';

export function coordinatePrompt(input: {
  epic: string;
  turn: number;
  maxTurns: number;
  children: string[];
  proposals: string[];
  /** B-102 (D-175): changes the user asked for when sending a proposal back. */
  revisions?: string[];
  /** B-110 (D-181): the flow the user chose for the sessions of this epic (its name); unset = none chosen. */
  sessionFlow?: string;
}): string {
  return [
    phaseMarker('coordinate', input.turn),
    'You coordinate an epic that is split into sessions (each session is one task run by another agent). ' +
      'You may read the repository, but you must NOT modify any file or run any command. ' +
      'You never execute anything yourself: every proposal you make is shown to the user, who approves or rejects it.',
    `## Epic\n${input.epic}`,
    ...(input.sessionFlow
      ? [`## Flow of the sessions\nThe user chose the flow "${input.sessionFlow}" for the sessions of this epic: every part of a split runs it. Leave "flow" out of the parts; name another flow for a part only when that part clearly cannot be done with this one.`]
      : []),
    `## Turn\n${input.turn} of at most ${input.maxTurns}.`,
    `## Sessions of this epic\n${input.children.length ? `${SESSION_LINE_LEGEND}\n${input.children.join('\n')}` : '(none yet: propose a split of the epic)'}`,
    `## Proposals so far\n${input.proposals.length ? input.proposals.join('\n') : '(none)'}`,
    ...(input.revisions?.length
      ? [`## Changes the user asked for\nThe user sent these proposals back (they are now rejected) and asked you to propose them again with the change described. Make the new proposal(s) in this reply; keep what the user did not ask to change.\n${input.revisions.join('\n')}`]
      : []),
    'Do not repeat a proposal that is still open. Reply {"proposals":[]} when nothing needs to change.',
    `Reply with ONLY a JSON object matching this schema, no prose:\n${COORDINATE_JSON_SCHEMA}`,
  ].join('\n\n');
}

export function coordinateRetryPrompt(input: { turn: number; error: string }): string {
  return [
    phaseMarker('coordinate', input.turn),
    `Your previous reply was not valid (${input.error}).`,
    `Reply again with ONLY a JSON object matching this schema, no prose and no code fences:\n${COORDINATE_JSON_SCHEMA}`,
  ].join('\n\n');
}

/** B-060: approved handoff findings of other sessions, applied once to the next implement prompt of a task. */
export interface HandoffSection {
  fromSeq: number | null;
  findings: readonly Finding[];
}

/** Adds the "Findings from session #N" sections to an implement prompt (before nothing else: appended at the end). */
export function withHandoffs(prompt: string, handoffs: readonly HandoffSection[]): string {
  if (handoffs.length === 0) return prompt;
  const sections = handoffs.map(
    (h) =>
      `## Findings from session #${h.fromSeq ?? '?'}\nThe reviewer of another session of this project (session #${h.fromSeq ?? '?'}) reported these findings in files you also changed. The user approved passing them to you. Address those that apply to your change.\n${formatFindings(h.findings)}`,
  );
  return [prompt, ...sections].join('\n\n');
}

/**
 * B-102: the user asks a question while the task waits for an approval. The agent answers in plain text and changes nothing;
 * the session continues the one that produced what is being approved, so the plan / the change are already in its context
 * (they are repeated here for providers that start a new session).
 */
export function askPrompt(input: {
  point: 'plan' | 'pr' | 'ended';
  iteration: number;
  question: string;
  task: string;
  plan?: string;
  /** `ended` only: how the session ended. */
  end?: { state: string; reason?: string | null; detail?: string | null };
}): string {
  const subject = input.point === 'plan' ? 'the plan you proposed' : 'the change you made (it is committed in this worktree; the plan is below)';
  const intro =
    input.point === 'ended'
      ? 'This session has ended without a pull request (how it ended is below). The user is deciding what to do next (resume it, fork it, or leave it) and has a question first. Answer it. ' +
        'The worktree still holds the work done so far. If you do not know why something failed, say so instead of guessing.'
      : `The user is deciding whether to approve ${subject} and has a question first. Answer it.`;
  const end = input.end ? [`## How the session ended
${[input.end.state, input.end.reason, input.end.detail ? truncateText(input.end.detail, 4000) : undefined].filter(Boolean).join(' · ')}`] : [];
  return [
    phaseMarker('ask', input.iteration),
    intro,
    'Rules: this turn is read-only. Do not create, edit or delete any file and do not run commands. You may read files. ' +
      'Do not change the plan or start the work: only answer. This answer changes nothing by itself: do not say you will update the plan or the code. ' +
      (input.point === 'plan'
        ? 'If the user wants the plan changed, say briefly what you would change and tell them to press "Revise plan…" and write the change: you are then asked to plan again. '
        : input.point === 'pr'
          ? 'If the user wants the code changed, say briefly what you would change and tell them to press "Request changes…" and write the change: you are then asked to make it. '
          : '') +
      'Reply in plain text, as short as the question allows, in the language of the question.',
    `## Task\n${input.task}`,
    ...(input.plan ? [`## Plan\n${input.plan}`] : []),
    ...end,
    `## Question\n${input.question}`,
  ].join('\n\n');
}

/**
 * B-102 (D-174): the user asks the coordinator about one of its open proposals before deciding it. The coordinator answers in
 * plain text: no JSON, no new proposal, nothing changed.
 */
export function askProposalPrompt(input: { turn: number; question: string; epic: string; proposal: string; rationale?: string | null; children: string[]; others: string[] }): string {
  return [
    phaseMarker('ask', input.turn),
    'You are the coordinator of this epic. The user is deciding whether to approve one of your proposals (below) and has a question first. Answer it.',
    'Rules: this turn is read-only. Do not create, edit or delete any file and do not run commands. You may read files. ' +
      'Do not output JSON and do not make a new proposal here: only answer. This answer does not change the proposal. If the user wants it changed, describe the changed proposal briefly and tell them to press "Revise" on the proposal and say what to change: you are then asked to propose it again. ' +
      'Reply in plain text, as short as the question allows, in the language of the question.',
    `## Epic\n${input.epic}`,
    `## The proposal being asked about\n${input.proposal}${input.rationale ? `\nYour rationale: ${input.rationale}` : ''}`,
    ...(input.children.length ? [`## Sessions of the epic\n${input.children.join('\n')}`] : []),
    ...(input.others.length ? [`## Your other proposals\n${input.others.join('\n')}`] : []),
    `## Question\n${input.question}`,
  ].join('\n\n');
}
