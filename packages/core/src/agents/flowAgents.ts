/**
 * Agents of flow steps (B-066): the roster a task runs with and the check that every `agent` a flow names exists in it.
 */
import type { FlowDefinition, FlowIssue } from '../flows/schema.js';
import { WRITE_STEP_KINDS } from '../flows/schema.js';
import { AgentsConfigError, loadAgents, parseAgentsYaml } from './loader.js';
import type { AgentConfig, ResolvedAgent } from './types.js';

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
  return flow.steps.some((s) => 'agent' in s && s.agent !== undefined);
}

/**
 * Problems of the agents `flow` names against `roster`: an unknown name, or a writing step whose agent may write but is not
 * Claude (Q15: only Claude implements; a read agent on a writing step runs read-only and must change nothing).
 */
export function flowAgentIssues(flow: FlowDefinition, roster: readonly ResolvedAgent[], file: string): FlowIssue[] {
  const byName = new Map(roster.map((a) => [a.name, a]));
  const issues: FlowIssue[] = [];
  flow.steps.forEach((s, i) => {
    const name = 'agent' in s ? s.agent : undefined;
    if (name === undefined) return;
    const agent = byName.get(name);
    const path = `steps.${i}.agent`;
    if (!agent) issues.push({ file, path, message: `unknown agent "${name}" (known: ${[...byName.keys()].sort().join(', ')})` });
    else if (WRITE_STEP_KINDS.includes(s.kind) && agent.access === 'write' && agent.provider !== 'claude') {
      issues.push({ file, path, message: `agent "${name}" (${agent.provider}) cannot write: only claude can have access "write" (Q15)` });
    }
  });
  return issues;
}
