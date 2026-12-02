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

/** B-032: where the definition came from; a project skill (`<repo>/.aidev/skills`) wins over a global one (`~/.aidev/skills`) of the same name. */
export type SkillSource = 'global' | 'project';
/**
 * B-032: `built-in` = seeded from the package and not edited since (D-34: only a label, the file is the user's);
 * `draft` = the YAML has `draft: true`; everything else is `custom`.
 */
export type SkillKind = 'built-in' | 'custom' | 'draft';

export interface Skill {
  name: string;
  /** Always set by FileSkillRegistry; optional so in-memory skills (tests, fakes) need not say. */
  source?: SkillSource;
  kind?: SkillKind;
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
  /** B-072: token cap (input + output) for a task using this skill; below the task's own, above the Settings default. */
  budgetCap?: number;
  /** B-031: default approvals; only used by `POST /api/tasks` when the body omits them and the skill was chosen explicitly. */
  approvals?: { plan?: boolean; pr?: boolean };
  /** B-054: flow the Decider falls back to for this skill (a slug; existence is checked when the task runs). */
  defaultFlow?: string;
  /** B-031: stored only; enforced by B-035. */
  tools?: { bash?: boolean; writeAllow?: string[] };
}

export interface SkillRegistry {
  /** `projectPath`: a repo root or a task worktree whose `.aidev/skills` is merged over the global skills (B-032). */
  list(projectPath?: string): Promise<Skill[]>;
  get(name: string, projectPath?: string): Promise<Skill | undefined>;
}
