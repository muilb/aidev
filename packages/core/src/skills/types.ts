/**
 * Skill contract (SPEC §7, D-13). Real loader: skills/ (M6), reading
 * `~/.aidev/skills/<name>/skill.yaml`.
 */
import type { GateDefinition } from '../gates/types.js';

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
}

export interface SkillRegistry {
  list(): Promise<Skill[]>;
  get(name: string): Promise<Skill | undefined>;
}
