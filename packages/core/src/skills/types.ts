/**
 * Skill contract (SPEC §7, D-13). Real loader: skills/ (M6), reading
 * `~/.aidev/skills/<name>/skill.yaml`.
 */
import type { AgentProviderName } from '../agents/types.js';
import type { GateDefinition } from '../gates/types.js';

/** Agent selection a skill carries for one role (B-031). Every field is optional: an unset one falls through to Settings/env. */
export interface SkillAgent {
  provider?: AgentProviderName;
  model?: string;
  effort?: string;
}

export interface Skill {
  name: string;
  description: string;
  /** Prepended to the implementer prompt. */
  implementPrompt: string;
  /** Inserted into the reviewer prompt. */
  reviewCriteria: string;
  /** Run as additional `quick` gates in G1 (D-13). */
  extraGates: GateDefinition[];
  /** Only inserted into the implementer prompt (D-13). */
  outputFormat?: string;
  /** B-031: when the Decider should pick this skill; replaces `description` in the Decider's options. */
  whenToUse?: string;
  /** B-031: default agents of the skill; below the task's own choice, above Settings/env. The implementer is always claude (Q15). */
  agents?: { implementer?: SkillAgent; reviewer?: SkillAgent };
  /** B-031: round cap; below the task's own, above gates.yaml `loop.max_iterations` (D-23). */
  maxIterations?: number;
  /** B-031: default approvals; only used by `POST /api/tasks` when the body omits them and the skill was chosen explicitly. */
  approvals?: { plan?: boolean; pr?: boolean };
  /** B-031: stored only; enforced by B-035. */
  tools?: { bash?: boolean; writeAllow?: string[] };
}

export interface SkillRegistry {
  list(): Promise<Skill[]>;
  get(name: string): Promise<Skill | undefined>;
}
