/* B-070: the roster of agents (`GET /api/agents`, D-119) next to the chosen flow of New session. Pure functions; the page only renders them. */
import type { FlowStepWire } from './flow';

/** The fields of a flow step these helpers read (a `FlowStepWire` or an editor's `FlowStepFull`). */
export type AgentStep = Pick<FlowStepWire, 'id' | 'kind' | 'agent' | 'agents' | 'merge'>;

/** One agent of `GET /api/agents` (a ResolvedAgent of core). */
export interface RosterAgent {
  name: string;
  provider: string;
  model?: string;
  effort?: string;
  access: 'read' | 'write';
  allow_write?: string[];
  prompt?: string;
  source: 'default' | 'global' | 'project';
}

/** What the page shows of one agent a step names; `agent` is undefined when the roster does not have it. */
export interface StepAgentView {
  name: string;
  agent?: RosterAgent;
  /** One line: "claude · claude-sonnet-5-5 · effort high · write (tests/**)". */
  summary: string;
  /** Problems the server would answer with 400 for this name (unknown agent, provider that cannot run the step). */
  issue?: string;
}

export interface StepAgentsView {
  stepId: string;
  kind: string;
  agents: StepAgentView[];
  /** Merge rule of a review step with several agents (default `all-pass`). */
  merge?: string;
}

export interface AgentWarning {
  /** `unknown` and `unsupported` make the server refuse the task; the rest only advise. */
  kind: 'unknown' | 'unsupported' | 'same_model' | 'same_provider';
  stepId: string;
  agent: string;
  message: string;
}

const WRITE_KINDS = ['implement', 'repro', 'fix'];
export const MERGE_LABEL: Record<string, string> = { 'all-pass': 'all must pass', 'any-critical-blocks': 'any critical finding blocks', majority: 'majority vote' };

/** "claude · claude-sonnet-5-5 · effort high · write (tests/**)" */
export function agentSummary(a: RosterAgent): string {
  const parts = [a.provider, a.model ?? 'default model'];
  if (a.effort) parts.push(`effort ${a.effort}`);
  parts.push(a.access === 'write' ? (a.allow_write?.length ? `write (${a.allow_write.join(', ')})` : 'write') : 'read-only');
  return parts.join(' · ');
}

/** Agent names a step names: `agent`, or each of a review step's `agents`. */
export function stepAgentNames(s: Pick<AgentStep, 'agent' | 'agents'>): string[] {
  return s.agent ? [s.agent] : (s.agents ?? []);
}

/** Does the server refuse this agent on this step? Mirrors core `flowAgentIssues` (unknown name, read-only provider on a writing step). */
function stepIssue(kind: string, name: string, agent: RosterAgent | undefined): string | undefined {
  if (!agent) return `unknown agent "${name}": the roster does not have it, so the server will refuse the session (400)`;
  if (agent.provider === 'copilot' && WRITE_KINDS.includes(kind)) return `${name} (copilot) is read-only and cannot run a ${kind} step`;
  if ((kind === 'plan' || WRITE_KINDS.includes(kind)) && agent.access === 'write' && agent.provider !== 'claude') return `${name} (${agent.provider}) cannot write: only claude can have access "write"`;
  return undefined;
}

/** The agents of every step that names one (steps without `agent`/`agents` run with the role's default and are left out). */
export function flowAgentsView(steps: readonly AgentStep[], roster: readonly RosterAgent[]): StepAgentsView[] {
  const by = new Map(roster.map((a) => [a.name, a]));
  return steps.flatMap((s) => {
    const names = stepAgentNames(s);
    if (names.length === 0) return [];
    return [
      {
        stepId: s.id,
        kind: s.kind,
        agents: names.map((name) => {
          const agent = by.get(name);
          const issue = stepIssue(s.kind, name, agent);
          return { name, ...(agent ? { agent } : {}), summary: agent ? agentSummary(agent) : 'not in the roster', ...(issue ? { issue } : {}) };
        }),
        ...(s.kind === 'review' && s.agents ? { merge: s.merge ?? 'all-pass' } : {}),
      },
    ];
  });
}

/**
 * Warnings for the chosen flow: unknown agents and unsupported steps (the server refuses), and cross-review hints — a reviewer that
 * is the same model (or only the same provider) as an agent writing code in the flow checks its own kind of mistakes (B-070).
 * Writing steps without `agent` count as the roster's `implementer`.
 */
export function flowAgentWarnings(steps: readonly AgentStep[], roster: readonly RosterAgent[]): AgentWarning[] {
  const by = new Map(roster.map((a) => [a.name, a]));
  const out: AgentWarning[] = [];
  const writers: { name: string; agent: RosterAgent }[] = [];
  for (const s of steps) {
    if (!WRITE_KINDS.includes(s.kind)) continue;
    const name = s.agent ?? 'implementer';
    const agent = by.get(name);
    if (agent && !writers.some((w) => w.name === name)) writers.push({ name, agent });
  }
  for (const s of steps) {
    for (const name of stepAgentNames(s)) {
      const agent = by.get(name);
      const issue = stepIssue(s.kind, name, agent);
      if (issue) {
        out.push({ kind: agent ? 'unsupported' : 'unknown', stepId: s.id, agent: name, message: `${s.id}: ${issue}` });
        continue;
      }
      if (s.kind !== 'review' || !agent) continue;
      for (const w of writers) {
        if (w.name === name || w.agent.provider !== agent.provider) continue;
        if (w.agent.model && agent.model && w.agent.model === agent.model) {
          out.push({ kind: 'same_model', stepId: s.id, agent: name, message: `${s.id}: reviewer ${name} uses the same model (${agent.model}) as ${w.name}, which writes code: a weaker cross-check` });
        } else if (!w.agent.model || !agent.model) {
          out.push({ kind: 'same_provider', stepId: s.id, agent: name, message: `${s.id}: reviewer ${name} and ${w.name}, which writes code, both run on ${agent.provider}: a weaker cross-check` });
        }
      }
    }
  }
  return out;
}

/** `agents` field of the roster response: tolerant of anything else (an error body gives []). */
export function rosterOf(body: unknown): RosterAgent[] {
  const list = (body as { agents?: unknown } | undefined)?.agents;
  return Array.isArray(list) ? list.filter((a): a is RosterAgent => !!a && typeof (a as RosterAgent).name === 'string' && typeof (a as RosterAgent).provider === 'string') : [];
}
