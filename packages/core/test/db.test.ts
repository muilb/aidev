import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { CrossEventStore, ProjectStore, ProposalStore, SCHEMA_VERSION, TaskDepStore, TaskStore, aidevHome, defaultDbPath, openDatabase, type Db } from '../src/index.js';
import { tempDir } from './helpers.js';

let db: Db | undefined;
let dir: string;

afterEach(() => {
  db?.close();
  db = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('paths', () => {
  it('defaults to ~/.aidev and honours AIDEV_HOME (D-10)', () => {
    expect(aidevHome({})).toBe(join(homedir(), '.aidev'));
    expect(aidevHome({ AIDEV_HOME: 'some/dir' })).toBe(resolve('some/dir'));
    expect(defaultDbPath({ AIDEV_HOME: '/x/y' })).toBe(join(resolve('/x/y'), 'aidev.db'));
  });
});

describe('openDatabase', () => {
  it('creates <AIDEV_HOME>/aidev.db with the schema', () => {
    dir = tempDir();
    const home = join(dir, 'nested', 'home');
    db = openDatabase({ env: { AIDEV_HOME: home } });
    expect(existsSync(join(home, 'aidev.db'))).toBe(true);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    expect(tables).toEqual(expect.arrayContaining(['projects', 'tasks', 'audit_events']));
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
  });

  it('re-opening is idempotent', () => {
    dir = tempDir();
    const path = join(dir, 'aidev.db');
    openDatabase({ path }).close();
    db = openDatabase({ path });
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
  });
});

describe('migration 3 (B-005)', () => {
  it('upgrades a v2 database with data, keeping rows; new columns are NULL and round-trip', () => {
    dir = tempDir();
    const path = join(dir, 'old.db');
    const old = new Database(path);
    // Replay migrations 1 and 2 exactly as they were (user_version 2).
    old.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, project_id TEXT NOT NULL REFERENCES projects(id),
        description TEXT NOT NULL, skill TEXT, approve_plan INTEGER NOT NULL DEFAULT 0, approve_pr INTEGER NOT NULL DEFAULT 0,
        max_iterations INTEGER, state TEXT NOT NULL, iteration INTEGER NOT NULL DEFAULT 0, end_reason TEXT, end_detail TEXT,
        plan TEXT, branch TEXT, worktree_path TEXT, pr_url TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, ts TEXT NOT NULL, actor TEXT NOT NULL,
        type TEXT NOT NULL, payload TEXT NOT NULL, hash_prev TEXT NOT NULL, hash TEXT NOT NULL);
      ALTER TABLE tasks ADD COLUMN resolved_skill TEXT;
      ALTER TABLE tasks ADD COLUMN pr_kind TEXT;
      INSERT INTO projects VALUES ('p1', 'demo', '/repo', 't');
      INSERT INTO tasks (id, seq, project_id, description, state, created_at, updated_at) VALUES ('t1', 1, 'p1', 'old task', 'MERGED', 't', 't');
    `);
    old.pragma('user_version = 2');
    old.close();

    db = openDatabase({ path });
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION); // v2 → latest (was 3 before migration 4)
    const tasks = new TaskStore(db);
    expect(tasks.get('t1')).toMatchObject({
      description: 'old task',
      implementerProvider: null,
      implementerModel: null,
      implementerEffort: null,
      reviewerProvider: null,
      reviewerModel: null,
      reviewerEffort: null,
    });
    const t = tasks.create({
      projectId: 'p1',
      description: 'new',
      implementerProvider: 'claude',
      implementerModel: 'im',
      implementerEffort: 'high',
      reviewerProvider: 'codex',
      reviewerModel: 'rm',
      reviewerEffort: 'low',
    });
    expect(tasks.get(t.id)).toMatchObject({
      implementerProvider: 'claude',
      implementerModel: 'im',
      implementerEffort: 'high',
      reviewerProvider: 'codex',
      reviewerModel: 'rm',
      reviewerEffort: 'low',
    });
  });
});

describe('migration 4 (B-018)', () => {
  it('upgrades a v3 database with data; baseline is write-once and not part of Task', () => {
    dir = tempDir();
    const path = join(dir, 'old.db');
    const old = new Database(path);
    // Replay migrations 1–3 exactly as they were (user_version 3).
    old.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, project_id TEXT NOT NULL REFERENCES projects(id),
        description TEXT NOT NULL, skill TEXT, approve_plan INTEGER NOT NULL DEFAULT 0, approve_pr INTEGER NOT NULL DEFAULT 0,
        max_iterations INTEGER, state TEXT NOT NULL, iteration INTEGER NOT NULL DEFAULT 0, end_reason TEXT, end_detail TEXT,
        plan TEXT, branch TEXT, worktree_path TEXT, pr_url TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, ts TEXT NOT NULL, actor TEXT NOT NULL,
        type TEXT NOT NULL, payload TEXT NOT NULL, hash_prev TEXT NOT NULL, hash TEXT NOT NULL);
      ALTER TABLE tasks ADD COLUMN resolved_skill TEXT;
      ALTER TABLE tasks ADD COLUMN pr_kind TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_provider TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_model TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_effort TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_provider TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_model TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_effort TEXT;
      INSERT INTO projects VALUES ('p1', 'demo', '/repo', 't');
      INSERT INTO tasks (id, seq, project_id, description, state, end_reason, worktree_path, implementer_model, created_at, updated_at)
        VALUES ('t1', 1, 'p1', 'old task', 'FAILED', 'agent_error', '/wt/t1', 'opus', 't', 't');
    `);
    old.pragma('user_version = 3');
    old.close();

    db = openDatabase({ path });
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION); // v3 → latest (was 4 before migration 5)
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(4);
    const tasks = new TaskStore(db);
    const t1 = tasks.get('t1')!;
    expect(t1).toMatchObject({ description: 'old task', state: 'FAILED', worktreePath: '/wt/t1', implementerModel: 'opus', implementerSessionId: null, baseRef: null });
    expect(t1).not.toHaveProperty('gateBaseline');
    expect(tasks.getGateBaseline('t1')).toBeNull();

    expect(tasks.update('t1', { implementerSessionId: 'sess-1', baseRef: 'abc123' })).toMatchObject({ implementerSessionId: 'sess-1', baseRef: 'abc123' });
    expect(tasks.setGateBaseline('t1', '{"v":1}')).toBe(true);
    expect(tasks.setGateBaseline('t1', '{"v":2}')).toBe(false);
    expect(tasks.getGateBaseline('t1')).toBe('{"v":1}');
    expect(tasks.list()[0]).not.toHaveProperty('gateBaseline');
    expect(tasks.getGateBaseline('missing')).toBeNull();
  });
});

