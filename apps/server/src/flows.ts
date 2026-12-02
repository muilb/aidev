import { INTERNAL_GATES, gateStepStage, loadGatesConfig, onFailTarget, type FlowDefinition, type FlowIssue, type FlowLoadError, type LoadedFlow, type Skill } from '@aidev/core';

/** B-054: one step of `GET /api/flows`, reduced to what a picker or a stepper needs. */
export interface FlowStepSummary {
  id: string;
  kind: FlowDefinition['steps'][number]['kind'];
  /** Gate steps: the orchestrator stage (g1, g2, or the internal gate's own: plan, g3, g4). */
  stage?: string;
  /** Gate steps: gate names (an inline built-in is listed by its name). */
  gates?: string[];
  /** Gate and review steps: a step id or `fail`. */
  on_fail?: string;
  /** Approval steps. */
  point?: string;
  agent?: string;
}

export function summarizeSteps(flow: FlowDefinition): FlowStepSummary[] {
  return flow.steps.map((s) => ({
    id: s.id,
    kind: s.kind,
    ...(s.kind === 'gate' ? { stage: gateStepStage(s), gates: s.gates.map((g) => (typeof g === 'string' ? g : g.name)) } : {}),
    ...(s.kind === 'gate' || s.kind === 'review' ? { on_fail: onFailTarget(s) } : {}),
    ...(s.kind === 'approval' ? { point: s.point } : {}),
    ...((s.kind === 'plan' || s.kind === 'implement' || s.kind === 'review') && s.agent ? { agent: s.agent } : {}),
  }));
}

export function flowSummary(f: LoadedFlow) {
  return { name: f.name, description: f.description, source: f.source, steps: summarizeSteps(f) };
}

/** Flattened `{file, path, message}` of the invalid flow files (B-054). */
export function flowErrors(errors: FlowLoadError[]): FlowIssue[] {
  return errors.flatMap((e) => e.issues);
}

/**
 * B-054: gate names of `flow` that nothing defines. Known: `quick`/`full`, `integrity`, the internal gates, the names in the
 * repo's gates.yaml (working directory, D-102) and the `extraGates` of `skills` (the chosen skill, or every skill when the Decider
 * will choose). Inline built-ins carry their own name and are valid. Throws GatesConfigError on a bad gates.yaml.
 */
export async function unknownFlowGates(flow: FlowDefinition, repoPath: string, skills: Skill[]): Promise<FlowIssue[]> {
  const config = await loadGatesConfig(repoPath);
  const known = new Set<string>(['quick', 'full', 'integrity', ...Object.keys(INTERNAL_GATES)]);
  for (const g of [...config.quick, ...config.full]) known.add(g.name);
  for (const sk of skills) for (const g of sk.extraGates) known.add(g.name);
  const issues: FlowIssue[] = [];
  flow.steps.forEach((s, i) => {
    if (s.kind !== 'gate') return;
    s.gates.forEach((g, j) => {
      if (typeof g === 'string' && !known.has(g)) issues.push({ file: flow.name, path: `steps.${i}.gates.${j}`, message: `unknown gate "${g}" (not in gates.yaml, not built in)` });
    });
  });
  return issues;
}
