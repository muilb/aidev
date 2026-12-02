import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import {
  builtinFlowsDir,
  gateStepStage,
  globalFlowsDir,
  loadFlows,
  onFailTarget,
  parseFlow,
  parseFlowYaml,
  projectFlowsDir,
  type FlowStep,
  type GateStep,
} from '../../src/flows/index.js';

const STANDARD = join(builtinFlowsDir(), 'standard.yaml');

/** A small valid flow; tests mutate a copy. */
function base(): { name: string; description: string; review?: string; steps: Record<string, unknown>[] } {
  return {
    name: 'mini',
    description: 'test flow',
    steps: [
      { id: 'implement', kind: 'implement' },
      { id: 'checks', kind: 'gate', gates: ['quick'], on_fail: 'implement' },
      { id: 'review', kind: 'review', on_fail: 'implement' },
      { id: 'verdict', kind: 'gate', gates: ['verdict'], on_fail: 'implement' },
      { id: 'approve-pr', kind: 'approval', point: 'pr' },
      { id: 'pr', kind: 'pr' },
    ],
  };
}
/** `base()` for `review: none`: no review, no verdict gate (D-121c). */
function noReview(): ReturnType<typeof base> {
  const f = base();
  f.steps.splice(2, 2);
  f.review = 'none';
  return f;
}
const issues = (raw: unknown, opts = {}) => parseFlow(raw, 'f.yaml', opts).issues.map((i) => `${i.path}: ${i.message}`);

describe('standard.yaml', () => {
  it('parses and validates clean, mirroring SPEC §4', async () => {
    const r = parseFlowYaml(await readFile(STANDARD, 'utf8'), STANDARD);
    expect(r.issues).toEqual([]);
    const flow = r.flow!;
    expect(flow.name).toBe('standard');
    expect(flow.review).toBeUndefined();
    expect(flow.steps.map((s) => s.kind)).toEqual(['plan', 'gate', 'approval', 'implement', 'gate', 'gate', 'review', 'gate', 'gate', 'approval', 'pr']);
    const gates = flow.steps.filter((s): s is GateStep => s.kind === 'gate');
    expect(gates.map((g) => [g.id, gateStepStage(g), g.gates])).toEqual([
      ['plan-gate', 'plan', ['plan']],
      ['g1', 'g1', ['quick', 'integrity']],
      ['g2', 'g2', ['full']],
      ['verdict', 'g3', ['verdict']],
      ['diff-size', 'g4', ['diff-size']],
    ]);
    expect(flow.steps.map((s: FlowStep) => onFailTarget(s))).toEqual(['fail', 'fail', 'fail', 'fail', 'implement', 'implement', 'implement', 'implement', 'implement', 'fail', 'fail']);
  });
});

describe('flow shape', () => {
  it('accepts the mini flow and defaults gate stage to g1', () => {
    const r = parseFlow(base(), 'f.yaml');
    expect(r.issues).toEqual([]);
    expect(gateStepStage(r.flow!.steps[1] as GateStep)).toBe('g1');
  });

  it('accepts agent references and builtin gates', () => {
    const f = base();
    f.steps[0] = { id: 'implement', kind: 'implement', agent: 'builder', allow_write: ['docs/**'], prompt: 'docs only' };
    f.steps[1] = { id: 'checks', kind: 'gate', stage: 'g2', gates: ['quick', { name: 'scope', use: 'builtin/scope', with: { allow_write: ['docs/**'] } }], on_fail: 'implement' };
    expect(issues(f)).toEqual([]);
  });

  it('reports field-level shape errors', () => {
    const f = base();
    f.steps[0] = { id: 'Implement!', kind: 'implement', role: 'x' };
    f.steps[1] = { id: 'checks', kind: 'gate', stage: 'g3', gates: [] };
    f.steps.push({ id: 'x', kind: 'parallel' });
    f.steps.push({ id: 'ap', kind: 'approval', point: 'merge' });
    expect(issues({ ...f, extra: 1 })).toEqual([
      'extra: unknown field',
      'steps.0.id: id must be a slug: lowercase letters, digits, "-" or "_", starting with a letter or digit',
      'steps.0.role: unknown field',
      'steps.1.stage: stage must be "g1" or "g2"',
      'steps.1.gates: a gate step needs at least one gate',
      'steps.6.kind: kind must be one of plan, approval, implement, repro, fix, gate, review, pr',
      'steps.7.point: point must be "plan" or "pr"',
    ]);
  });

  it('rejects an unknown builtin gate', () => {
    const f = base();
    f.steps[1] = { id: 'checks', kind: 'gate', gates: [{ name: 'x', use: 'builtin/nope' }] };
    expect(issues(f).join()).toMatch(/steps\.1\.gates\.0\.use: unknown built-in gate "builtin\/nope"/);
  });

  it('reports YAML syntax errors', () => {
    expect(parseFlowYaml('steps: [', 'f.yaml').issues[0]!.message).toMatch(/^YAML syntax error/);
  });
});