describe('stores', () => {
  it('creates, lists and updates projects and tasks', () => {
    db = openDatabase({ path: ':memory:' });
    const projects = new ProjectStore(db);
    const tasks = new TaskStore(db);
    const p = projects.create({ name: 'demo', path: '/repo' });
    expect(projects.get(p.id)).toEqual(p);
    expect(projects.list()).toHaveLength(1);

    const t1 = tasks.create({ projectId: p.id, description: 'one', approvePR: true });
    const t2 = tasks.create({ projectId: p.id, description: 'two', maxIterations: 3 });
    expect(t1).toMatchObject({ state: 'CREATED', approvePR: true, approvePlan: false, maxIterations: null, seq: 1 });
    expect(t2).toMatchObject({ seq: 2, maxIterations: 3 });

    expect(t1).toMatchObject({ skill: null, resolvedSkill: null, prKind: null });
    expect(tasks.update(t2.id, { resolvedSkill: 'fix-bug', prKind: 'compare' })).toMatchObject({ resolvedSkill: 'fix-bug', prKind: 'compare' });
    const u = tasks.update(t1.id, { state: 'FAILED', endReason: 'stuck', iteration: 2 });
    expect(u).toMatchObject({ state: 'FAILED', endReason: 'stuck', iteration: 2 });
    expect(tasks.list({ states: ['CREATED'] }).map((t) => t.id)).toEqual([t2.id]);
    expect(tasks.list({ projectId: p.id })).toHaveLength(2);
    expect(() => tasks.create({ projectId: 'nope', description: 'x' })).toThrow();
  });
});

