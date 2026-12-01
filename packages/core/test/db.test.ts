import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ProjectStore, SCHEMA_VERSION, TaskStore, aidevHome, defaultDbPath, openDatabase, type Db } from '../src/index.js';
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
