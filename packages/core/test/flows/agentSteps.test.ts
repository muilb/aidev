import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgentsConfigError,
  FLOW_AGENT_DEFAULTS,
  FakeProvider,
  fakeScenario,
  flowAgentIssues,
  loadFlow,
  loadRoster,
  parseFlow,
  reviewJson,
  type FakeTurn,
  type FlowDefinition,
  type ResolvedAgent,
} from '../../src/index.js';
import { agentPrompt, implementScope } from '../../src/orchestrator/taskRunner.js';
import { createHarness, tempDir, type Harness } from '../helpers.js';

/** B-066: flow steps that name a roster agent; `access: read`, the agent's `allow_write`, and the repro lock of `bugfix`. */

let h: Harness | undefined;
let savedHome: string | undefined;
beforeEach(() => {
  savedHome = process.env.AIDEV_HOME;
});
afterEach(() => {
  h?.close();
  h = undefined;
  if (savedHome === undefined) delete process.env.AIDEV_HOME;
  else process.env.AIDEV_HOME = savedHome;
});

/** Harness whose `<aidev home>/agents.yaml` (the roster's global file) is `agentsYaml`. */
function harness(opts: Parameters<typeof createHarness>[0], agentsYaml?: string): Harness {
  h = createHarness(opts);
  process.env.AIDEV_HOME = h.home;
  if (agentsYaml !== undefined) writeFileSync(join(h.home, 'agents.yaml'), agentsYaml);
  return h;
}

/** `quick` with `agent` on its implement step (and optionally on its review step). */
async function quickWith(implementAgent: string | undefined, reviewAgent?: string): Promise<FlowDefinition> {
  const q = await loadFlow('quick');
  const steps = q.steps.map((s) => (s.kind === 'implement' && implementAgent ? { ...s, agent: implementAgent } : s.kind === 'review' && reviewAgent ? { ...s, agent: reviewAgent } : s));
  return { name: q.name, description: q.description, steps } as FlowDefinition;
}

const events = (x: Harness, taskId: string, type: string) => x.audit.list({ taskId }).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>);
const PASS: FakeTurn = { finalText: reviewJson('pass') };
const WRITE: FakeTurn = { files: { 'src/hello.txt': 'hello\n' }, finalText: 'done' };