describe('migration 5 (B-023)', () => {
  it('upgrades a v4 database with data; fork columns default to null and round-trip', () => {
    dir = tempDir();
    const path = join(dir, 'old.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, project_id TEXT NOT NULL REFERENCES projects(id),
        description TEXT NOT NULL, skill TEXT, approve_plan INTEGER NOT NULL DEFAULT 0, approve_pr INTEGER NOT NULL DEFAULT 0,
        max_iterations INTEGER, state TEXT NOT NULL, iteration INTEGER NOT NULL DEFAULT 0, end_reason TEXT, end_detail TEXT,
        plan TEXT, branch TEXT, worktree_path TEXT, pr_url TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, ts TEXT NOT NULL, actor TEXT NOT NULL,
        type TEXT NOT NULL, payload TEXT NOT NULL, hash_prev TEXT NOT NULL, hash TEXT NOT NULL);
      ALTER TABLE tasks ADD COLUMN resolved_skill TEXT;
      ALTER TABLE tasks ADD COLUMN pr_kind TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_provider TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_model TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_effort TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_provider TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_model TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_effort TEXT;
      ALTER TABLE tasks ADD COLUMN gate_baseline TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_session_id TEXT;
      ALTER TABLE tasks ADD COLUMN base_ref TEXT;
      INSERT INTO projects VALUES ('p1', 'demo', '/repo', 't');
      INSERT INTO tasks (id, seq, project_id, description, state, base_ref, gate_baseline, created_at, updated_at)
        VALUES ('t1', 1, 'p1', 'old task', 'PR_CREATED', 'abc', '{"v":1}', 't', 't');
    `);
    old.pragma('user_version = 4');
    old.close();

    db = openDatabase({ path });
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(5);
    const tasks = new TaskStore(db);
    expect(tasks.get('t1')).toMatchObject({ description: 'old task', baseRef: 'abc', forkedFrom: null, forkPoint: null });
    expect(tasks.getGateBaseline('t1')).toBe('{"v":1}');
    const f = tasks.create({ projectId: 'p1', description: 'fork', forkedFrom: 't1', forkPoint: 'def' });
    expect(tasks.get(f.id)).toMatchObject({ forkedFrom: 't1', forkPoint: 'def' });
  });
});

describe('migration 6 (B-051)', () => {
  it('upgrades a v5 database with data; flow defaults to null (= standard) and round-trips', () => {
    dir = tempDir();
    const path = join(dir, 'old.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, project_id TEXT NOT NULL REFERENCES projects(id),
        description TEXT NOT NULL, skill TEXT, approve_plan INTEGER NOT NULL DEFAULT 0, approve_pr INTEGER NOT NULL DEFAULT 0,
        max_iterations INTEGER, state TEXT NOT NULL, iteration INTEGER NOT NULL DEFAULT 0, end_reason TEXT, end_detail TEXT,
        plan TEXT, branch TEXT, worktree_path TEXT, pr_url TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, ts TEXT NOT NULL, actor TEXT NOT NULL,
        type TEXT NOT NULL, payload TEXT NOT NULL, hash_prev TEXT NOT NULL, hash TEXT NOT NULL);
      ALTER TABLE tasks ADD COLUMN resolved_skill TEXT;
      ALTER TABLE tasks ADD COLUMN pr_kind TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_provider TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_model TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_effort TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_provider TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_model TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_effort TEXT;
      ALTER TABLE tasks ADD COLUMN gate_baseline TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_session_id TEXT;
      ALTER TABLE tasks ADD COLUMN base_ref TEXT;
      ALTER TABLE tasks ADD COLUMN forked_from TEXT;
      ALTER TABLE tasks ADD COLUMN fork_point TEXT;
      INSERT INTO projects VALUES ('p1', 'demo', '/repo', 't');
      INSERT INTO tasks (id, seq, project_id, description, state, fork_point, created_at, updated_at)
        VALUES ('t1', 1, 'p1', 'old task', 'PR_CREATED', 'abc', 't', 't');
    `);
    old.pragma('user_version = 5');
    old.close();

    db = openDatabase({ path });
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(6);
    const tasks = new TaskStore(db);
    expect(tasks.get('t1')).toMatchObject({ description: 'old task', forkPoint: 'abc', flow: null });
    expect(tasks.create({ projectId: 'p1', description: 'plain' }).flow).toBeNull();
    const q = tasks.create({ projectId: 'p1', description: 'quick one', flow: 'quick' });
    expect(tasks.get(q.id)!.flow).toBe('quick');
    expect(tasks.list().map((t) => t.flow)).toEqual([null, null, 'quick']);
  });
});