describe('flow validation', () => {
  it('duplicate id', () => {
    const f = base();
    f.steps[2]!.id = 'checks';
    expect(issues(f)).toContain('steps.2.id: duplicate step id "checks" (already used by steps.1)');
  });

  it('on_fail to an unknown step', () => {
    const f = base();
    f.steps[1]!.on_fail = 'fix';
    expect(issues(f)).toEqual(['steps.1.on_fail: on_fail points to unknown step "fix" (use a step id or "fail")']);
  });

  it('on_fail pointing forward', () => {
    const f = base();
    f.steps[1]!.on_fail = 'review';
    expect(issues(f)).toEqual(['steps.1.on_fail: on_fail must point back to an earlier step; "review" is not before "checks"']);
  });

  it('on_fail loop without an implement step', () => {
    const f = base();
    f.steps[2]!.on_fail = 'checks';
    expect(issues(f)).toEqual(['steps.2.on_fail: the loop from "review" back to "checks" has no implement step, so it would repeat without changing anything']);
  });

  it('on_fail: fail is fine', () => {
    const f = base();
    f.steps[1]!.on_fail = 'fail';
    expect(issues(f)).toEqual([]);
  });

  it('pr without a gate after the last implement', () => {
    // the verdict gate counts as a gate, so this only bites for `review: none`
    const f = noReview();
    f.steps.splice(1, 1);
    expect(issues(f, { allowFlowsWithoutReview: true })).toEqual(['steps.2.kind: the pr step must come after at least one gate step following the last implement step']);
  });

  it('pr without a review', () => {
    const f = base();
    f.steps.splice(2, 2); // review and verdict
    expect(issues(f)).toEqual(['steps.3.kind: the pr step must come after a review step following the last implement step (or declare "review: none", D-121c)']);
  });

  it('pr must be last, unique, and present', () => {
    const f = base();
    f.steps.push({ id: 'after', kind: 'review' });
    expect(issues(f)).toContain('steps.5.kind: the pr step must be the last step');
    const g = base();
    g.steps.push({ id: 'pr2', kind: 'pr' });
    expect(issues(g)).toContain('steps.6.kind: a flow may have only one pr step');
    const h = base();
    h.steps.pop();
    expect(issues(h)).toEqual([
      'steps.4.point: an approval with point "pr" must come directly before the pr step',
      'steps: a flow must end with a pr step (no other final state yet, D-121b)',
    ]);
  });

  it('review: none is rejected unless allowed', () => {
    const f = noReview();
    expect(issues(f)).toEqual(['review: flows without a model review are disabled (Settings: allowFlowsWithoutReview; deviates from SPEC §1)']);
    expect(issues(f, { allowFlowsWithoutReview: true })).toEqual([]);
    // still needs a gate
    f.steps.splice(1, 1);
    expect(issues(f, { allowFlowsWithoutReview: true })).toEqual(['steps.2.kind: the pr step must come after at least one gate step following the last implement step']);
  });

  it('every review step needs a verdict gate after it, before the next implement step or the pr step', () => {
    const f = base();
    f.steps.splice(3, 1);
    expect(issues(f)).toEqual(['steps.2.kind: a review step must be followed by a gate step running the "verdict" gate (G3) before the next implement step or the pr step']);
    // a verdict after the next implement step does not count for the earlier review
    const g = base();
    g.steps.splice(3, 0, { id: 'fix', kind: 'implement' });
    expect(issues(g).filter((m) => m.startsWith('steps.2.kind'))).toHaveLength(1);
  });

  it('the pr step must come directly after an approval step with point "pr"', () => {
    const f = base();
    f.steps.splice(4, 1);
    expect(issues(f)).toEqual(['steps.4.kind: the pr step must come directly after an approval step with point "pr" (so the task\'s PR approval takes effect)']);
    const g = base();
    g.steps[4] = { id: 'extra', kind: 'gate', gates: ['quick'] }; // a gate instead of the approval
    expect(issues(g)).toEqual([expect.stringMatching(/^steps\.5\.kind: the pr step must come directly after an approval/)]);
  });

  it('review: none conflicts with a review step', () => {
    expect(issues({ ...base(), review: 'none' }, { allowFlowsWithoutReview: true })).toEqual(['review: "review: none" conflicts with the review step(s) of this flow']);
  });

  it('only one plan step, before implement, followed by the plan gate', () => {
    const f = base();
    f.steps.unshift({ id: 'plan', kind: 'plan' }, { id: 'plan-gate', kind: 'gate', gates: ['plan'] }, { id: 'plan2', kind: 'plan' }, { id: 'pg2', kind: 'gate', gates: ['plan'] });
    expect(issues(f)).toEqual(['steps.2.kind: a flow may have only one plan step']);
    const g = base();
    g.steps.unshift({ id: 'plan', kind: 'plan' });
    expect(issues(g)).toEqual(['steps.0: the plan step must be followed directly by a gate step running the "plan" gate (G_PLAN)']);
    const h = base();
    h.steps.splice(1, 0, { id: 'plan', kind: 'plan' }, { id: 'pg', kind: 'gate', gates: ['plan'] });
    expect(issues(h)).toEqual(['steps.1.kind: the plan step must come before every implement step']);
  });

  it('plan gate rules: alone, no stage, no loop', () => {
    const f = base();
    f.steps.unshift({ id: 'plan', kind: 'plan' }, { id: 'pg', kind: 'gate', stage: 'g1', gates: ['plan', 'quick'], on_fail: 'plan' });
    expect(issues(f)).toEqual([
      'steps.1.on_fail: the loop from "pg" back to "plan" has no implement step, so it would repeat without changing anything',
      'steps.1.gates: the "plan" gate must be the only gate of its step',
      'steps.1.stage: stage cannot be set on a "plan" gate step (it runs at plan)',
      'steps.1.on_fail: the "plan" gate cannot loop: on_fail must be "fail" (D-22)',
    ]);
  });

  it('verdict gate needs a review after the last implement', () => {
    const f = base();
    f.steps.splice(2, 0, { id: 'verdict0', kind: 'gate', gates: ['verdict'], on_fail: 'implement' });
    expect(issues(f)).toEqual(['steps.2.gates: the "verdict" gate (G3) needs a review step after the last implement step and before it']);
  });

  it('approval plan must follow the plan (and its gate)', () => {
    const ok = base();
    ok.steps.unshift({ id: 'plan', kind: 'plan' }, { id: 'pg', kind: 'gate', gates: ['plan'] }, { id: 'ap', kind: 'approval', point: 'plan' });
    expect(issues(ok)).toEqual([]);
    const bad = base();
    bad.steps.unshift({ id: 'plan', kind: 'plan' }, { id: 'pg', kind: 'gate', gates: ['plan'] });
    bad.steps.splice(3, 0, { id: 'ap', kind: 'approval', point: 'plan' });
    expect(issues(bad)).toEqual(['steps.3.point: an approval with point "plan" must come directly after the plan step (and its "plan" gate)']);
    const noPlan = base();
    noPlan.steps.unshift({ id: 'ap', kind: 'approval', point: 'plan' });
    expect(issues(noPlan)).toEqual(['steps.0.point: an approval with point "plan" must come directly after the plan step (and its "plan" gate)']);
  });

  it('approval pr must sit right before pr, once', () => {
    const f = base();
    f.steps.splice(2, 0, { id: 'ap', kind: 'approval', point: 'pr' });
    expect(issues(f)).toEqual([
      'steps.2.point: an approval with point "pr" must come directly before the pr step',
      'steps.5.point: only one approval step may use point "pr"',
    ]);
    const g = base();
    g.steps.splice(5, 0, { id: 'ap2', kind: 'approval', point: 'pr' });
    expect(issues(g)).toEqual([
      'steps.4.point: an approval with point "pr" must come directly before the pr step',
      'steps.5.point: only one approval step may use point "pr"',
    ]);
  });
});

