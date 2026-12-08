/**
 * Core-level composition: Orchestrator + real ScriptGateRunner + real GitWorkspace + FakeProvider
 * on a temp git repo (with a bare "remote"). No real agents, no network.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  AuditLog,
  FakeDecider,
  fakeScenario,
  FakeProvider,
  GitWorkspace,
  InMemorySkillRegistry,
  Orchestrator,
  ProjectStore,
  ScriptGateRunner,
  TaskDepStore,
  TaskStore,
  openDatabase,
  reviewJson,
  type Db,
  type FakeProviderOptions,
  type FakeTurn,
  type GhClient,
  type OrchestratorEvent,
  type Skill,
} from '../src/index.js';
import { taskResumeFlowShape } from '../src/orchestrator/taskRunner.js';
import { tempDir } from './helpers.js';

const dirs: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const saved = { g: process.env.GIT_CONFIG_GLOBAL, n: process.env.GIT_CONFIG_NOSYSTEM };
let cfgDir: string;
beforeAll(() => {
  cfgDir = tempDir('aidev-int-cfg-');
  writeFileSync(join(cfgDir, 'gitconfig'), '');
  process.env.GIT_CONFIG_GLOBAL = join(cfgDir, 'gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
});
afterAll(() => {
  if (saved.g === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = saved.g;
  if (saved.n === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = saved.n;
  rmSync(cfgDir, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const noGh: GhClient = { available: async () => false, createPullRequest: async () => 'unused' };

const SCRIPTS: Record<string, string> = {
  // Writes typical gate artifacts: an untracked (not ignored) file and a rewritten tracked file.
  'gates/artifact.mjs': `import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('coverage', { recursive: true });
writeFileSync('coverage/lcov.info', 'TN:\\n');
writeFileSync('README.md', 'rewritten by a formatter\\n');
`,
  'gates/check.mjs': `import { existsSync, readFileSync } from 'node:fs';
const [file, expected] = process.argv.slice(2);
const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
if (text.includes(expected)) { console.log(JSON.stringify({ gate: 'check', status: 'pass', summary: 'ok', findings: [] })); process.exit(0); }
console.log(JSON.stringify({ gate: 'check', status: 'fail', summary: 'value wrong', findings: [{ file, line: 1, severity: 'major', message: 'expected ' + expected }] }));
process.exit(1);
`,
  'gates/extra.mjs': `process.exit(0);\n`,
  // A quick "build" whose (unignored) output a full "test" needs.
  'gates/build.mjs': `import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('build', { recursive: true });
writeFileSync('build/out.js', 'built\\n');
`,
  'gates/needs-build.mjs': `import { existsSync } from 'node:fs';
if (existsSync('build/out.js')) process.exit(0);
console.log(JSON.stringify({ gate: 'test', status: 'fail', summary: 'build/out.js missing', findings: [{ file: 'build/out.js', line: 0, severity: 'major', message: 'build output missing' }] }));
process.exit(1);
`,
  'gates/exit.mjs': `process.exit(Number(process.argv[2]));\n`,
  'gates/sleep.mjs': `import { writeFileSync } from 'node:fs';
writeFileSync(process.env.PID_FILE, String(process.pid));
setInterval(() => {}, 1000);
`,
};

function setup(gatesYaml: string, provider: FakeProviderOptions, skills: Skill[] = []) {
  const home = tempDir('aidev-int-home-');
  const repo = tempDir('aidev-int-repo-');
  const bare = tempDir('aidev-int-bare-');
  dirs.push(home, repo, bare);
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.name', 'T');
  sh(repo, 'config', 'user.email', 't@example.com');
  const files: Record<string, string> = { 'README.md': 'original readme\n', '.gitignore': 'node_modules/\n', '.aidev/gates.yaml': gatesYaml, ...SCRIPTS };
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, p)), { recursive: true });
    writeFileSync(join(repo, p), c);
  }
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'init');
  sh(bare, 'init', '-q', '--bare');
  sh(repo, 'remote', 'add', 'origin', 'git@github.com:acme/demo.git');
  sh(repo, 'config', `url.${bare}.insteadOf`, 'git@github.com:acme/demo.git');
  sh(repo, 'push', '-q', 'origin', 'main');

  const pidFile = join(home, 'gate.pid');
  const db = openDatabase({ path: join(home, 'aidev.db') });
  dbs.push(db);
  const tasks = new TaskStore(db);
  const projects = new ProjectStore(db);
  const audit = new AuditLog(db);
  const fake = new FakeProvider(provider);
  const deps = {
    tasks,
    projects,
    audit,
    implementer: fake,
    reviewer: fake,
    gates: new ScriptGateRunner({ env: { ...process.env, PID_FILE: pidFile }, defaultTimeoutSec: 60 }),
    workspace: new GitWorkspace({ home, gh: noGh }),
    decider: new FakeDecider(),
    skills: new InMemorySkillRegistry(skills),
    taskDeps: new TaskDepStore(db),
  };
  const orchestrator = new Orchestrator(deps, { agentTimeoutMs: 30_000 });
  const events: OrchestratorEvent[] = [];
  orchestrator.subscribe((e) => events.push(e));
  const project = projects.create({ name: 'demo', path: repo });
  return { home, repo, bare, pidFile, db, tasks, audit, deps, orchestrator, events, project };
}

function ofType<T extends OrchestratorEvent['type']>(events: OrchestratorEvent[], type: T) {
  return events.filter((e) => e.type === type) as Extract<OrchestratorEvent, { type: T }>[];
}

async function waitFor(cond: () => boolean, ms = 15_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const PLAN = { finalText: '1. write hello.txt' };
const PASS = { finalText: reviewJson('pass') };

describe('integration: Orchestrator + ScriptGateRunner + GitWorkspace', () => {
  it('fix loop with real gates reaches PR_CREATED; gate artifacts never reach the diff, branch or push (D-85)', async () => {
    const yaml = `gates:
  quick: [{ name: artifact, run: "node gates/artifact.mjs", timeout: 30 }]
  full: [{ name: check, run: "node gates/check.mjs hello.txt hello", timeout: 30 }]
loop: { max_iterations: 3 }
`;
    const skill: Skill = {
      name: 'implement-feature',
      description: 'features',
      implementPrompt: 'Implement it.',
      reviewCriteria: 'Correct.',
      extraGates: [{ name: 'extra', run: 'node gates/extra.mjs', timeout: 30 }],
    };
    const env = setup(yaml, { phases: { plan: PLAN, implement: [{ files: { 'hello.txt': 'helo\n' } }, { files: { 'hello.txt': 'hello\n' } }], review: PASS } }, [skill]);
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello', skill: 'implement-feature' });
    await env.orchestrator.whenIdle();
    const task = env.tasks.get(t.id)!;
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 2, prKind: 'compare' });
    expect(task.prUrl).toBe(`https://github.com/acme/demo/compare/main...aidev/${t.id}?expand=1`);

    const g1 = ofType(env.events, 'gate_results').filter((e) => e.stage === 'g1');
    expect(g1[0]!.results.map((r) => r.gate)).toEqual(['integrity', 'artifact', 'extra']);
    expect(g1.every((e) => e.results.every((r) => r.status === 'pass'))).toBe(true);

    // Discarded artifacts are audited; the diff only ever contains the agent's file.
    const restored = ofType(env.events, 'workspace_restored');
    expect(restored.length).toBeGreaterThan(0);
    expect(restored[0]!.discarded).toEqual(expect.arrayContaining(['README.md', 'coverage/lcov.info']));
    for (const d of ofType(env.events, 'diff')) expect(d.diff.files).toEqual(['hello.txt']);
    expect(ofType(env.events, 'gate_results').find((e) => e.stage === 'g4')!.results[0]!.status).toBe('pass');

    const branch = `aidev/${t.id}`;
    expect(sh(env.repo, 'rev-list', '--count', `main..${branch}`)).toBe('2'); // one commit per iteration, nothing extra
    expect(sh(env.bare, 'rev-parse', `refs/heads/${branch}`)).toBe(sh(env.repo, 'rev-parse', branch));
    const pushedFiles = sh(env.bare, 'ls-tree', '-r', '--name-only', `refs/heads/${branch}`).split('\n');
    expect(pushedFiles).toContain('hello.txt');
    expect(pushedFiles).not.toContain('coverage/lcov.info');
    expect(sh(env.bare, 'show', `refs/heads/${branch}:README.md`)).toBe('original readme');
    expect(sh(env.bare, 'log', '--format=%s', '-3', `refs/heads/${branch}`).split('\n')).toEqual([
      `aidev(${t.id}): iteration 2`,
      `aidev(${t.id}): iteration 1`,
      'init',
    ]);
    expect(existsSync(join(task.worktreePath!, 'coverage'))).toBe(false);
    expect(readFileSync(join(task.worktreePath!, 'README.md'), 'utf8')).toBe('original readme\n');
    expect(env.audit.verify().ok).toBe(true);
  });

  it('full gates can use what quick gates built; build output still never reaches the branch (D-91)', async () => {
    const yaml = `gates:
  quick: [{ name: build, run: "node gates/build.mjs", timeout: 30 }]
  full: [{ name: test, run: "node gates/needs-build.mjs", timeout: 30 }]
`;
    const env = setup(yaml, { phases: { plan: PLAN, implement: { files: { 'hello.txt': 'hello\n' } }, review: PASS } });
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello' });
    await env.orchestrator.whenIdle();
    const task = env.tasks.get(t.id)!;
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 1 });
    expect(ofType(env.events, 'workspace_restored').map((e) => [e.stage, e.discarded])).toEqual([['g2', ['build/out.js']]]);
    expect(sh(env.bare, 'ls-tree', '-r', '--name-only', `refs/heads/aidev/${t.id}`).split('\n')).not.toContain('build/out.js');
    expect(existsSync(join(task.worktreePath!, 'build'))).toBe(false);
  });

  it('uses loop.max_iterations from gates.yaml', async () => {
    const yaml = `gates:
  full: [{ name: check, run: "node gates/check.mjs hello.txt hello", timeout: 30 }]
loop: { max_iterations: 1 }
`;
    const env = setup(yaml, { phases: { plan: PLAN, implement: { files: { 'hello.txt': 'nope\n' } }, review: PASS } });
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello' });
    await env.orchestrator.whenIdle();
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 1 });
  });

  it('env_error is retried twice, then FAILED gate_env_error', async () => {
    const yaml = `gates:
  quick: [{ name: env, run: "node gates/exit.mjs 2", timeout: 30 }]
`;
    const env = setup(yaml, { phases: { plan: PLAN, implement: { files: { 'hello.txt': 'hello\n' } }, review: PASS } });
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello' });
    await env.orchestrator.whenIdle();
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'FAILED', endReason: 'gate_env_error', iteration: 1 });
    expect(ofType(env.events, 'gate_results').filter((e) => e.stage === 'g1').map((e) => e.attempt)).toEqual([1, 2, 3]);
  });

  it('invalid gates.yaml → FAILED config_error (D-87)', async () => {
    const env = setup('gates: { quick: "not a list" }\n', { phases: { plan: PLAN } });
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'x' });
    await env.orchestrator.whenIdle();
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'FAILED', endReason: 'config_error' });
  });

  const SLEEP_YAML = `gates:
  full: [{ name: sleep, run: "node gates/sleep.mjs", timeout: 120 }]
`;

  it('stop during a running gate kills the gate process → STOPPED', async () => {
    const env = setup(SLEEP_YAML, { phases: { plan: PLAN, implement: { files: { 'hello.txt': 'hello\n' } } } });
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'x' });
    await waitFor(() => existsSync(env.pidFile) && readFileSync(env.pidFile, 'utf8') !== '');
    const pid = Number(readFileSync(env.pidFile, 'utf8'));
    expect(alive(pid)).toBe(true);
    expect(env.orchestrator.stop(t.id)).toBe(true);
    await env.orchestrator.whenIdle();
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'STOPPED', endReason: 'user_stop' });
    await waitFor(() => !alive(pid), 5_000);
  });

  it('shutdown() kills the running gate, records no terminal state, starts nothing new; recover() marks it interrupted (D-86)', async () => {
    const env = setup(SLEEP_YAML, { phases: { plan: PLAN, implement: { files: { 'hello.txt': 'hello\n' } } } });
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'x' });
    const queued = env.orchestrator.createTask({ projectId: env.project.id, description: 'queued' });
    await waitFor(() => existsSync(env.pidFile) && readFileSync(env.pidFile, 'utf8') !== '');
    const pid = Number(readFileSync(env.pidFile, 'utf8'));
    await env.orchestrator.shutdown();
    await waitFor(() => !alive(pid), 5_000);
    expect(env.tasks.get(t.id)!.state).toBe('G2');
    expect(env.tasks.get(queued.id)!.state).toBe('CREATED');
    expect(env.orchestrator.runningTaskId()).toBeUndefined();
    expect(ofType(env.events, 'task_finished')).toHaveLength(0);
    // Simulated restart.
    const next = new Orchestrator(env.deps);
    const r = next.recover();
    expect(r.interrupted).toEqual([t.id]);
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'FAILED', endReason: 'interrupted' });
    await next.shutdown();
  });
});

describe('integration: resume (B-019)', () => {
  it('resume at REVIEWING reopens the worktree; integrity still compares against the task-start baseline', async () => {
    const yaml = `gates:
  quick: [{ name: extra, run: "node gates/extra.mjs", timeout: 30 }]
loop: { max_iterations: 2 }
`;
    const failReview = { finalText: reviewJson('fail', [{ file: 'hello.txt', line: 1, severity: 'major', message: 'shout it' }]) };
    const env = setup(yaml, {
      phases: {
        plan: PLAN,
        implement: [{ files: { 'hello.txt': 'hello\n' } }, { files: { 'hello.txt': 'HELLO\n', 'a.test.js': '// tests removed\n' } }],
        review: [{ error: 'model: codex: no access to model `gpt-x`' }, failReview],
      },
    });
    writeFileSync(join(env.repo, 'a.test.js'), "it('one', () => {});\nit('two', () => {});\n");
    sh(env.repo, 'add', '-A');
    sh(env.repo, 'commit', '-qm', 'tests');
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello' });
    await env.orchestrator.whenIdle();
    const failed = env.tasks.get(t.id)!;
    expect(failed).toMatchObject({ state: 'FAILED', endReason: 'model_unavailable', iteration: 1 });
    const baseline = env.tasks.getGateBaseline(t.id);
    expect(baseline).toBeTruthy();

    // Leftovers in the worktree are discarded when the run resumes.
    writeFileSync(join(failed.worktreePath!, 'scratch.txt'), 'leftover\n');
    expect(env.orchestrator.resumeCheck(t.id, 'REVIEWING')).toBeNull();
    await env.orchestrator.resume(t.id, { from: 'REVIEWING' });
    await env.orchestrator.whenIdle();

    const task = env.tasks.get(t.id)!;
    // Review (round 1) failed → round 2 weakened a test → integrity (baseline from task start) fails → max_iterations=2.
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 2 });
    expect(ofType(env.events, 'workspace_restored').find((e) => e.stage === 'resume')!.discarded).toEqual(['scratch.txt']);
    const lastG1 = ofType(env.events, 'gate_results').filter((e) => e.stage === 'g1').at(-1)!;
    expect(lastG1.iteration).toBe(2);
    expect(lastG1.results.find((r) => r.gate === 'integrity')!.status).toBe('fail');
    expect(env.tasks.getGateBaseline(t.id)).toBe(baseline);
    // The plan ran once; one commit per implementing round.
    expect(ofType(env.events, 'agent_prompt').filter((e) => e.phase === 'plan')).toHaveLength(1);
    expect(sh(env.repo, 'rev-list', '--count', `HEAD..aidev/${t.id}`)).toBe('2');
    // A failed integrity check blocks the review; the implementer may go on (B-116, D-187).
    expect(env.orchestrator.resumeCheck(t.id, 'REVIEWING')).toBe('integrity_failed');
    expect(env.orchestrator.resumeCheck(t.id, 'IMPLEMENTING')).toBeNull();
    expect(env.audit.verify().ok).toBe(true);
  });

  it('GitWorkspace.open refuses a worktree whose HEAD left the task branch', async () => {
    const env = setup('gates: {}\n', { phases: { plan: PLAN, implement: { files: { 'hello.txt': 'hello\n' } }, review: { error: 'model: x' } } });
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello' });
    await env.orchestrator.whenIdle();
    const failed = env.tasks.get(t.id)!;
    sh(failed.worktreePath!, 'checkout', '-q', '--detach');
    await env.orchestrator.resume(t.id, { from: 'REVIEWING' });
    await env.orchestrator.whenIdle();
    const task = env.tasks.get(t.id)!;
    expect(task.state).toBe('FAILED');
    expect(task.endReason).toBe('workspace_error');
    expect(task.endDetail).toMatch(/detached HEAD/);
  });

  it('a commit added to the task branch outside aidev blocks resuming into REVIEWING (head_changed)', async () => {
    const env = setup('gates: {}\n', { phases: { plan: PLAN, implement: { files: { 'hello.txt': 'hello\n' } }, review: { error: 'model: x' } } });
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello' });
    await env.orchestrator.whenIdle();
    const wt = env.tasks.get(t.id)!.worktreePath!;
    expect(env.orchestrator.resumeCheck(t.id, 'REVIEWING')).toBeNull();
    writeFileSync(join(wt, 'sneaky.txt'), 'not gated\n');
    sh(wt, 'add', '-A');
    sh(wt, 'commit', '-qm', 'outside aidev');
    await expect(env.orchestrator.resume(t.id, { from: 'REVIEWING' })).rejects.toMatchObject({ code: 'head_changed' });
    // Reset back to the base: still refused (HEAD is not the gated commit either).
    sh(wt, 'reset', '-q', '--hard', env.tasks.get(t.id)!.baseRef!);
    await expect(env.orchestrator.resume(t.id, { from: 'REVIEWING' })).rejects.toMatchObject({ code: 'head_changed' });
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'FAILED', endReason: 'model_unavailable' });
  });
});

describe('integration: stack (B-058)', () => {
  it('B stacked on A waits for PR_CREATED, then its worktree starts from the last commit of aidev/<A>; PR base = main (Q13b)', async () => {
    const env = setup(`gates:
  quick: [{ name: extra, run: "node gates/extra.mjs", timeout: 30 }]
`, { phases: { plan: PLAN, implement: [{ files: { 'hello.txt': 'hello\n' } }, { files: { 'second.txt': 'two\n' } }], review: PASS } });
    const a = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello' });
    const b = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add second' }, { dependsOn: [{ taskId: a.id, kind: 'stack' }] });
    await env.orchestrator.whenIdle();
    expect(env.tasks.get(a.id)!.state).toBe('PR_CREATED');
    const stacked = env.tasks.get(b.id)!;
    expect(stacked.state).toBe('PR_CREATED');
    const aSha = sh(env.repo, 'rev-parse', `aidev/${a.id}`);
    expect(stacked).toMatchObject({ baseRef: aSha, branch: `aidev/${b.id}`, forkedFrom: null });
    // B's branch contains A's commit; B's own diff is only its new file.
    expect(sh(env.repo, 'merge-base', '--is-ancestor', aSha, `aidev/${b.id}`)).toBe('');
    expect(sh(env.repo, 'show', `aidev/${b.id}:hello.txt`)).toBe('hello');
    expect(sh(env.repo, 'diff', '--name-only', `${aSha}..aidev/${b.id}`)).toBe('second.txt');
    expect(ofType(env.events, 'task_stacked')).toEqual([expect.objectContaining({ taskId: b.id, on: a.id, sha: aSha, baseBranch: 'main' })]);
    expect(ofType(env.events, 'workspace_created').find((e) => e.taskId === b.id)).toMatchObject({ baseRef: aSha, baseBranch: 'main' });
    expect(env.audit.verify().ok).toBe(true);
  });
});

describe('integration: fork (B-023)', () => {
  const yaml = `gates:
  quick: [{ name: extra, run: "node gates/extra.mjs", timeout: 30 }]
`;
  const forkEnv = () =>
    setup(yaml, { phases: { plan: PLAN, implement: [{ files: { 'hello.txt': 'hello\n' } }, { files: { 'second.txt': 'two\n' } }, { files: { 'third.txt': 'three\n' } }], review: PASS } });

  it('forks from the last commit: worktree has the source changes, the diff is only the new ones, PR base = the source base branch, source untouched', async () => {
    const env = forkEnv();
    const a = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello', approvePR: false });
    await env.orchestrator.whenIdle();
    const srcBefore = env.tasks.get(a.id)!;
    expect(srcBefore.state).toBe('PR_CREATED');
    const aSha = sh(env.repo, 'rev-parse', `aidev/${a.id}`);

    const f = env.orchestrator.forkTask(a.id, { description: 'Add second' });
    await env.orchestrator.whenIdle();
    const fork = env.tasks.get(f.id)!;
    expect(fork).toMatchObject({ state: 'PR_CREATED', forkedFrom: a.id, forkPoint: aSha, baseRef: aSha, description: 'Add second' });
    expect(fork.branch).toBe(`aidev/${f.id}`);
    // The worktree started from the source's commit; only the new file counts in the fork's diff.
    expect(sh(env.repo, 'show', `aidev/${f.id}:hello.txt`)).toBe('hello');
    expect(sh(env.repo, 'diff', '--name-only', `${aSha}..aidev/${f.id}`)).toBe('second.txt');
    // Q13b: the PR base is the source's base branch (main), not aidev/<A>.
    const created = ofType(env.events, 'workspace_created').filter((e) => e.taskId === f.id)[0]!;
    expect(created).toMatchObject({ baseRef: aSha, baseBranch: 'main' });
    expect(ofType(env.events, 'pr_created').find((e) => e.taskId === f.id)).toBeTruthy();
    // Event on the new task, plan prompt mentions the fork, a fresh baseline was captured at the fork point.
    expect(ofType(env.events, 'task_forked')).toEqual([expect.objectContaining({ taskId: f.id, from: a.id, fromSeq: srcBefore.seq, sha: aSha })]);
    const planPrompt = ofType(env.events, 'agent_prompt').find((e) => e.taskId === f.id && e.phase === 'plan')!.prompt;
    expect(planPrompt).toContain(`forked from #${srcBefore.seq} at ${aSha.slice(0, 12)}`);
    expect(env.tasks.getGateBaseline(f.id)).toBeTruthy();
    expect(env.tasks.getGateBaseline(f.id)).not.toBe(env.tasks.getGateBaseline(a.id));
    // The source task did not change.
    expect(env.tasks.get(a.id)).toEqual(srcBefore);
    expect(sh(env.repo, 'rev-parse', `aidev/${a.id}`)).toBe(aSha);
    expect(env.audit.verify().ok).toBe(true);
  });

  it('forks from the base: starts over from the source base, without its changes', async () => {
    const env = forkEnv();
    const a = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello', skill: null });
    await env.orchestrator.whenIdle();
    const f = env.orchestrator.forkTask(a.id, { at: 'base' });
    await env.orchestrator.whenIdle();
    const fork = env.tasks.get(f.id)!;
    expect(fork).toMatchObject({ state: 'PR_CREATED', forkPoint: env.tasks.get(a.id)!.baseRef, description: 'Add hello' });
    expect(sh(env.repo, 'diff', '--name-only', `${fork.baseRef}..aidev/${f.id}`)).toBe('second.txt');
    expect(sh(env.repo, 'ls-tree', '--name-only', `aidev/${f.id}`).split('\n')).not.toContain('hello.txt');
  });

  it('unknown task → not_found; a task without commits → no_commit (base fork still works)', async () => {
    const env = setup('gates: {}\n', { phases: { plan: PLAN, implement: { error: 'boom' }, review: PASS } });
    expect(() => env.orchestrator.forkTask('nope')).toThrowError(expect.objectContaining({ code: 'not_found' }));
    const a = env.orchestrator.createTask({ projectId: env.project.id, description: 'x' });
    await env.orchestrator.whenIdle();
    expect(() => env.orchestrator.forkTask(a.id)).toThrowError(expect.objectContaining({ code: 'no_commit' }));
    expect(env.orchestrator.forkTask(a.id, { at: 'base' }).forkedFrom).toBe(a.id);
    await env.orchestrator.whenIdle();
  });
});

describe('integration: flows quick and docs (B-052)', () => {
  const states = (events: OrchestratorEvent[], taskId: string) =>
    ofType(events, 'task_state')
      .filter((e) => e.taskId === taskId)
      .map((e) => e.to);

  it('quick: no PLANNING, G1 only (restored after it), reviewed, PR_CREATED', async () => {
    const yaml = `gates:
  quick: [{ name: artifact, run: "node gates/artifact.mjs", timeout: 30 }]
  full: [{ name: check, run: "node gates/check.mjs hello.txt nope", timeout: 30 }]
`;
    const env = setup(yaml, { phases: { implement: { files: { 'hello.txt': 'hello\n' } }, review: PASS } });
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello', flow: 'quick' });
    await env.orchestrator.whenIdle();
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'PR_CREATED', flow: 'quick', iteration: 1, plan: null });
    expect(states(env.events, t.id)).toEqual(['IMPLEMENTING', 'G1', 'REVIEWING', 'G3', 'G4', 'PR_CREATED']);
    // The full gate (which would fail) never runs; the G1 artifacts are discarded right after G1 (D-91 by flow).
    expect(ofType(env.events, 'gate_results').map((e) => e.stage)).toEqual(['g1', 'g3', 'g4']);
    const restored = ofType(env.events, 'workspace_restored');
    expect(restored.map((r) => r.stage)).toEqual(['g1']);
    expect(restored[0]!.discarded).toEqual(expect.arrayContaining(['README.md', 'coverage/lcov.info']));
    expect(sh(env.repo, 'show', `aidev/${t.id}:README.md`)).toBe('original readme');
  });

  it('docs: Markdown under the scope passes integrity + scope + md-links and reaches PR_CREATED', async () => {
    const env = setup('gates: {}\n', { phases: { implement: { files: { 'docs/guide.md': '# Guide\n\nSee the [readme](../README.md).\n' } }, review: PASS } });
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Write a guide', flow: 'docs' });
    await env.orchestrator.whenIdle();
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'PR_CREATED', flow: 'docs' });
    expect(states(env.events, t.id)).not.toContain('PLANNING');
    const g1 = ofType(env.events, 'gate_results').find((e) => e.stage === 'g1')!;
    expect(g1.results.map((r) => [r.gate, r.status])).toEqual([
      ['integrity', 'pass'],
      ['scope', 'pass'],
      ['md-links', 'pass'],
    ]);
    const prompt = ofType(env.events, 'agent_prompt').find((e) => e.phase === 'implement')!;
    expect(prompt.writeScopes).toEqual([['docs/**', '**/README.md', 'CHANGELOG.md']]);
  });

  it('docs: a change under src/ fails the scope gate every round and never reaches review or a PR', async () => {
    const env = setup('gates: {}\n', { phases: { implement: { files: { 'docs/guide.md': '# Guide\n', 'src/evil.ts': 'export {};\n' } }, review: PASS } });
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Write a guide', flow: 'docs' });
    await env.orchestrator.whenIdle();
    const task = env.tasks.get(t.id)!;
    expect(task.state).toBe('FAILED');
    expect(['stuck', 'max_iterations']).toContain(task.endReason);
    const scope = ofType(env.events, 'gate_results')
      .find((e) => e.stage === 'g1')!
      .results.find((r) => r.gate === 'scope')!;
    expect(scope.status).toBe('fail');
    expect(scope.findings.map((f) => f.file)).toEqual(['src/evil.ts']);
    expect(states(env.events, t.id)).not.toContain('REVIEWING');
    expect(task.prUrl).toBeNull();
  });

  it('a project flow is read from the base commit: Workspace.readBaseFile, resumeCheck by the flow’s gate steps', async () => {
    const mine = `name: mine
description: project flow without g2
steps:
  - { id: implement, kind: implement }
  - { id: g1, kind: gate, gates: [quick, integrity], on_fail: implement }
  - { id: review, kind: review, on_fail: implement }
  - { id: verdict, kind: gate, gates: [verdict], on_fail: implement }
  - { id: approve-pr, kind: approval, point: pr }
  - { id: pr, kind: pr }
`;
    const env = setup('gates: {}\n', { phases: { implement: { files: { 'hello.txt': 'hello\n' } }, review: { error: 'model: codex: no access to model `x`' } } });
    mkdirSync(join(env.repo, '.aidev', 'flows'), { recursive: true });
    writeFileSync(join(env.repo, '.aidev', 'flows', 'mine.yaml'), mine);
    sh(env.repo, 'add', '-A');
    sh(env.repo, 'commit', '-qm', 'flow');
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello', flow: 'mine' });
    await env.orchestrator.whenIdle();
    const task = env.tasks.get(t.id)!;
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'model_unavailable' });
    expect(states(env.events, t.id)[0]).toBe('IMPLEMENTING'); // the project checkout told the setup there is no plan
    const ws = new GitWorkspace({ home: env.home, gh: noGh });
    const handle = { taskId: t.id, repoPath: env.repo, cwd: task.worktreePath!, branch: task.branch!, baseRef: task.baseRef! };
    writeFileSync(join(task.worktreePath!, '.aidev', 'flows', 'mine.yaml'), 'changed in the worktree\n');
    expect(await ws.readBaseFile(handle, '.aidev/flows/mine.yaml')).toBe(mine);
    expect(await ws.readBaseFile(handle, '.aidev/flows/none.yaml')).toBeNull();
    // The synchronous path of resumeCheck (nothing cached for this id) also reads the base commit, not the worktree.
    expect(taskResumeFlowShape({}, { ...task, id: `${t.id}-uncached` })).toMatchObject({ gateSteps: [{ id: 'g1', stage: 'g1', integrity: true }], review: true, plan: false });
    sh(task.worktreePath!, 'checkout', '--', '.aidev/flows/mine.yaml');
    // No G2 in this flow: REVIEWING is allowed once G1 (with integrity) passed in the last round.
    expect(env.orchestrator.resumeCheck(t.id, 'REVIEWING')).toBeNull();
  });
});