describe('flow schema and roster (B-066)', () => {
  it('a step agent must be a slug; its existence is not the validator’s business', () => {
    const steps = (agent: string) => [{ id: 'impl', kind: 'implement', agent }];
    const paths = (agent: string) => parseFlow({ name: 'x', description: 'x', steps: steps(agent) }, 'x.yaml').issues.map((i) => i.path);
    expect(paths('Bad Name')).toContain('steps.0.agent');
    expect(paths('@tester')).toContain('steps.0.agent');
    expect(paths('nobody-knows-me')).not.toContain('steps.0.agent');
  });

  it('flowAgentIssues: unknown names, and a writing agent that is not Claude on a writing step (Q15)', async () => {
    const roster: ResolvedAgent[] = [
      { name: 'tester', provider: 'claude', access: 'write', source: 'default' },
      { name: 'auditor', provider: 'codex', access: 'read', source: 'global' },
      { name: 'rogue', provider: 'codex', access: 'write', source: 'global' }, // the loader refuses this; checked again here
    ];
    const flow = (await quickWith('ghost', 'auditor'))!;
    expect(flowAgentIssues(flow, roster, 'quick')).toEqual([{ file: 'quick', path: 'steps.0.agent', message: expect.stringContaining('unknown agent "ghost"') }]);
    expect(flowAgentIssues(await quickWith('auditor'), roster, 'q')).toEqual([]); // a read agent may run a writing step (read-only)
    expect(flowAgentIssues(await quickWith('rogue'), roster, 'q')[0]!.message).toContain('only claude');
    expect(flowAgentIssues(await quickWith(undefined, 'rogue'), roster, 'q')).toEqual([]); // reviewing is read-only anyway
  });

  it('flowAgentIssues: a non-Claude writing agent on a plan step, and a provider that refuses the step phase (copilot on a writing step)', async () => {
    const roster: ResolvedAgent[] = [
      { name: 'rogue', provider: 'codex', access: 'write', source: 'global' },
      { name: 'pilot', provider: 'copilot', access: 'read', source: 'global' },
      { name: 'auditor', provider: 'codex', access: 'read', source: 'global' },
    ];
    const std = await loadFlow('standard');
    const withPlan = (agent: string) => ({ ...std, steps: std.steps.map((s) => (s.kind === 'plan' ? { ...s, agent } : s)) }) as FlowDefinition;
    expect(flowAgentIssues(withPlan('rogue'), roster, 's')).toEqual([{ file: 's', path: 'steps.0.agent', message: expect.stringContaining('only claude') }]);
    expect(flowAgentIssues(withPlan('auditor'), roster, 's')).toEqual([]); // a read agent plans read-only
    expect(flowAgentIssues(withPlan('pilot'), roster, 's')).toEqual([]); // copilot runs the plan phase
    const onImplement = flowAgentIssues(await quickWith('pilot'), roster, 'q');
    expect(onImplement).toEqual([{ file: 'q', path: 'steps.0.agent', message: expect.stringContaining('does not support the implement phase') }]);
    expect(flowAgentIssues(await quickWith(undefined, 'pilot'), roster, 'q')).toEqual([]); // copilot reviews
  });

  it('loadRoster: built-in flow agents < Settings defaults < global file < project file (working dir or base text)', async () => {
    const home = tempDir();
    const repo = tempDir();
    writeFileSync(join(home, 'agents.yaml'), 'agents:\n  tester: { provider: claude, access: write, model: g-model }\n  auditor: { provider: codex, access: read }\n');
    mkdirSync(join(repo, '.aidev'));
    writeFileSync(join(repo, '.aidev', 'agents.yaml'), 'agents:\n  tester: { provider: claude, access: write, model: p-model }\n');
    const env = { AIDEV_HOME: home };
    const byName = (r: ResolvedAgent[]) => Object.fromEntries(r.map((a) => [a.name, a]));
    const noFiles = byName(await loadRoster({ env: { AIDEV_HOME: tempDir() }, defaults: { implementer: { provider: 'claude', access: 'write' } } }));
    expect(Object.keys(noFiles).sort()).toEqual(['builder', 'implementer', 'tester']);
    expect(noFiles.builder).toEqual({ name: 'builder', ...FLOW_AGENT_DEFAULTS.builder, source: 'default' });
    expect(byName(await loadRoster({ env })).tester).toMatchObject({ model: 'g-model', source: 'global' });
    expect(byName(await loadRoster({ env, repoPath: repo })).tester).toMatchObject({ model: 'p-model', source: 'project' });
    // Base text instead of the working directory (resume): the working-dir file is not read.
    const atBase = byName(await loadRoster({ env, repoPath: repo, readProjectFile: async () => 'agents:\n  tester: { provider: claude, access: write, model: base-model }\n' }));
    expect(atBase.tester).toMatchObject({ model: 'base-model', source: 'project' });
    expect(byName(await loadRoster({ env, readProjectFile: async () => null })).tester).toMatchObject({ model: 'g-model' });
    await expect(loadRoster({ env, readProjectFile: async () => 'agents:\n  tester: { provider: gemini, access: write }\n' })).rejects.toBeInstanceOf(AgentsConfigError);
  });

  it('implementScope: read = nothing writable and no shell; the agent’s allow_write is a third list', () => {
    expect(implementScope(undefined, ['docs/**'], { access: 'read' })).toEqual({ writeScopes: [[]], bash: false });
    expect(implementScope({ tools: { writeAllow: ['src/**'] } }, ['src/a/**'], { access: 'write', allow_write: ['src/a/x.ts'] })).toEqual({ writeScopes: [['src/**'], ['src/a/**'], ['src/a/x.ts']] });
    expect(implementScope(undefined, undefined, { access: 'write' })).toEqual({});
  });

  it('agentPrompt: the agent prompt goes last; a read agent on a writing step is told it is read-only', () => {
    const p = agentPrompt('<!-- aidev:phase=implement iteration=1 -->\nbody', 'implement', { name: 'auditor', access: 'read', prompt: ' Be terse. ' });
    expect(p.startsWith('<!-- aidev:phase=implement iteration=1 -->')).toBe(true);
    expect(p).toMatch(/## Read-only agent[\s\S]*## Agent "auditor"\nBe terse\.$/);
    expect(agentPrompt('x', 'review', { name: 'r', access: 'read' })).toBe('x');
  });
});

describe('flow steps with agents through the orchestrator (B-066)', () => {
  it('an `access: read` agent that changes a file fails its step: changes discarded, nothing committed, read-only scope passed', async () => {
    const x = harness({ provider: { phases: { implement: WRITE, review: PASS } } }, 'agents:\n  auditor: { provider: claude, access: read }\n');
    const task = await x.run({ flowDef: JSON.stringify(await quickWith('auditor')) });
    // The same finding twice in a row → stuck (D-09); never reviewed.
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'stuck', iteration: 2 });
    const guard = events(x, task.id, 'step_guard_failed');
    expect(guard).toHaveLength(2);
    expect(guard[0]).toMatchObject({ step: 'implement', agent: 'auditor', guard: 'read_only', findings: [expect.objectContaining({ file: 'src/hello.txt' })] });
    expect(x.workspace.restores.map((r) => r.discarded)).toContainEqual(['src/hello.txt']);
    expect(x.workspace.commits).toHaveLength(0);
    const call = x.implementer.calls.find((c) => c.phase === 'implement')!;
    expect(call).toMatchObject({ writeScopes: [[]], bash: false });
    expect(call.prompt).toContain('## Read-only agent');
    expect(events(x, task.id, 'agent_prompt')[0]).toMatchObject({ agent: 'auditor', writeScopes: [[]], bash: false });
  });

  it('an `access: read` agent on a review step that changes a file fails the review step (follows its on_fail)', async () => {
    const x = harness({ provider: { phases: { implement: WRITE, review: { files: { 'notes.md': 'x\n' }, finalText: reviewJson('pass') } } } }, 'agents:\n  auditor: { provider: claude, access: read }\n');
    const task = await x.run({ flowDef: JSON.stringify(await quickWith(undefined, 'auditor')), maxIterations: 1 });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'max_iterations' });
    expect(events(x, task.id, 'step_guard_failed')).toEqual([expect.objectContaining({ step: 'review', agent: 'auditor', guard: 'read_only', findings: [expect.objectContaining({ file: 'notes.md' })] })]);
    expect(x.states(task.id)).not.toContain('G3');
  });

  it('a writing agent’s allow_write goes to G0 and is checked after the turn: a file outside fails the step', async () => {
    const x = harness({ provider: { phases: { implement: WRITE, review: PASS } } }, "agents:\n  docs-writer: { provider: claude, access: write, allow_write: ['docs/**'] }\n");
    const task = await x.run({ flowDef: JSON.stringify(await quickWith('docs-writer')), maxIterations: 1 });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'max_iterations' });
    expect(events(x, task.id, 'step_guard_failed')[0]).toMatchObject({ guard: 'agent_scope', findings: [expect.objectContaining({ file: 'src/hello.txt', message: expect.stringContaining('docs/**') })] });
    expect(x.implementer.calls.find((c) => c.phase === 'implement')!.writeScopes).toEqual([['docs/**']]);
  });

  it('an unknown agent ends the task FAILED config_error before any agent turn', async () => {
    const x = harness({ provider: fakeScenario('pass') });
    const task = await x.run({ flowDef: JSON.stringify(await quickWith('ghost')) });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'config_error' });
    expect(task.endDetail).toContain('unknown agent "ghost"');
    expect(x.implementer.calls).toHaveLength(0);
  });

  it('an invalid agents.yaml ends a flow with agents config_error; a flow without agents never reads it', async () => {
    const x = harness({ provider: fakeScenario('pass') }, 'agents:\n  tester: { provider: gemini, access: write }\n');
    expect(await x.run({ flowDef: JSON.stringify(await quickWith('tester')) })).toMatchObject({ state: 'FAILED', endReason: 'config_error' });
    expect(await x.run({ flowDef: JSON.stringify(await quickWith(undefined)) })).toMatchObject({ state: 'PR_CREATED' });
  });

  it('model/effort: the agent’s own values win over the task’s; unset ones fall back to the task (same provider); prompt appended', async () => {
    const x = harness(
      { provider: { phases: { implement: WRITE, review: PASS } } },
      'agents:\n  fast: { provider: claude, access: write, model: m-agent, effort: high, prompt: Keep it short. }\n  plain: { provider: claude, access: write }\n',
    );
    const a = await x.run({ flowDef: JSON.stringify(await quickWith('fast')), implementerModel: 'm-task', implementerEffort: 'low' });
    expect(a.state).toBe('PR_CREATED');
    const impl = x.implementer.calls.filter((c) => c.phase === 'implement');
    expect(impl[0]).toMatchObject({ model: 'm-agent', effort: 'high' });
    expect(impl[0]!.prompt).toMatch(/## Agent "fast"\nKeep it short\.$/);
    // The review step names no agent: the task's reviewer chain as before (no model set here).
    expect(x.implementer.calls.find((c) => c.phase === 'review')!.model).toBeUndefined();
    const b = await x.run({ flowDef: JSON.stringify(await quickWith('plain')), implementerModel: 'm-task' });
    expect(b.state).toBe('PR_CREATED');
    expect(x.implementer.calls.filter((c) => c.phase === 'implement').at(-1)).toMatchObject({ model: 'm-task' });
  });

  it('resolver: a read-only codex agent on a writing step is resolved among the reviewers; a review agent by its provider', async () => {
    const asked: string[] = [];
    const impl = new FakeProvider({ phases: { implement: { finalText: 'looked' }, review: PASS } });
    const x = harness(
      {
        provider: { phases: { implement: WRITE, review: PASS } },
        resolveProvider: (role, id) => {
          asked.push(`${role}:${id ?? '-'}`);
          return role === 'reviewer' && id === 'codex' ? impl : x.implementer;
        },
      },
      'agents:\n  auditor: { provider: codex, access: read }\n',
    );
    // Implement (writes) → review by the codex agent → PR.
    const task = await x.run({ flowDef: JSON.stringify(await quickWith(undefined, 'auditor')) });
    expect(task.state).toBe('PR_CREATED');
    expect(asked).toContain('reviewer:codex');
    expect(events(x, task.id, 'review')[0]).toMatchObject({ providerId: 'fake' });
    expect(impl.calls.map((c) => c.phase)).toEqual(['review']);
    // A read-only codex agent on the implement step: looked up as a reviewer, runs read-only, changes nothing → "no changes".
    asked.length = 0;
    const t2 = await x.run({ flowDef: JSON.stringify(await quickWith('auditor')), maxIterations: 1 });
    expect(asked).toContain('reviewer:codex');
    expect(t2).toMatchObject({ state: 'FAILED', endReason: 'max_iterations' });
    expect(events(x, t2.id, 'step_guard_failed')).toHaveLength(0);
  });
});

