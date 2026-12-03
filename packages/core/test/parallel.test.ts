/**
 * B-028: parallel scheduler (D-124) composed with real git, real script gates and the full-gate lock (D-122).
 * Orchestrator + ScriptGateRunner + GitWorkspace + FakeProvider on temp repos (each with a bare "remote").
 * Concurrency is proven with barriers inside gate scripts, not with timing guesses.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  AuditLog,
  FakeDecider,
  FakeProvider,
  GitWorkspace,
  InMemorySkillRegistry,
  Orchestrator,
  ProjectStore,
  ScriptGateRunner,
  TaskStore,
  openDatabase,
  reviewJson,
  type Db,
  type GhClient,
  type OrchestratorEvent,
  type Project,
} from '../src/index.js';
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
  cfgDir = tempDir('aidev-par-cfg-');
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

// All gate scripts log "<taskId>\t<start|end>\t<ms>" to $LOG_FILE (cwd of a gate is the task worktree).
const LOG = `import { appendFileSync } from 'node:fs';
import { basename } from 'node:path';
export const log = (what, suffix = '') => appendFileSync(process.env.LOG_FILE + suffix, basename(process.cwd()) + '\\t' + what + '\\t' + Date.now() + '\\n');
`;
const SCRIPTS: Record<string, string> = {
  'gates/log.mjs': LOG,
  // Passes only once N gate processes (from any task/project) are inside it at the same time.
  'gates/barrier.mjs': `import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { log } from './log.mjs';
const n = Number(process.argv[2]);
const dir = join(process.env.SYNC_DIR, 'barrier');
mkdirSync(dir, { recursive: true });
log('start');
writeFileSync(join(dir, String(process.pid)), '');
const until = Date.now() + 25000;
while (readdirSync(dir).length < n) {
  if (Date.now() > until) { console.error('barrier timeout'); process.exit(1); }
  await new Promise((r) => setTimeout(r, 10));
}
log('end');
`,
  // Marks itself as held, then waits for $SYNC_DIR/release.
  'gates/hold.mjs': `import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { log } from './log.mjs';
const dir = join(process.env.SYNC_DIR, 'hold');
mkdirSync(dir, { recursive: true });
log('start');
writeFileSync(join(dir, basename(process.cwd())), '');
const until = Date.now() + 25000;
while (!existsSync(join(process.env.SYNC_DIR, 'release'))) {
  if (Date.now() > until) { console.error('hold timeout'); process.exit(1); }
  await new Promise((r) => setTimeout(r, 10));
}
log('end');
`,
  'gates/slow.mjs': `import { log } from './log.mjs';
log('start', '.slow');
await new Promise((r) => setTimeout(r, 300));
log('end', '.slow');
`,
};

function makeRepo(home: string, name: string, gatesYaml: string) {
  const repo = tempDir(`aidev-par-repo-${name}-`);
  const bare = tempDir(`aidev-par-bare-${name}-`);
  dirs.push(repo, bare);
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.name', 'T');
  sh(repo, 'config', 'user.email', 't@example.com');
  const files: Record<string, string> = { 'README.md': `readme ${name}\n`, '.aidev/gates.yaml': gatesYaml, ...SCRIPTS };
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, p)), { recursive: true });
    writeFileSync(join(repo, p), c);
  }
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'init');
  sh(bare, 'init', '-q', '--bare');
  sh(repo, 'remote', 'add', 'origin', `git@github.com:acme/${name}.git`);
  sh(repo, 'config', `url.${bare}.insteadOf`, `git@github.com:acme/${name}.git`);
  sh(repo, 'push', '-q', 'origin', 'main');
  return { repo, bare };
}

interface Env {
  orchestrator: Orchestrator;
  tasks: TaskStore;
  audit: AuditLog;
  events: OrchestratorEvent[];
  syncDir: string;
  logFile: string;
  repos: { project: Project; repo: string; bare: string }[];
}

function setup(gatesYaml: string, limits: { maxParallel: number; maxPerProject: number }, projectCount = 2): Env {
  const home = tempDir('aidev-par-home-');
  dirs.push(home);
  const syncDir = join(home, 'sync');
  mkdirSync(syncDir);
  const logFile = join(home, 'gates.log');
  writeFileSync(logFile, '');
  const db = openDatabase({ path: join(home, 'aidev.db') });
  dbs.push(db);
  const tasks = new TaskStore(db);
  const projects = new ProjectStore(db);
  const audit = new AuditLog(db);
  // One FakeProvider shared by every session; the file written is derived from the worktree name.
  const fake = new FakeProvider({
    script: (call) =>
      call.phase === 'plan'
        ? { finalText: '1. write the file' }
        : call.phase === 'implement'
          ? { files: { [`f-${basename(call.cwd)}.txt`]: 'content\n' } }
          : { finalText: reviewJson('pass') },
  });
  const orchestrator = new Orchestrator(
    {
      tasks,
      projects,
      audit,
      implementer: fake,
      reviewer: fake,
      gates: new ScriptGateRunner({ env: { ...process.env, SYNC_DIR: syncDir, LOG_FILE: logFile }, defaultTimeoutSec: 60 }),
      workspace: new GitWorkspace({ home, gh: noGh }),
      decider: new FakeDecider(),
      skills: new InMemorySkillRegistry([]),
    },
    { agentTimeoutMs: 30_000, ...limits },
  );
  const events: OrchestratorEvent[] = [];
  orchestrator.subscribe((e) => events.push(e));
  const repos = Array.from({ length: projectCount }, (_, i) => {
    const name = `p${i + 1}`;
    const r = makeRepo(home, name, gatesYaml);
    return { ...r, project: projects.create({ name, path: r.repo }) };
  });
  return { orchestrator, tasks, audit, events, syncDir, logFile, repos };
}

async function waitFor(cond: () => boolean, ms = 20_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

interface Interval {
  task: string;
  start: number;
  end: number;
}
/** Pair up start/end lines of the gate log per task. */
function intervals(logFile: string): Interval[] {
  const open = new Map<string, number>();
  const out: Interval[] = [];
  for (const line of readFileSync(logFile, 'utf8').split('\n').filter(Boolean)) {
    const [task, what, ms] = line.split('\t') as [string, string, string];
    if (what === 'start') open.set(task, Number(ms));
    else out.push({ task, start: open.get(task)!, end: Number(ms) });
  }
  return out;
}
const overlaps = (a: Interval, b: Interval) => a.start < b.end && b.start < a.end;
function maxConcurrent(list: Interval[]): number {
  return Math.max(0, ...list.map((i) => list.filter((o) => o.start <= i.start && i.start <= o.end).length));
}

