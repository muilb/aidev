import type { Finding } from '../types.js';
import type { Decider, FindingResolution, FindingSameness, FlowChoice, FlowOption, SkillChoice, SkillOption } from '../decider/types.js';

export interface FakeDeciderOptions {
  /** Skill to choose; default: the first option (FallbackDecider-like). May throw to simulate a Decider failure. */
  chooseSkill?: (options: SkillOption[], taskDescription: string) => string;
  /** Flow to choose; default: `defaultFlow` or `standard` (FallbackDecider-like). May throw to simulate a Decider failure. */
  chooseFlow?: (options: FlowOption[], taskDescription: string, defaultFlow?: string) => string;
  /** Default: every finding resolved — the FallbackDecider rule (D-05). May throw to simulate a Decider failure. */
  isResolved?: (finding: Finding) => boolean;
  /** B-068: default `same: false` (FallbackDecider). Return a FindingSameness to answer like Jev. May throw. */
  isSame?: (a: Finding, b: Finding) => boolean | FindingSameness;
}

/** Deterministic Decider. With no options it behaves like FallbackDecider. */
export class FakeDecider implements Decider {
  readonly id = 'fake' as const;
  readonly resolutionCalls: Finding[] = [];
  readonly sameCalls: { a: Finding; b: Finding }[] = [];
  readonly flowCalls: { options: FlowOption[]; defaultFlow?: string; signal?: AbortSignal }[] = [];
  readonly signals: (AbortSignal | undefined)[] = [];

  constructor(private readonly options: FakeDeciderOptions = {}) {}

  async chooseSkill(input: { taskDescription: string; options: SkillOption[]; signal?: AbortSignal }): Promise<SkillChoice> {
    this.signals.push(input.signal);
    const skill = this.options.chooseSkill?.(input.options, input.taskDescription) ?? input.options[0]?.name ?? '';
    return { skill, source: 'fallback' };
  }

  async chooseFlow(input: { taskDescription: string; options: FlowOption[]; defaultFlow?: string; signal?: AbortSignal }): Promise<FlowChoice> {
    // Not in `signals`: that list counts chooseSkill/isFindingResolved calls (D-40 test).
    this.flowCalls.push({ options: input.options, signal: input.signal, ...(input.defaultFlow ? { defaultFlow: input.defaultFlow } : {}) });
    const flow = this.options.chooseFlow?.(input.options, input.taskDescription, input.defaultFlow) ?? input.defaultFlow ?? 'standard';
    return { flow, source: 'fallback' };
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

  async isSameFinding(input: { taskDescription: string; a: Finding; b: Finding; signal?: AbortSignal }): Promise<FindingSameness> {
    this.sameCalls.push({ a: input.a, b: input.b });
    const r = this.options.isSame?.(input.a, input.b) ?? false;
    return typeof r === 'boolean' ? { same: r, source: 'fallback' } : r;
  }
}
