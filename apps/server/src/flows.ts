import { mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { FLOW_SLUG_RE, INTERNAL_GATES, gateStepStage, globalFlowsDir, loadFlows, loadGatesConfig, onFailTarget, parseFlow, parseFlowYaml, reviewMerge, type FlowDefinition, type FlowIssue, type FlowLoadError, type LoadedFlow, type Skill } from '@aidev/core';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from './app.js';
import { HttpError, withLock, writeTextAtomic } from './skills.js';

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
  /** Review steps with several reviewers (B-067), and how their verdicts combine. */
  agents?: string[];
  merge?: string;
}

export function summarizeSteps(flow: FlowDefinition): FlowStepSummary[] {
  return flow.steps.map((s) => ({
    id: s.id,
    kind: s.kind,
    ...(s.kind === 'gate' ? { stage: gateStepStage(s), gates: s.gates.map((g) => (typeof g === 'string' ? g : g.name)) } : {}),
    ...(s.kind === 'gate' || s.kind === 'review' ? { on_fail: onFailTarget(s) } : {}),
    ...(s.kind === 'approval' ? { point: s.point } : {}),
    ...((s.kind === 'plan' || s.kind === 'implement' || s.kind === 'repro' || s.kind === 'fix' || s.kind === 'review') && s.agent ? { agent: s.agent } : {}),
    ...(s.kind === 'review' && s.agents ? { agents: [...s.agents], merge: reviewMerge(s) } : {}),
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

/**
 * B-056: the full definition of one flow, and saving a flow to `~/.aidev/flows` (global only; built-in and project flows are read-only).
 * `GET /api/flows/:name?projectId=` -> `{flow, source, yaml}`; `POST /api/flows` body `{yaml}` (text kept verbatim) or `{flow}` (an object,
 * written as JSON, which is YAML) -> 201 `{flow, source: 'global', yaml}`; name taken at global -> 409; invalid -> 400 `{error, issues}`.
 */
export function registerFlowRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { projects, settings } = ctx;
  const flowDir = globalFlowsDir(ctx.env);
  const taken = async (name: string) => {
    for (const ext of ['yaml', 'yml']) if (await stat(join(flowDir, `${name}.${ext}`)).then((s) => s.isFile(), () => false)) return true;
    return false;
  };
  const strip = ({ source: _s, file: _f, ...def }: LoadedFlow): FlowDefinition => def;

  app.get<{ Params: { name: string }; Querystring: { projectId?: string } }>('/api/flows/:name', async (req) => {
    const { projectId } = req.query;
    const project = projectId ? projects.get(projectId) : undefined;
    if (projectId && !project) throw new HttpError(404, 'project not found');
    const r = await loadFlows({ env: ctx.env, repoPath: project?.path, allowFlowsWithoutReview: settings.get().allowFlowsWithoutReview });
    const found = r.flows.find((f) => f.name === req.params.name);
    if (!found) throw new HttpError(404, 'flow not found');
    const yaml = await readFile(found.file, 'utf8').catch(() => '');
    return { flow: strip(found), source: found.source, yaml };
  });

  app.post('/api/flows', async (req, reply) => {
    const body = req.body;
    const b = body && typeof body === 'object' && !Array.isArray(body) ? (body as { yaml?: unknown; flow?: unknown }) : {};
    if ((typeof b.yaml === 'string') === (b.flow !== undefined)) throw new HttpError(400, 'send either {yaml} or {flow}');
    const opts = { allowFlowsWithoutReview: settings.get().allowFlowsWithoutReview };
    const r = typeof b.yaml === 'string' ? parseFlowYaml(b.yaml, 'flow', opts) : parseFlow(b.flow, 'flow', opts);
    if (!r.flow) throw new HttpError(400, 'invalid flow', { issues: r.issues });
    const flow = r.flow;
    if (!FLOW_SLUG_RE.test(flow.name)) throw new HttpError(400, 'invalid flow', { issues: [{ file: 'flow', path: 'name', message: 'name must be a slug' }] });
    const text = typeof b.yaml === 'string' ? (b.yaml.endsWith('\n') ? b.yaml : `${b.yaml}\n`) : `${JSON.stringify(flow, null, 2)}\n`;
    await withLock(`flow:${flow.name}`, async () => {
      if (await taken(flow.name)) throw new HttpError(409, `flow already exists: ${flow.name}`);
      await mkdir(flowDir, { recursive: true });
      await writeTextAtomic(flowDir, `${flow.name}.yaml`, text);
    });
    return reply.code(201).send({ flow, source: 'global', yaml: text });
  });
}
