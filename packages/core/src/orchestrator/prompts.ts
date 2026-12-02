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

export function implementPrompt(input: {
  task: string;
  /** Undefined: the flow has no plan step (B-052), so the prompt has no plan section. */
  plan: string | undefined;
  iteration: number;
  skill?: Skill;
  findings: readonly Finding[];
  /** Free-text guidance from the user, given with a resume (B-020); first round after the resume only. */
  note?: string;
  /** The flow step's own instructions (`prompt`, B-052). */
  stepPrompt?: string;
}): string {
  const fixing = input.findings.length > 0;
  const hasPlan = input.plan !== undefined;
  return [
    phaseMarker('implement', input.iteration),
    input.skill?.implementPrompt ?? '',
    `## Task\n${input.task}`,
    hasPlan ? `## Plan\n${input.plan}` : '',
    input.stepPrompt?.trim() ? `## Step instructions\n${input.stepPrompt.trim()}` : '',
    fixing
      ? `## Fix these findings (round ${input.iteration})\n${formatFindings(input.findings)}\n\nAddress every finding. Do not weaken, skip or delete tests and do not edit .aidev/**.`
      : `${hasPlan ? 'Implement the plan' : 'Implement the task'} in the working directory. Do not weaken, skip or delete tests and do not edit .aidev/**.`,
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
