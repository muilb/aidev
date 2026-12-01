import type { Finding } from '../types.js';
import type { Decider, FindingResolution, SkillChoice, SkillOption } from './types.js';

const BUG_RE = /\b(bug|bugs|fix|fixes|fixed|error|errors|crash|crashes|exception|broken|regression|fail|fails|failing)\b/i;

/** Simple rules / safe defaults (SPEC §6, D-05). Never throws, never does I/O. */
export class FallbackDecider implements Decider {
  readonly id = 'fallback' as const;

  async chooseSkill(input: { taskDescription: string; options: SkillOption[] }): Promise<SkillChoice> {
    const { options, taskDescription } = input;
    const has = (name: string) => options.some((o) => o.name === name);
    let skill: string | undefined;
    if (BUG_RE.test(taskDescription) && has('fix-bug')) skill = 'fix-bug';
    else if (has('implement-feature')) skill = 'implement-feature';
    return { skill: skill ?? options[0]?.name ?? '', source: 'fallback' };
  }

  async isFindingResolved(_input: { taskDescription: string; finding: Finding; diff: string }): Promise<FindingResolution> {
    return { resolved: true, source: 'fallback' };
  }
}
