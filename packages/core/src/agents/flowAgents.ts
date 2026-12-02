/**
 * Agents of flow steps (B-066): the roster a task runs with and the check that every `agent` a flow names exists in it.
 */
import type { FlowDefinition, FlowIssue, StepKind } from '../flows/schema.js';
import { WRITE_STEP_KINDS } from '../flows/schema.js';
import { AgentsConfigError, loadAgents, parseAgentsYaml } from './loader.js';
import type { AgentConfig, AgentProviderName, ResolvedAgent } from './types.js';

/** The agent phase a step runs (D-26 marker): plan, implement (every writing step) or review. */
type StepPhase = 'plan' | 'implement' | 'review';
function stepPhase(kind: StepKind): StepPhase | undefined {
  if (kind === 'plan') return 'plan';
  if (kind === 'review') return 'review';
  return WRITE_STEP_KINDS.includes(kind) ? 'implement' : undefined;
}

/** Phases a provider refuses outright (B-069: copilot is read-only and refuses the implement phase before spawning). */
const UNSUPPORTED_PHASES: Partial<Record<AgentProviderName, readonly StepPhase[]>> = { copilot: ['implement'] };

/**
 * Agents the built-in flows name (`bugfix`: `@tester` writes the reproduction, `@builder` the fix), present in every roster
 * below the Settings defaults and the files (which override them by name). No model/effort/prompt: they run like the default
 * implementer (task > skill > Settings model, D-128) until a roster file says otherwise.
 */
export const FLOW_AGENT_DEFAULTS: Readonly<Record<string, AgentConfig>> = {
  tester: { provider: 'claude', access: 'write' },
  builder: { provider: 'claude', access: 'write' },
};

export interface LoadRosterOptions {
  env?: NodeJS.ProcessEnv;
  /** Roster from Settings (`implementer`, `reviewer`); overrides FLOW_AGENT_DEFAULTS. */
  defaults?: Record<string, AgentConfig>;
  /** Directory whose `.aidev/agents.yaml` is the project file (working directory or the task worktree). */
  repoPath?: string;
  /** Instead of `repoPath`: the project file's text (null = no file), e.g. as committed at the task's base (resume). */
  readProjectFile?: () => Promise<string | null>;
}

/** The roster of a task: FLOW_AGENT_DEFAULTS ∪ Settings defaults ∪ `~/.aidev/agents.yaml` ∪ the project file (D-119). */
export async function loadRoster(opts: LoadRosterOptions = {}): Promise<ResolvedAgent[]> {
  const defaults = { ...FLOW_AGENT_DEFAULTS, ...opts.defaults };
  const roster = await loadAgents({ ...(opts.env ? { env: opts.env } : {}), defaults, ...(opts.readProjectFile || !opts.repoPath ? {} : { repoPath: opts.repoPath }) });
  if (!opts.readProjectFile) return roster;
  const text = await opts.readProjectFile();
  if (text === null) return roster;
  const r = parseAgentsYaml(text, '.aidev/agents.yaml');
  if (r.issues.length > 0) throw new AgentsConfigError(r.issues);
  const byName = new Map(roster.map((a) => [a.name, a]));
  for (const [name, cfg] of Object.entries(r.agents)) byName.set(name, { name, ...cfg, source: 'project' });
  return [...byName.values()];
}

/** Does any step of `flow` name an agent? (Only then is the roster read.) */
export function flowUsesAgents(flow: FlowDefinition): boolean {
  return flow.steps.some((s) => ('agent' in s && s.agent !== undefined) || (s.kind === 'review' && s.agents !== undefined));
}

/** Agent names of one step with their field paths: `agent`, or (review, B-067) each of `agents`. */
function stepAgentNames(s: FlowDefinition['steps'][number], i: number): { name: string; path: string }[] {
  const out: { name: string; path: string }[] = [];
  if ('agent' in s && s.agent !== undefined) out.push({ name: s.agent, path: `steps.${i}.agent` });
  if (s.kind === 'review') s.agents?.forEach((name, j) => out.push({ name, path: `steps.${i}.agents.${j}` }));
  return out;
}

/**
 * Problems of the agents `flow` names against `roster`, caught when the task is created (400) and before the first agent turn
 * (`config_error`) instead of failing mid-run: an unknown name; an agent with `access: write` that is not Claude on a step the
 * implementer runs (plan or writing step; Q15: only Claude implements — a read agent there runs read-only and must change
 * nothing); a provider that refuses the step's phase (copilot cannot run a writing step).
 */
export function flowAgentIssues(flow: FlowDefinition, roster: readonly ResolvedAgent[], file: string): FlowIssue[] {
  const byName = new Map(roster.map((a) => [a.name, a]));
  const issues: FlowIssue[] = [];
  flow.steps.forEach((s, i) => stepAgentNames(s, i).forEach(({ name, path }) => {
    const agent = byName.get(name);
    if (!agent) {
      issues.push({ file, path, message: `unknown agent "${name}" (known: ${[...byName.keys()].sort().join(', ')})` });
      return;
    }
    const phase = stepPhase(s.kind);
    if (phase && UNSUPPORTED_PHASES[agent.provider]?.includes(phase)) {
      issues.push({ file, path, message: `agent "${name}" (${agent.provider}) cannot run a ${s.kind} step: ${agent.provider} does not support the ${phase} phase (read-only provider)` });
    } else if ((phase === 'plan' || phase === 'implement') && agent.access === 'write' && agent.provider !== 'claude') {
      issues.push({ file, path, message: `agent "${name}" (${agent.provider}) cannot write: only claude can have access "write" (Q15)` });
    }
  }));
  return issues;
}