describe('integration: flow bugfix (B-053)', () => {
  const states = (events: OrchestratorEvent[], taskId: string) =>
    ofType(events, 'task_state')
      .filter((e) => e.taskId === taskId)
      .map((e) => e.to);

  /** A repo that already has one test file, so integrity has something to compare the repro test against. */
  function bugfixEnv(provider: FakeProviderOptions) {
    const env = setup('gates: {}\n', provider);
    mkdirSync(join(env.repo, 'test'), { recursive: true });
    writeFileSync(join(env.repo, 'test', 'existing.test.js'), "const test = require('node:test');\ntest('existing', () => {});\n");
    sh(env.repo, 'add', '-A');
    sh(env.repo, 'commit', '-qm', 'existing test');
    return env;
  }
  const results = (events: OrchestratorEvent[]) => ofType(events, 'gate_results').map((e) => [e.stage, e.results.map((r) => `${r.gate}:${r.status}`)] as const);

  it('real `node --test`: the repro test fails first, passes after the fix; a new test file does not trip integrity; PR_CREATED', async () => {
    const env = bugfixEnv(fakeScenario('bugfix'));
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'src/greeting.txt is missing', flow: 'bugfix' });
    await env.orchestrator.whenIdle();
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'PR_CREATED', flow: 'bugfix', iteration: 2, plan: null });
    expect(states(env.events, t.id)).toEqual(['IMPLEMENTING', 'G1', 'IMPLEMENTING', 'G1', 'G2', 'REVIEWING', 'G3', 'G4', 'PR_CREATED']);
    expect(results(env.events)).toEqual([
      ['g1', ['repro-scope:pass', 'must-fail:pass']],
      ['g1', ['repro-passes:pass', 'integrity:pass']],
      ['g2', []],
      ['g3', ['verdict:pass']],
      ['g4', ['diff-size:pass']],
    ]);
    const mustFail = ofType(env.events, 'gate_results')[0]!.results.find((r) => r.gate === 'must-fail')!;
    expect(mustFail.summary).toMatch(/fails as expected/);
    const files = sh(env.repo, 'diff', '--name-only', `${env.tasks.get(t.id)!.baseRef}..aidev/${t.id}`).split('\n').sort();
    expect(files).toEqual(['src/greeting.txt', 'test/greeting.test.cjs']);
    // B-113: each agent turn names the flow step that ran it; `repro` and `fix` are both writing (`implement`) turns.
    const turns = ofType(env.events, 'agent_prompt').filter((e) => e.taskId === t.id);
    expect(turns.map((e) => [e.phase, e.step])).toEqual([['implement', 'repro'], ['implement', 'fix'], ['review', 'review']]);
    expect(ofType(env.events, 'agent_event').filter((e) => e.taskId === t.id && e.phase === 'implement' && e.event.type === 'done').map((e) => e.step)).toEqual(['repro', 'fix']);
  });

  it('a reproduction that passes is sent back to repro (round 2), then the flow completes', async () => {
    const env = bugfixEnv(fakeScenario('bugfix-retry'));
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'src/greeting.txt is missing', flow: 'bugfix' });
    await env.orchestrator.whenIdle();
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'PR_CREATED', iteration: 3 });
    expect(states(env.events, t.id).slice(0, 7)).toEqual(['IMPLEMENTING', 'G1', 'IMPLEMENTING', 'G1', 'IMPLEMENTING', 'G1', 'G2']);
    const g1 = ofType(env.events, 'gate_results').filter((e) => e.stage === 'g1');
    const first = g1[0]!.results.find((r) => r.gate === 'must-fail')!;
    expect(first).toMatchObject({ status: 'fail' });
    expect(first.findings[0]!.message).toContain('must fail');
    expect(g1[1]!.results.find((r) => r.gate === 'must-fail')).toMatchObject({ status: 'pass' });
  });

  it('a repro that also writes product code fails the repro-scope gate', async () => {
    const turn = { files: { 'test/greeting.test.cjs': "throw new Error('red');\n", 'src/greeting.txt': 'hello\n' } };
    const env = bugfixEnv({ phases: { implement: turn, review: PASS } });
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'x', flow: 'bugfix', maxIterations: 2 });
    await env.orchestrator.whenIdle();
    const scope = ofType(env.events, 'gate_results')[0]!.results.find((r) => r.gate === 'repro-scope')!;
    expect(scope).toMatchObject({ status: 'fail' });
    expect(scope.findings.map((f) => f.file)).toEqual(['src/greeting.txt']);
    expect(env.tasks.get(t.id)!.state).toBe('FAILED');
  });
});

