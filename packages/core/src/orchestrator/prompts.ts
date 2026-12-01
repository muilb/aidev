import type { Finding } from '../types.js';
import type { Skill } from '../skills/types.js';
import { phaseMarker } from '../providers/phase.js';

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
  plan: string;
  iteration: number;
  skill?: Skill;
  findings: readonly Finding[];
}): string {
  const fixing = input.findings.length > 0;
  return [
    phaseMarker('implement', input.iteration),
    input.skill?.implementPrompt ?? '',
    `## Task\n${input.task}`,
    `## Plan\n${input.plan}`,
    fixing
      ? `## Fix these findings (round ${input.iteration})\n${formatFindings(input.findings)}\n\nAddress every finding. Do not weaken, skip or delete tests and do not edit .aidev/**.`
      : 'Implement the plan in the working directory. Do not weaken, skip or delete tests and do not edit .aidev/**.',
    input.skill?.outputFormat ? `## Output format\n${input.skill.outputFormat}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function reviewPrompt(input: { task: string; plan: string; iteration: number; diff: string; skill?: Skill }): string {
  return [
    phaseMarker('review', input.iteration),
    'You are a strict code reviewer. Review the diff below against the task and plan.',
    `## Task\n${input.task}`,
    `## Plan\n${input.plan}`,
    input.skill?.reviewCriteria ? `## Review criteria\n${input.skill.reviewCriteria}` : '',
    `## Diff\n\`\`\`diff\n${input.diff}\n\`\`\``,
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
