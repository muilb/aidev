import type { Finding } from '../types.js';
import type { Decider, FindingResolution, SkillChoice, SkillOption } from '../decider/types.js';

export interface FakeDeciderOptions {
  /** Skill to choose; default: the first option (FallbackDecider-like). May throw to simulate a Decider failure. */
  chooseSkill?: (options: SkillOption[], taskDescription: string) => string;
  /** Default: every finding resolved — the FallbackDecider rule (D-05). May throw to simulate a Decider failure. */
  isResolved?: (finding: Finding) => boolean;
}

/** Deterministic Decider. With no options it behaves like FallbackDecider. */
export class FakeDecider implements Decider {
  readonly id = 'fake' as const;
  readonly resolutionCalls: Finding[] = [];
  readonly signals: (AbortSignal | undefined)[] = [];

  constructor(private readonly options: FakeDeciderOptions = {}) {}

  async chooseSkill(input: { taskDescription: string; options: SkillOption[]; signal?: AbortSignal }): Promise<SkillChoice> {
    this.signals.push(input.signal);
    const skill = this.options.chooseSkill?.(input.options, input.taskDescription) ?? input.options[0]?.name ?? '';
    return { skill, source: 'fallback' };
  }

  async isFindingResolved(input: {
    taskDescription: string;
    finding: Finding;
    diff: string;
    signal?: AbortSignal;
  }): Promise<FindingResolution> {
    this.resolutionCalls.push(input.finding);
    this.signals.push(input.signal);
    return { resolved: this.options.isResolved?.(input.finding) ?? true, source: 'fallback' };
  }
}