describe('loadFlows', () => {
  let home: string;
  let repo: string;
  const env = () => ({ AIDEV_HOME: join(home, 'h') });
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'aidev-flows-'));
    repo = join(home, 'repo');
    await mkdir(projectFlowsDir(repo), { recursive: true });
    await mkdir(globalFlowsDir(env()), { recursive: true });
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });
  const flowYaml = (name: string, description: string) => stringify({ ...base(), name, description });

  it('built-in only: bugfix, docs, quick, standard (B-052, B-053)', async () => {
    const r = await loadFlows({ env: { AIDEV_HOME: join(home, 'missing') } });
    expect(r.errors).toEqual([]);
    expect(r.flows.map((f) => [f.name, f.source])).toEqual([['bugfix', 'builtin'], ['docs', 'builtin'], ['quick', 'builtin'], ['standard', 'builtin']]);
  });

  it('merges built-in, global and project; project wins by name', async () => {
    await writeFile(join(globalFlowsDir(env()), 'mini.yaml'), flowYaml('mini', 'global mini'));
    await writeFile(join(globalFlowsDir(env()), 'other.yml'), flowYaml('other', 'global other'));
    await writeFile(join(globalFlowsDir(env()), 'notes.txt'), 'ignored');
    await writeFile(join(projectFlowsDir(repo), 'mini.yaml'), flowYaml('mini', 'project mini'));
    await writeFile(join(projectFlowsDir(repo), 'standard.yaml'), flowYaml('standard', 'project standard'));
    const r = await loadFlows({ env: env(), repoPath: repo });
    expect(r.errors).toEqual([]);
    expect(r.flows.filter((f) => f.source !== 'builtin').map((f) => [f.name, f.source, f.description])).toEqual([
      ['mini', 'project', 'project mini'],
      ['other', 'global', 'global other'],
      ['standard', 'project', 'project standard'],
    ]);
    expect(r.flows.find((f) => f.name === 'mini')!.file).toBe(join(projectFlowsDir(repo), 'mini.yaml'));
    // without a repo, the global copy wins
    const g = await loadFlows({ env: env() });
    expect(g.flows.filter((f) => !['bugfix', 'docs', 'quick'].includes(f.name)).map((f) => [f.name, f.source])).toEqual([['mini', 'global'], ['other', 'global'], ['standard', 'builtin']]);
  });

  it('an invalid winning file is an error and the name is not served', async () => {
    await writeFile(join(projectFlowsDir(repo), 'standard.yaml'), 'name: standard\ndescription: x\nsteps: [{ id: a, kind: pr }]\n');
    await writeFile(join(projectFlowsDir(repo), 'renamed.yaml'), flowYaml('mini', 'name mismatch'));
    const r = await loadFlows({ env: env(), repoPath: repo });
    expect(r.flows.map((f) => f.name)).toEqual(['bugfix', 'docs', 'quick']); // the other built-ins (B-052)
    expect(r.errors.map((e) => [e.name, e.source, e.issues.map((i) => i.path)])).toEqual([
      ['renamed', 'project', ['name']],
      ['standard', 'project', ['steps.0.kind', 'steps.0.kind']], // implement-before-pr rule and approval-before-pr rule,
    ]);
  });

  it('review: none file is an error unless allowFlowsWithoutReview', async () => {
    const f = noReview();
    await writeFile(join(projectFlowsDir(repo), 'mini.yaml'), stringify(f));
    const off = await loadFlows({ env: env(), repoPath: repo });
    expect(off.errors.map((e) => [e.name, e.issues[0]!.path])).toEqual([['mini', 'review']]);
    const on = await loadFlows({ env: env(), repoPath: repo, allowFlowsWithoutReview: true });
    expect(on.errors).toEqual([]);
    expect(on.flows.find((x) => x.name === 'mini')?.review).toBe('none');
  });
});
