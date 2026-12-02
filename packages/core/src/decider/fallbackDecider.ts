import type { Finding } from '../types.js';
import type { Decider, FindingResolution, FindingSameness, FlowChoice, FlowOption, SkillChoice, SkillOption } from './types.js';

const BUG_RE = /\bfix\w*|\w*bug\w*|\bcrash\w*|\bregression\w*|\bbroken\b|\bexception\w*|\bfail\w*/i;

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

  async chooseFlow(input: { taskDescription: string; options: FlowOption[]; defaultFlow?: string }): Promise<FlowChoice> {
    return { flow: input.defaultFlow ?? 'standard', source: 'fallback' };
  }

  async isFindingResolved(_input: { taskDescription: string; finding: Finding; diff: string }): Promise<FindingResolution> {
    return { resolved: true, source: 'fallback' };
  }

  /** B-068: without Jev two differently worded findings stay two (nothing is hidden). */
  async isSameFinding(_input: { taskDescription: string; a: Finding; b: Finding }): Promise<FindingSameness> {
    return { same: false, source: 'fallback' };
  }
}