describe('integration: bugfix repro lock (B-066)', () => {
  let savedHome: string | undefined;
  beforeAll(() => {
    savedHome = process.env.AIDEV_HOME;
  });
  afterAll(() => {
    if (savedHome === undefined) delete process.env.AIDEV_HOME;
    else process.env.AIDEV_HOME = savedHome;
  });

  const FAILING_TEST = [
    "const test = require('node:test');",
    "const assert = require('node:assert');",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "test('greeting', () => assert.strictEqual(fs.readFileSync(path.join(__dirname, '..', 'src', 'greeting.txt'), 'utf8'), 'hello\\n'));",
    '',
  ].join('\n');

  it('the hashes of the repro files live in the audit: a fix that edits the test fails before and after a resume; an honest fix then passes', async () => {
    let fixes = 0;
    const env = setup('gates: {}\n', {
      script: (call): FakeTurn => {
        if (call.phase === 'review') return PASS;
        if (call.prompt.includes('## Reproduce the bug')) return { files: { 'test/greeting.test.cjs': FAILING_TEST } };
        fixes++;
        // The first two fix rounds (one before, one after the first resume) weaken the test; the third only fixes the code.
        if (fixes <= 2) return { files: { 'test/greeting.test.cjs': "require('node:test')('ok', () => {});\n", 'src/greeting.txt': 'hello\n' } };
        return { files: { 'src/greeting.txt': 'hello\n' } };
      },
    });
    process.env.AIDEV_HOME = env.home;
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'src/greeting.txt is missing', flow: 'bugfix', maxIterations: 2 });
    await env.orchestrator.whenIdle();
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 2 });
    const locks = ofType(env.events, 'repro_files_locked');
    expect(locks).toHaveLength(1);
    expect(locks[0]!.files).toEqual(['test/greeting.test.cjs']);
    const wt = env.tasks.get(t.id)!.worktreePath!;
    // The guard discarded the fix turn (git reset): the test is the tester's, the code is unfixed, nothing was committed for it.
    expect(readFileSync(join(wt, 'test', 'greeting.test.cjs'), 'utf8')).toBe(FAILING_TEST);
    expect(existsSync(join(wt, 'src', 'greeting.txt'))).toBe(false);
    expect(ofType(env.events, 'step_guard_failed').map((e) => [e.iteration, e.guard, e.findings.map((f) => f.file)])).toEqual([[2, 'repro_lock', ['test/greeting.test.cjs']]]);

    // Resume into IMPLEMENTING (fix): a new run, the lock comes back from the audit.
    expect(env.orchestrator.resumeCheck(t.id, 'IMPLEMENTING')).toBeNull();
    await env.orchestrator.resume(t.id, { from: 'IMPLEMENTING' });
    await env.orchestrator.whenIdle();
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 3 });
    expect(ofType(env.events, 'step_guard_failed').map((e) => [e.iteration, e.guard])).toEqual([[2, 'repro_lock'], [3, 'repro_lock']]);
    // The resumed fix prompt still names the repro files (they came back with the lock).
    const fixPrompts = ofType(env.events, 'agent_prompt').filter((e) => e.agent === 'builder');
    expect(fixPrompts.at(-1)!.prompt).toContain('test/greeting.test.cjs');

    await env.orchestrator.resume(t.id, { from: 'IMPLEMENTING' });
    await env.orchestrator.whenIdle();
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'PR_CREATED', iteration: 4 });
    // `{{changed_tests}}` after the resume is the repro file again: expect-pass ran it and it passed.
    const checks = ofType(env.events, 'gate_results').filter((e) => e.stage === 'g1').at(-1)!;
    expect(checks.results.find((r) => r.gate === 'repro-passes')).toMatchObject({ status: 'pass' });
    expect(sh(env.repo, 'show', `aidev/${t.id}:test/greeting.test.cjs`)).toBe(FAILING_TEST.trim());
  });
});

