/**
 * Decider contract (SPEC §6, D-05, D-12). Real implementations: decider/ (M6)
 * — JevDecider (with TYPESAFE_API_KEY) and FallbackDecider (default).
 */
import type { Finding } from '../types.js';

export interface SkillOption {
  name: string;
  description: string;
}

export interface SkillChoice {
  /** Name of the chosen skill (one of the options). */
  skill: string;
  /** 0..1 when the decision came from Jev; implementations fall back below 0.8. */
  confidence?: number;
  source: 'jev' | 'fallback';
}

export interface FlowOption {
  name: string;
  description: string;
}

export interface FlowChoice {
  /** Name of the chosen flow. */
  flow: string;
  confidence?: number;
  source: 'jev' | 'fallback';
}

export interface FindingResolution {
  resolved: boolean;
  confidence?: number;
  source: 'jev' | 'fallback';
}

export interface Decider {
  readonly id: 'jev' | 'fallback' | 'fake';
  /** Choose a skill for a task in Auto mode. Only called with a non-empty option list. */
  chooseSkill(input: { taskDescription: string; options: SkillOption[]; signal?: AbortSignal }): Promise<SkillChoice>;
  /**
   * Choose the flow of a task that did not name one (B-054). `defaultFlow` = the chosen skill's `defaultFlow`;
   * the fallback answer is that, else `standard`. May be called with an empty option list.
   */
  chooseFlow(input: { taskDescription: string; options: FlowOption[]; defaultFlow?: string; signal?: AbortSignal }): Promise<FlowChoice>;
  /**
   * Has this review finding been addressed by the current diff?
   * FallbackDecider answers `resolved: true` (D-05) so the flow proceeds to GPT review.
   */
  isFindingResolved(input: {
    taskDescription: string;
    finding: Finding;
    diff: string;
    signal?: AbortSignal;
  }): Promise<FindingResolution>;
}