describe('roster agent providers are resolved per role (B-066 review)', () => {
  it('the same agent on an implement and a review step is resolved once as implementer and once as reviewer', async () => {
    const asked: string[] = [];
    const reviewerProvider = new FakeProvider({ phases: { review: PASS } });
    const x = harness(
      {
        provider: { phases: { implement: WRITE, review: PASS } },
        resolveProvider: (role, id) => {
          asked.push(`${role}:${id ?? '-'}`);
          return role === 'reviewer' ? reviewerProvider : x.implementer;
        },
      },
      'agents:\n  dual: { provider: claude, access: write }\n',
    );
    const task = await x.run({ flowDef: JSON.stringify(await quickWith('dual', 'dual')) });
    expect(task.state).toBe('PR_CREATED');
    expect(asked).toContain('implementer:claude');
    expect(asked).toContain('reviewer:claude');
    expect(reviewerProvider.calls.map((c) => c.phase)).toEqual(['review']);
    expect(x.implementer.calls.map((c) => c.phase)).toEqual(['implement']);
  });
});

describe('bugfix: @tester / @builder and the repro lock (B-066)', () => {
  /** repro writes the failing test; the first `fix` turn also rewrites the test, the second only fixes the code. */
  const script = () => {
    let fixes = 0;
    return (call: { phase?: string; prompt: string }): FakeTurn => {
      if (call.phase === 'review') return PASS;
      if (call.prompt.includes('## Reproduce the bug')) return { files: { 'test/greeting.test.cjs': 'red\n' }, finalText: 'repro' };
      fixes++;
      return fixes === 1 ? { files: { 'test/greeting.test.cjs': 'green\n', 'src/greeting.txt': 'hello\n' } } : { files: { 'src/greeting.txt': 'hello\n' } };
    };
  };

  it('the builder changing the tester’s test fails the fix step (changes discarded), the next honest round passes', async () => {
    const x = harness({ provider: { script: script() } });
    const task = await x.run({ flow: 'bugfix', description: 'greeting missing' });
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 3 });
    const prompts = events(x, task.id, 'agent_prompt').filter((p) => p.phase === 'implement');
    expect(prompts.map((p) => p.agent)).toEqual(['tester', 'builder', 'builder']);
    const [lock] = events(x, task.id, 'repro_files_locked');
    expect(lock).toMatchObject({ iteration: 1, files: ['test/greeting.test.cjs'], hashes: { 'test/greeting.test.cjs': expect.any(String) } });
    const guard = events(x, task.id, 'step_guard_failed');
    expect(guard).toEqual([expect.objectContaining({ step: 'fix', agent: 'builder', guard: 'repro_lock', iteration: 2, findings: [expect.objectContaining({ file: 'test/greeting.test.cjs' })] })]);
    // The guard's finding reaches the next fix round.
    expect(prompts[2]!.prompt).toContain('is locked');
    expect(readFileSync(join(task.worktreePath!, 'test', 'greeting.test.cjs'), 'utf8')).toBe('red\n');
  });
});