const heldCount = (env: Env) => (existsSync(join(env.syncDir, 'hold')) ? readdirSync(join(env.syncDir, 'hold')).length : 0);
const release = (env: Env) => writeFileSync(join(env.syncDir, 'release'), '');

describe('integration: parallel sessions (B-028, D-124)', () => {
  it('4 sessions in 2 projects run at once, end in PR_CREATED with isolated worktrees/branches, audit chain intact', async () => {
    const env = setup(`gates:\n  quick: [{ name: sync, run: "node gates/barrier.mjs 4", timeout: 40 }]\n`, { maxParallel: 4, maxPerProject: 2 });
    const created = [0, 0, 1, 1].map((p, i) => env.orchestrator.createTask({ projectId: env.repos[p]!.project.id, description: `s${i}` }));
    // All four are admitted at once.
    expect(env.orchestrator.slots()).toEqual({ running: 4, max: 4, queued: 0, waiting: 0 });
    await env.orchestrator.whenIdle();

    // The barrier (N=4) only opens when all four gates run simultaneously; also check the measured overlap.
    const iv = intervals(env.logFile);
    expect(iv).toHaveLength(4);
    expect(maxConcurrent(iv)).toBe(4);

    const tasks = created.map((t) => env.tasks.get(t.id)!);
    for (const t of tasks) expect(t).toMatchObject({ state: 'PR_CREATED', iteration: 1 });
    expect(new Set(tasks.map((t) => t.worktreePath)).size).toBe(4);
    expect(new Set(tasks.map((t) => t.branch)).size).toBe(4);
    tasks.forEach((t, i) => {
      const { repo, bare } = env.repos[[0, 0, 1, 1][i]!]!;
      expect(t.branch).toBe(`aidev/${t.id}`);
      // Each branch (in its own repo) holds exactly its own file and nothing from the other sessions.
      expect(sh(repo, 'diff', '--name-only', `main..${t.branch}`)).toBe(`f-${t.id}.txt`);
      expect(sh(bare, 'rev-parse', `refs/heads/${t.branch}`)).toBe(sh(repo, 'rev-parse', t.branch!));
      expect(sh(repo, 'rev-list', '--count', `main..${t.branch}`)).toBe('1');
      expect(readdirSync(t.worktreePath!).filter((f) => f.startsWith('f-'))).toEqual([`f-${t.id}.txt`]);
    });

    // Audit: events of the four sessions are interleaved, yet the single chain verifies and is linear.
    const all = env.audit.list({});
    const switches = all.filter((e, i) => i > 0 && e.taskId !== all[i - 1]!.taskId).length;
    expect(switches).toBeGreaterThan(4);
    expect(all.map((e) => e.id)).toEqual(all.map((_, i) => i + 1));
    expect(env.audit.verify()).toEqual({ ok: true, count: all.length });
    for (const t of tasks) expect(env.audit.list({ taskId: t.id }).length).toBeGreaterThan(5);
  });

  it('stopping one session mid-run does not affect the other three', async () => {
    const env = setup(`gates:\n  quick: [{ name: hold, run: "node gates/hold.mjs", timeout: 40 }]\n`, { maxParallel: 4, maxPerProject: 2 });
    const created = [0, 0, 1, 1].map((p, i) => env.orchestrator.createTask({ projectId: env.repos[p]!.project.id, description: `s${i}` }));
    await waitFor(() => heldCount(env) === 4);
    const [victim, ...rest] = created as [(typeof created)[0], ...typeof created];
    expect(env.orchestrator.stop(victim.id)).toBe(true);
    await waitFor(() => env.tasks.get(victim.id)!.state === 'STOPPED');
    expect(env.tasks.get(victim.id)).toMatchObject({ state: 'STOPPED', endReason: 'user_stop' });
    // The others are still in their gate, untouched.
    for (const t of rest) expect(env.tasks.get(t.id)!.state).toBe('G1');
    expect(env.orchestrator.slots().running).toBe(3);

    release(env);
    await env.orchestrator.whenIdle();
    for (const t of rest) expect(env.tasks.get(t.id)).toMatchObject({ state: 'PR_CREATED', iteration: 1 });
    expect(env.tasks.get(victim.id)!.state).toBe('STOPPED');
    // Only the stopped session's gate never reached "end".
    expect(intervals(env.logFile).map((i) => i.task).sort()).toEqual(rest.map((t) => t.id).sort());
    expect(env.audit.verify().ok).toBe(true);
  });

  it('two sessions of one project never run their full gates at the same time (D-122); another project is not blocked by it', async () => {
    // quick gate = barrier(3) lines all three sessions up so their full gates contend for the lock.
    const yaml = `gates:\n  quick: [{ name: sync, run: "node gates/barrier.mjs 3", timeout: 40 }]\n  full: [{ name: slow, run: "node gates/slow.mjs", timeout: 40 }]\n`;
    const env = setup(yaml, { maxParallel: 3, maxPerProject: 2 });
    const a1 = env.orchestrator.createTask({ projectId: env.repos[0]!.project.id, description: 'a1' });
    const a2 = env.orchestrator.createTask({ projectId: env.repos[0]!.project.id, description: 'a2' });
    const b = env.orchestrator.createTask({ projectId: env.repos[1]!.project.id, description: 'b' });
    await env.orchestrator.whenIdle();
    for (const t of [a1, a2, b]) expect(env.tasks.get(t.id)!.state).toBe('PR_CREATED');

    const full = intervals(`${env.logFile}.slow`);
    expect(full.map((i) => i.task).sort()).toEqual([a1.id, a2.id, b.id].sort());
    const ofTask = (id: string) => full.find((i) => i.task === id)!;
    expect(overlaps(ofTask(a1.id), ofTask(a2.id))).toBe(false);
    // Exactly one of the same-project sessions had to queue.
    const waited = env.events.filter((e) => e.type === 'gate_results' && e.stage === 'g2' && e.waitedMs !== undefined);
    expect(waited).toHaveLength(1);
    expect([a1.id, a2.id]).toContain((waited[0] as { taskId: string }).taskId);
    // The other project's lock is independent.
    expect(env.events.some((e) => e.type === 'gate_results' && e.taskId === b.id && e.waitedMs !== undefined)).toBe(false);
    expect(env.audit.verify().ok).toBe(true);
  });

  it('maxPerProject 1: a second session of the same project waits while another project runs in parallel', async () => {
    const env = setup(`gates:\n  quick: [{ name: hold, run: "node gates/hold.mjs", timeout: 40 }]\n`, { maxParallel: 4, maxPerProject: 1 });
    const a1 = env.orchestrator.createTask({ projectId: env.repos[0]!.project.id, description: 'a1' });
    const a2 = env.orchestrator.createTask({ projectId: env.repos[0]!.project.id, description: 'a2' });
    const b = env.orchestrator.createTask({ projectId: env.repos[1]!.project.id, description: 'b' });
    await waitFor(() => heldCount(env) === 2);
    // a1 and b run; a2 is queued even though maxParallel has room.
    expect(env.orchestrator.slots()).toEqual({ running: 2, max: 4, queued: 1, waiting: 0 });
    expect(env.tasks.get(a2.id)!.state).toBe('CREATED');
    expect(env.tasks.get(a1.id)!.state).toBe('G1');
    expect(env.tasks.get(b.id)!.state).toBe('G1');
    await new Promise((r) => setTimeout(r, 150));
    expect(env.tasks.get(a2.id)!.state).toBe('CREATED');

    release(env);
    await env.orchestrator.whenIdle();
    for (const t of [a1, a2, b]) expect(env.tasks.get(t.id)!.state).toBe('PR_CREATED');
    const iv = intervals(env.logFile);
    const ia1 = iv.find((i) => i.task === a1.id)!;
    const ia2 = iv.find((i) => i.task === a2.id)!;
    const ib = iv.find((i) => i.task === b.id)!;
    expect(overlaps(ia1, ia2)).toBe(false);
    expect(ia2.start).toBeGreaterThanOrEqual(ia1.end);
    expect(overlaps(ia1, ib)).toBe(true);
    expect(env.audit.verify().ok).toBe(true);
  });
});