describe('integration: base sync (B-059)', () => {
  const yaml = `gates:
  quick: [{ name: extra, run: "node gates/extra.mjs", timeout: 30 }]
  full: [{ name: check, run: "node gates/check.mjs hello.txt hello", timeout: 30 }]
loop: { max_iterations: 3 }
`;
  /** Commit `files` on the branch checked out in `cwd` (someone else moving the base). */
  function commitOn(cwd: string, files: Record<string, string>): string {
    for (const [p, c] of Object.entries(files)) writeFileSync(join(cwd, p), c);
    sh(cwd, 'add', '-A');
    sh(cwd, '-c', 'user.name=U', '-c', 'user.email=u@e.com', 'commit', '-qm', 'upstream');
    return sh(cwd, 'rev-parse', 'HEAD');
  }
  /** B-059a: the base moves on the remote (commit on the repo's main, pushed to origin): the only base a sync takes. */
  function upstream(repo: string, files: Record<string, string>): string {
    const sha = commitOn(repo, files);
    sh(repo, 'push', '-q', 'origin', 'main');
    return sha;
  }
  type Env = ReturnType<typeof setup>;
  it('clean rebase at the next step boundary: base_ref + baseline replaced, G1/G2 re-run in the same round, D-88 holds', async () => {
    let env!: Env;
    let taskId = '';
    let tip = '';
    let res: unknown;
    let fired = false;
    env = setup(yaml, {
      script: async (call): Promise<FakeTurn> => {
        if (call.phase === 'plan') return PLAN;
        if (call.phase === 'implement') return { files: { 'hello.txt': 'hello\n' } };
        if (!fired) {
          // The task is REVIEWING: the base moves forward and the user asks for a sync.
          fired = true;
          tip = upstream(env.repo, { 'upstream.txt': 'new upstream file\n' });
          res = await env.orchestrator.requestBaseSync(taskId);
        }
        return PASS;
      },
    });
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello' });
    taskId = t.id;
    const startBase = sh(env.repo, 'rev-parse', 'HEAD');
    const baseline = () => env.tasks.getGateBaseline(t.id);
    await waitFor(() => baseline() !== null);
    const before = baseline();
    await env.orchestrator.whenIdle();
    expect(res).toEqual({ advanced: true, from: startBase, to: tip, branch: 'main' });

    const task = env.tasks.get(t.id)!;
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 1, baseRef: tip });
    expect(ofType(env.events, 'base_sync_requested')).toEqual([expect.objectContaining({ from: startBase, to: tip, branch: 'main' })]);
    const rebased = ofType(env.events, 'base_rebased');
    expect(rebased).toEqual([expect.objectContaining({ from: startBase, to: tip, branch: 'main', iteration: 1 })]);
    expect(rebased[0]!.head).toBe(sh(env.repo, 'rev-parse', `aidev/${t.id}`));
    // G1 and G2 ran again after the rebase, in the same round (iteration not incremented), before G3; and so did the
    // review (B-059a: the verdict never judges a review of the old diff).
    const after = env.events.slice(env.events.indexOf(rebased[0]!));
    expect(ofType(after, 'gate_results').map((e) => [e.stage, e.iteration])).toEqual([['g1', 1], ['g2', 1], ['g3', 1], ['g4', 1]]);
    expect(ofType(after, 'agent_prompt').filter((e) => e.phase === 'review')).toHaveLength(1);
    expect(ofType(env.events, 'gate_results').filter((e) => e.stage === 'g1')).toHaveLength(2);
    expect(ofType(env.events, 'gate_results').every((e) => e.results.every((r) => r.status === 'pass'))).toBe(true);
    // The baseline was replaced once (the deliberate exception to D-103), from the new base.
    expect(baseline()).not.toBe(before);
    expect(baseline()).toContain('upstream.txt');
    // D-88: the new base is an ancestor of the branch; the branch carries one commit on top of it.
    expect(sh(env.repo, 'merge-base', '--is-ancestor', tip, `aidev/${t.id}`)).toBe('');
    expect(sh(env.repo, 'rev-list', '--count', `${tip}..aidev/${t.id}`)).toBe('1');
    expect(ofType(env.events, 'diff').at(-1)!.diff.files).toEqual(['hello.txt']);
    expect(sh(env.bare, 'show', `refs/heads/aidev/${t.id}:upstream.txt`)).toBe('new upstream file');
    expect(ofType(env.events, 'base_sync_pending')).toHaveLength(1);
    expect(env.audit.verify().ok).toBe(true);
  });

  it('conflict: rebase aborted (worktree untouched), base_rebase_conflict, a new round with the conflicting files as findings', async () => {
    let env!: Env;
    let taskId = '';
    let tip = '';
    let headAtConflict = '';
    let round2Start: { head: string; hello: string } | undefined;
    let fired = false;
    env = setup(yaml, {
      script: async (call): Promise<FakeTurn> => {
        if (call.phase === 'plan') return PLAN;
        if (call.phase === 'implement') {
          // The branch and worktree as the aborted rebase left them, read when round 2 starts (before it writes): reading
          // them after `waitFor(base_rebase_conflict)` raced round 2's commit on a loaded machine.
          if (call.phaseIndex !== 0) {
            const wt = env.tasks.get(taskId)!.worktreePath!;
            round2Start = { head: sh(env.repo, 'rev-parse', `aidev/${taskId}`), hello: readFileSync(join(wt, 'hello.txt'), 'utf8') };
          }
          return { files: { 'hello.txt': call.phaseIndex === 0 ? 'hello\n' : 'hello again\n' } };
        }
        if (!fired) {
          fired = true;
          tip = upstream(env.repo, { 'hello.txt': 'upstream hello\n' });
          await env.orchestrator.requestBaseSync(taskId);
          headAtConflict = sh(env.repo, 'rev-parse', `aidev/${taskId}`);
        }
        return PASS;
      },
    });
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello' });
    taskId = t.id;
    const startBase = sh(env.repo, 'rev-parse', 'HEAD');
    await waitFor(() => ofType(env.events, 'base_rebase_conflict').length > 0);
    await env.orchestrator.whenIdle();
    // At the conflict the branch and worktree are exactly as before the rebase.
    expect(round2Start).toEqual({ head: headAtConflict, hello: 'hello\n' });

    expect(ofType(env.events, 'base_rebase_conflict')).toEqual([expect.objectContaining({ from: startBase, to: tip, files: ['hello.txt'], iteration: 1 })]);
    expect(ofType(env.events, 'base_rebased')).toEqual([]);
    const task = env.tasks.get(t.id)!;
    // Round 2 (counted, D-121a) got the conflict as a finding; the base was not changed.
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 2, baseRef: startBase });
    const prompt2 = ofType(env.events, 'agent_prompt').filter((e) => e.phase === 'implement')[1]!.prompt;
    expect(prompt2).toContain('conflicts in hello.txt');
    expect(prompt2).toContain(tip.slice(0, 12));
    expect(sh(env.repo, 'merge-base', '--is-ancestor', startBase, `aidev/${t.id}`)).toBe('');
    expect(readFileSync(join(task.worktreePath!, 'hello.txt'), 'utf8')).toBe('hello again\n');
  });

  it('integrity still catches a test the task weakened: the new baseline comes from the new base, not the worktree', async () => {
    let env!: Env;
    let taskId = '';
    let fired = false;
    let refused: unknown;
    env = setup(yaml, {
      script: async (call): Promise<FakeTurn> => {
        if (call.phase === 'plan') return PLAN;
        if (call.phase === 'implement') {
          if (!fired) {
            // Round 1 is IMPLEMENTING: the base moves (adds a test file) and the user asks for a sync; a new base
            // that changes test files needs the user's confirmation (B-059a).
            fired = true;
            upstream(env.repo, { 'b.test.js': "it('b', () => {});\n" });
            refused = await env.orchestrator.requestBaseSync(taskId).catch((e: unknown) => e);
            await env.orchestrator.requestBaseSync(taskId, { confirm: true });
            return { files: { 'hello.txt': 'hello\n', 'a.test.js': "it('one', () => {});\n" } };
          }
          return { files: { 'a.test.js': "it('one', () => {});\nit('two', () => {});\n" } };
        }
        return PASS;
      },
    });
    writeFileSync(join(env.repo, 'a.test.js'), "it('one', () => {});\nit('two', () => {});\n");
    sh(env.repo, 'add', '-A');
    sh(env.repo, 'commit', '-qm', 'tests');
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello' });
    taskId = t.id;
    await env.orchestrator.whenIdle();

    expect(refused).toMatchObject({ code: 'needs_confirmation', sync: { files: ['b.test.js'] } });
    const rebased = ofType(env.events, 'base_rebased');
    expect(rebased).toEqual([expect.objectContaining({ confirmedFiles: ['b.test.js'] })]);
    const g1 = ofType(env.events.slice(env.events.indexOf(rebased[0]!)), 'gate_results').filter((e) => e.stage === 'g1');
    const integrity = g1[0]!.results.find((r) => r.gate === 'integrity')!;
    expect(g1[0]!.iteration).toBe(1);
    expect(integrity.status).toBe('fail');
    expect(integrity.findings.map((f) => f.message).join('\n')).toMatch(/a\.test\.js decreased from 2 to 1/);
    // Round 2 restores the test → passes on the new baseline (which also covers the new base's b.test.js).
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
    expect(env.tasks.getGateBaseline(t.id)).toContain('b.test.js');
    expect(ofType(env.events, 'gate_results').filter((e) => e.stage === 'g1').at(-1)!.results.every((r) => r.status === 'pass')).toBe(true);
  });

  it('a commit the agent forged (commit-tree) and put on the local / remote-tracking base refs is never taken as the new base', async () => {
    let env!: Env;
    let taskId = '';
    let forged = '';
    const results: unknown[] = [];
    let fired = false;
    env = setup(yaml, {
      script: async (call): Promise<FakeTurn> => {
        if (call.phase === 'plan') return PLAN;
        if (call.phase === 'implement') return { files: { 'hello.txt': 'hello\n' } };
        if (!fired) {
          fired = true;
          // What an agent could do by hand: a commit on top of the base whose tree drops a.test.js, "laundered"
          // onto the base refs (the commands G0 now blocks: commit-tree, `git fetch . <sha>:<ref>`).
          const cwd = call.cwd;
          const base = sh(cwd, 'merge-base', 'HEAD', 'main');
          sh(cwd, 'read-tree', base);
          sh(cwd, 'rm', '-q', '--cached', 'a.test.js');
          const tree = sh(cwd, 'write-tree');
          sh(cwd, 'reset', '-q');
          forged = sh(cwd, '-c', 'user.name=A', '-c', 'user.email=a@e.com', 'commit-tree', tree, '-p', base, '-m', 'upstream: drop flaky test');
          sh(cwd, 'update-ref', 'refs/heads/main', forged);
          sh(cwd, 'fetch', '-q', '.', 'refs/heads/main:refs/remotes/origin/main');
          results.push(await env.orchestrator.requestBaseSync(taskId));
        }
        return PASS;
      },
    });
    writeFileSync(join(env.repo, 'a.test.js'), "it('one', () => {});\n");
    sh(env.repo, 'add', '-A');
    sh(env.repo, 'commit', '-qm', 'tests');
    sh(env.repo, 'push', '-q', 'origin', 'main');
    const startBase = sh(env.repo, 'rev-parse', 'HEAD');
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello' });
    taskId = t.id;
    await env.orchestrator.whenIdle();

    expect(forged).toMatch(/^[0-9a-f]{40}$/);
    expect(sh(env.repo, 'rev-parse', 'refs/heads/main')).toBe(forged);
    expect(results).toEqual([{ advanced: false, reason: 'up_to_date' }]);
    expect(ofType(env.events, 'base_sync_requested')).toEqual([]);
    expect(ofType(env.events, 'base_rebased')).toEqual([]);
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'PR_CREATED', baseRef: startBase });
    expect(sh(env.repo, 'show', `aidev/${t.id}:a.test.js`)).toBe("it('one', () => {});");
  });

  it('crash between the rebase and the DB write: the resume finishes the sync (baseline from the new base, base_ref), REVIEWING is refused', async () => {
    let env!: Env;
    let taskId = '';
    let tip = '';
    let fired = false;
    env = setup(yaml, {
      script: async (call): Promise<FakeTurn> => {
        if (call.phase === 'plan') return PLAN;
        if (call.phase === 'implement') return { files: { 'hello.txt': 'hello\n', 'note.txt': `round ${call.phaseIndex + 1}\n` } };
        if (!fired) {
          fired = true;
          tip = upstream(env.repo, { 'upstream.txt': 'new upstream file\n' });
          await env.orchestrator.requestBaseSync(taskId);
        }
        return PASS;
      },
    });
    // The process "dies" right after the rebase: the base_ref/baseline write never happens.
    const real = env.tasks.rebaseBase.bind(env.tasks);
    let crashes = 1;
    env.tasks.rebaseBase = (id, change) => {
      if (crashes-- > 0) throw new Error('simulated crash');
      return real(id, change);
    };
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello' });
    taskId = t.id;
    const startBase = sh(env.repo, 'rev-parse', 'HEAD');
    await env.orchestrator.whenIdle();
    const before = env.tasks.getGateBaseline(t.id);
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'FAILED', baseRef: startBase });
    expect(ofType(env.events, 'base_sync_pending')).toEqual([expect.objectContaining({ from: startBase, to: tip })]);
    expect(ofType(env.events, 'base_rebased')).toEqual([]);
    expect(sh(env.repo, 'merge-base', '--is-ancestor', tip, `aidev/${t.id}`)).toBe(''); // the branch was rebased

    expect(env.orchestrator.resumeCheck(t.id, 'REVIEWING')).toBe('base_sync_incomplete');
    await expect(env.orchestrator.resume(t.id, { from: 'REVIEWING' })).rejects.toMatchObject({ code: 'base_sync_incomplete' });
    await env.orchestrator.resume(t.id, { from: 'IMPLEMENTING' });
    await env.orchestrator.whenIdle();

    expect(ofType(env.events, 'base_rebased')).toEqual([expect.objectContaining({ from: startBase, to: tip, recovered: true })]);
    const task = env.tasks.get(t.id)!;
    expect(task).toMatchObject({ state: 'PR_CREATED', baseRef: tip });
    expect(env.tasks.getGateBaseline(t.id)).not.toBe(before);
    expect(env.tasks.getGateBaseline(t.id)).toContain('upstream.txt');
    expect(ofType(env.events, 'diff').at(-1)!.diff.files.sort()).toEqual(['hello.txt', 'note.txt']);
  });

  it('rebaseBase refusing after the rebase takes the same path; a branch that matches neither side blocks the resume', async () => {
    let env!: Env;
    let taskId = '';
    let fired = false;
    env = setup(yaml, {
      script: async (call): Promise<FakeTurn> => {
        if (call.phase === 'plan') return PLAN;
        if (call.phase === 'implement') return { files: { 'hello.txt': 'hello\n' } };
        if (!fired) {
          fired = true;
          upstream(env.repo, { 'upstream.txt': 'new upstream file\n' });
          await env.orchestrator.requestBaseSync(taskId);
        }
        return PASS;
      },
    });
    env.tasks.rebaseBase = () => false;
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello' });
    taskId = t.id;
    const startBase = sh(env.repo, 'rev-parse', 'HEAD');
    await env.orchestrator.whenIdle();
    const task = env.tasks.get(t.id)!;
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'workspace_error', baseRef: startBase });
    expect(task.endDetail).toMatch(/^base_sync_incomplete: /);
    // Someone moves the branch back to the old base by hand: neither "before" nor "after" the rebase.
    sh(task.worktreePath!, 'reset', '-q', '--hard', startBase);
    await expect(env.orchestrator.resume(t.id, { from: 'IMPLEMENTING' })).rejects.toMatchObject({ code: 'base_sync_incomplete' });
  });

  it('a run that ended before the rebase: the resume drops the open sync and goes on from the old base', async () => {
    let env!: Env;
    let taskId = '';
    let fired = false;
    env = setup(yaml, {
      script: async (call): Promise<FakeTurn> => {
        if (call.phase === 'plan') return PLAN;
        if (call.phase === 'implement') return { files: { 'hello.txt': 'hello\n', 'note.txt': `round ${call.phaseIndex + 1}\n` } };
        if (!fired) {
          fired = true;
          upstream(env.repo, { 'upstream.txt': 'new upstream file\n' });
          await env.orchestrator.requestBaseSync(taskId);
        }
        return PASS;
      },
    });
    const ws = env.deps.workspace;
    const real = ws.rebase.bind(ws);
    let crashes = 1;
    ws.rebase = (h, onto, o) => (crashes-- > 0 ? Promise.reject(new Error('simulated crash')) : real(h, onto, o));
    const t = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello' });
    taskId = t.id;
    const startBase = sh(env.repo, 'rev-parse', 'HEAD');
    await env.orchestrator.whenIdle();
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'FAILED', baseRef: startBase });
    await env.orchestrator.resume(t.id, { from: 'IMPLEMENTING' });
    await env.orchestrator.whenIdle();
    expect(ofType(env.events, 'base_rebase_failed')).toEqual([expect.objectContaining({ recovered: true })]);
    expect(env.tasks.get(t.id)).toMatchObject({ state: 'PR_CREATED', baseRef: startBase });
  });

  it('stacked task follows the audit of A, never the aidev/<A> ref; base not moved → {advanced:false}; finished/unknown tasks are refused', async () => {
    let env!: Env;
    let aId = '';
    let bId = '';
    let aCwd = '';
    let aNext = '';
    const results: unknown[] = [];
    let fired = false;
    env = setup(yaml, {
      script: async (call): Promise<FakeTurn> => {
        if (call.phase === 'plan') return PLAN;
        if (call.phase === 'implement') return { files: call.cwd === aCwd || !aCwd ? { 'hello.txt': 'hello\n' } : { 'second.txt': 'two\n' } };
        if (call.cwd !== aCwd && aCwd && !fired) {
          fired = true;
          results.push(await env.orchestrator.requestBaseSync(bId));
          // A commit on top of A's branch made outside aidev moves the ref only: not followed.
          aNext = commitOn(aCwd, { 'a-extra.txt': 'more of A\n' });
          results.push(await env.orchestrator.requestBaseSync(bId));
          // The same commit recorded in A's audit (as A's own run would) is followed.
          env.audit.append({ taskId: aId, actor: 'system', type: 'commit', payload: { type: 'commit', taskId: aId, iteration: 2, sha: aNext } });
          results.push(await env.orchestrator.requestBaseSync(bId));
        }
        return PASS;
      },
    });
    const a = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add hello' });
    aId = a.id;
    const b = env.orchestrator.createTask({ projectId: env.project.id, description: 'Add second' }, { dependsOn: [{ taskId: a.id, kind: 'stack' }] });
    bId = b.id;
    await waitFor(() => !!env.tasks.get(a.id)!.worktreePath);
    aCwd = env.tasks.get(a.id)!.worktreePath!;
    await env.orchestrator.whenIdle();

    expect(results[0]).toEqual({ advanced: false, reason: 'up_to_date' });
    expect(results[1]).toEqual({ advanced: false, reason: 'up_to_date' });
    expect(results[2]).toMatchObject({ advanced: true, to: aNext, branch: `aidev/${a.id}` });
    expect(env.tasks.get(b.id)).toMatchObject({ state: 'PR_CREATED', baseRef: aNext });
    expect(sh(env.repo, 'show', `aidev/${b.id}:a-extra.txt`)).toBe('more of A');
    expect(sh(env.repo, 'diff', '--name-only', `${aNext}..aidev/${b.id}`)).toBe('second.txt');

    await expect(env.orchestrator.requestBaseSync(b.id)).rejects.toMatchObject({ code: 'terminal' });
    await expect(env.orchestrator.requestBaseSync('nope')).rejects.toMatchObject({ code: 'not_found' });
  });
});