describe('migration 7 (B-054)', () => {
  it('upgrades a v6 database; flow_def defaults to null and round-trips', () => {
    dir = tempDir();
    const path = join(dir, 'old.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, project_id TEXT NOT NULL REFERENCES projects(id),
        description TEXT NOT NULL, skill TEXT, approve_plan INTEGER NOT NULL DEFAULT 0, approve_pr INTEGER NOT NULL DEFAULT 0,
        max_iterations INTEGER, state TEXT NOT NULL, iteration INTEGER NOT NULL DEFAULT 0, end_reason TEXT, end_detail TEXT,
        plan TEXT, branch TEXT, worktree_path TEXT, pr_url TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, ts TEXT NOT NULL, actor TEXT NOT NULL,
        type TEXT NOT NULL, payload TEXT NOT NULL, hash_prev TEXT NOT NULL, hash TEXT NOT NULL);
      ALTER TABLE tasks ADD COLUMN resolved_skill TEXT;
      ALTER TABLE tasks ADD COLUMN pr_kind TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_provider TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_model TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_effort TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_provider TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_model TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_effort TEXT;
      ALTER TABLE tasks ADD COLUMN gate_baseline TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_session_id TEXT;
      ALTER TABLE tasks ADD COLUMN base_ref TEXT;
      ALTER TABLE tasks ADD COLUMN forked_from TEXT;
      ALTER TABLE tasks ADD COLUMN fork_point TEXT;
      ALTER TABLE tasks ADD COLUMN flow TEXT;
      INSERT INTO projects VALUES ('p1', 'demo', '/repo', 't');
      INSERT INTO tasks (id, seq, project_id, description, state, flow, created_at, updated_at)
        VALUES ('t1', 1, 'p1', 'old task', 'PR_CREATED', 'quick', 't', 't');
    `);
    old.pragma('user_version = 6');
    old.close();

    db = openDatabase({ path });
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(7);
    const tasks = new TaskStore(db);
    expect(tasks.get('t1')).toMatchObject({ description: 'old task', flow: 'quick', flowDef: null });
    const def = JSON.stringify({ name: 'x', description: 'd', steps: [] });
    const t = tasks.create({ projectId: 'p1', description: 'override', flowDef: def });
    expect(tasks.get(t.id)).toMatchObject({ flow: null, flowDef: def });
    expect(tasks.update(t.id, { flow: 'quick' }).flow).toBe('quick');
  });
});

describe('migration 8 (B-057)', () => {
  it('upgrades a v7 database with data; cross_events is created empty and CrossEventStore round-trips', () => {
    dir = tempDir();
    const path = join(dir, 'old.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, project_id TEXT NOT NULL REFERENCES projects(id),
        description TEXT NOT NULL, skill TEXT, approve_plan INTEGER NOT NULL DEFAULT 0, approve_pr INTEGER NOT NULL DEFAULT 0,
        max_iterations INTEGER, state TEXT NOT NULL, iteration INTEGER NOT NULL DEFAULT 0, end_reason TEXT, end_detail TEXT,
        plan TEXT, branch TEXT, worktree_path TEXT, pr_url TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, ts TEXT NOT NULL, actor TEXT NOT NULL,
        type TEXT NOT NULL, payload TEXT NOT NULL, hash_prev TEXT NOT NULL, hash TEXT NOT NULL);
      ALTER TABLE tasks ADD COLUMN resolved_skill TEXT;
      ALTER TABLE tasks ADD COLUMN pr_kind TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_provider TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_model TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_effort TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_provider TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_model TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_effort TEXT;
      ALTER TABLE tasks ADD COLUMN gate_baseline TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_session_id TEXT;
      ALTER TABLE tasks ADD COLUMN base_ref TEXT;
      ALTER TABLE tasks ADD COLUMN forked_from TEXT;
      ALTER TABLE tasks ADD COLUMN fork_point TEXT;
      ALTER TABLE tasks ADD COLUMN flow TEXT;
      ALTER TABLE tasks ADD COLUMN flow_def TEXT;
      INSERT INTO projects VALUES ('p1', 'demo', '/repo', 't');
      INSERT INTO tasks (id, seq, project_id, description, state, flow, created_at, updated_at)
        VALUES ('t1', 1, 'p1', 'old task', 'PR_CREATED', 'quick', 't', 't');
      INSERT INTO audit_events (task_id, ts, actor, type, payload, hash_prev, hash) VALUES ('t1', 't', 'user', 'task_created', '{}', '', 'h');
    `);
    old.pragma('user_version = 7');
    old.close();

    db = openDatabase({ path });
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(8);
    expect(new TaskStore(db).get('t1')).toMatchObject({ description: 'old task', flow: 'quick', state: 'PR_CREATED' });
    expect((db.prepare('SELECT COUNT(*) AS n FROM audit_events').get() as { n: number }).n).toBe(1);
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'cross_events'").all() as { name: string }[]).map((r) => r.name);
    expect(indexes).toEqual(expect.arrayContaining(['cross_events_kind_status', 'cross_events_status']));

    const store = new CrossEventStore(db);
    expect(store.list()).toEqual([]);
    const o = store.create({ kind: 'overlap', taskIds: ['t2', 't1', 't2'], payload: { projectId: 'p1', files: ['api.ts'] } });
    expect(o).toMatchObject({ kind: 'overlap', taskIds: ['t1', 't2'], status: 'open', decision: null, payload: { projectId: 'p1', files: ['api.ts'] } });
    const h = store.create({ kind: 'handoff', taskIds: ['t3', 't1'], payload: { finding: 'F1' } });
    expect(store.get(o.id)).toEqual(o);
    expect(store.get(999)).toBeUndefined();
    expect(store.list({ taskId: 't1' }).map((e) => e.id)).toEqual([o.id, h.id]);
    expect(store.list({ taskId: 't2' }).map((e) => e.id)).toEqual([o.id]);
    expect(store.list({ taskIds: ['t2', 't1'] }).map((e) => e.id)).toEqual([o.id]);
    expect(store.list({ kind: 'handoff' }).map((e) => e.id)).toEqual([h.id]);

    const decided = store.update(o.id, { status: 'resolved', decision: { action: 'sequence', by: 'user' } });
    expect(decided).toMatchObject({ status: 'resolved', decision: { action: 'sequence', by: 'user' }, payload: { files: ['api.ts'] } });
    expect(store.list({ status: 'open' }).map((e) => e.id)).toEqual([h.id]);
    expect(store.list({ status: ['open', 'resolved'] }).map((e) => e.id)).toEqual([o.id, h.id]);
    expect(store.list({ kind: 'overlap', status: 'open' })).toEqual([]);
    expect(store.update(o.id, { payload: { projectId: 'p1', files: ['a', 'b'] }, decision: null })).toMatchObject({ decision: null, status: 'resolved', payload: { files: ['a', 'b'] } });
    expect(() => store.update(999, { status: 'dismissed' })).toThrow(/not found/);
  });
});

describe('migration 9 (B-058)', () => {
  it('upgrades a v8 database with data; task_deps is created empty and TaskDepStore round-trips', () => {
    dir = tempDir();
    const path = join(dir, 'old.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, project_id TEXT NOT NULL REFERENCES projects(id),
        description TEXT NOT NULL, skill TEXT, approve_plan INTEGER NOT NULL DEFAULT 0, approve_pr INTEGER NOT NULL DEFAULT 0,
        max_iterations INTEGER, state TEXT NOT NULL, iteration INTEGER NOT NULL DEFAULT 0, end_reason TEXT, end_detail TEXT,
        plan TEXT, branch TEXT, worktree_path TEXT, pr_url TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, ts TEXT NOT NULL, actor TEXT NOT NULL,
        type TEXT NOT NULL, payload TEXT NOT NULL, hash_prev TEXT NOT NULL, hash TEXT NOT NULL);
      ALTER TABLE tasks ADD COLUMN resolved_skill TEXT;
      ALTER TABLE tasks ADD COLUMN pr_kind TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_provider TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_model TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_effort TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_provider TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_model TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_effort TEXT;
      ALTER TABLE tasks ADD COLUMN gate_baseline TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_session_id TEXT;
      ALTER TABLE tasks ADD COLUMN base_ref TEXT;
      ALTER TABLE tasks ADD COLUMN forked_from TEXT;
      ALTER TABLE tasks ADD COLUMN fork_point TEXT;
      ALTER TABLE tasks ADD COLUMN flow TEXT;
      ALTER TABLE tasks ADD COLUMN flow_def TEXT;
      CREATE TABLE cross_events (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, task_ids TEXT NOT NULL, payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open', decision TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO projects VALUES ('p1', 'demo', '/repo', 't');
      INSERT INTO tasks (id, seq, project_id, description, state, created_at, updated_at) VALUES ('t1', 1, 'p1', 'old task', 'PR_CREATED', 't', 't');
      INSERT INTO cross_events (kind, task_ids, payload, created_at, updated_at) VALUES ('overlap', '["t1","t2"]', '{}', 't', 't');
    `);
    old.pragma('user_version = 8');
    old.close();

    db = openDatabase({ path });
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(9);
    expect(new TaskStore(db).get('t1')).toMatchObject({ description: 'old task', state: 'PR_CREATED' });
    expect(new CrossEventStore(db).list()).toHaveLength(1);

    const store = new TaskDepStore(db);
    expect(store.list()).toEqual([]);
    expect(store.set('t2', 't1', 'after')).toMatchObject({ taskId: 't2', dependsOn: 't1', kind: 'after' });
    store.set('t3', 't1', 'stack');
    expect(store.set('t2', 't1', 'stack').kind).toBe('stack'); // same pair → kind changes, no second row
    expect(store.list({ dependsOn: 't1' }).map((d) => [d.taskId, d.kind])).toEqual([
      ['t2', 'stack'],
      ['t3', 'stack'],
    ]);
    expect(store.list({ taskId: 't3' })).toHaveLength(1);
    expect(() => db!.prepare("INSERT INTO task_deps VALUES ('t4', 't1', 'before', 't')").run()).toThrow(/CHECK/);
    expect(store.remove('t2', 't1')).toBe(true);
    expect(store.remove('t2', 't1')).toBe(false);
    expect(store.list().map((d) => d.taskId)).toEqual(['t3']);
  });
});

describe('migration 10 (B-063)', () => {
  it('upgrades a v9 database: tasks get parent_task_id (NULL) and kind (session); proposals round-trips', () => {
    dir = tempDir();
    const path = join(dir, 'old.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, project_id TEXT NOT NULL REFERENCES projects(id),
        description TEXT NOT NULL, skill TEXT, approve_plan INTEGER NOT NULL DEFAULT 0, approve_pr INTEGER NOT NULL DEFAULT 0,
        max_iterations INTEGER, state TEXT NOT NULL, iteration INTEGER NOT NULL DEFAULT 0, end_reason TEXT, end_detail TEXT,
        plan TEXT, branch TEXT, worktree_path TEXT, pr_url TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, ts TEXT NOT NULL, actor TEXT NOT NULL,
        type TEXT NOT NULL, payload TEXT NOT NULL, hash_prev TEXT NOT NULL, hash TEXT NOT NULL);
      ALTER TABLE tasks ADD COLUMN resolved_skill TEXT;
      ALTER TABLE tasks ADD COLUMN pr_kind TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_provider TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_model TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_effort TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_provider TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_model TEXT;
      ALTER TABLE tasks ADD COLUMN reviewer_effort TEXT;
      ALTER TABLE tasks ADD COLUMN gate_baseline TEXT;
      ALTER TABLE tasks ADD COLUMN implementer_session_id TEXT;
      ALTER TABLE tasks ADD COLUMN base_ref TEXT;
      ALTER TABLE tasks ADD COLUMN forked_from TEXT;
      ALTER TABLE tasks ADD COLUMN fork_point TEXT;
      ALTER TABLE tasks ADD COLUMN flow TEXT;
      ALTER TABLE tasks ADD COLUMN flow_def TEXT;
      CREATE TABLE cross_events (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, task_ids TEXT NOT NULL, payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open', decision TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE task_deps (task_id TEXT NOT NULL, depends_on TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('after', 'stack')),
        created_at TEXT NOT NULL, PRIMARY KEY (task_id, depends_on));
      INSERT INTO projects VALUES ('p1', 'demo', '/repo', 't');
      INSERT INTO tasks (id, seq, project_id, description, state, created_at, updated_at) VALUES ('t1', 1, 'p1', 'old task', 'PR_CREATED', 't', 't');
    `);
    old.pragma('user_version = 9');
    old.close();

    db = openDatabase({ path });
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(10);
    const tasks = new TaskStore(db);
    expect(tasks.get('t1')).toMatchObject({ description: 'old task', parentTaskId: null, kind: 'session' });
    const coord = tasks.create({ projectId: 'p1', description: 'epic', kind: 'coordinator' });
    const child = tasks.create({ projectId: 'p1', description: 'part', parentTaskId: coord.id });
    expect(tasks.get(coord.id)).toMatchObject({ kind: 'coordinator', parentTaskId: null });
    expect(tasks.list({ parentTaskId: coord.id }).map((t) => t.id)).toEqual([child.id]);

    const store = new ProposalStore(db);
    expect(store.list()).toEqual([]);
    const p = store.create({ coordinatorTaskId: coord.id, kind: 'brief', payload: { text: 'hi' } });
    expect(p).toMatchObject({ status: 'open', payload: { text: 'hi' }, decision: null, decidedAt: null });
    store.create({ coordinatorTaskId: 'other', kind: 'stack', payload: { taskId: 'a', on: 'b' } });
    expect(store.list({ coordinatorTaskId: coord.id }).map((x) => x.id)).toEqual([p.id]);
    expect(store.decide(p.id, 'approved', { acknowledged: true })).toBe(true);
    expect(store.decide(p.id, 'rejected', {})).toBe(false); // already decided
    expect(store.get(p.id)).toMatchObject({ status: 'approved', decision: { acknowledged: true } });
    expect(store.list({ status: 'open' })).toHaveLength(1);
    expect(() => db!.prepare("INSERT INTO proposals (coordinator_task_id, kind, payload, created_at) VALUES ('x', 'nope', '{}', 't')").run()).toThrow(/CHECK/);
    expect(() => db!.prepare("INSERT INTO proposals (coordinator_task_id, kind, payload, status, created_at) VALUES ('x', 'brief', '{}', 'done', 't')").run()).toThrow(/CHECK/);
  });
});
