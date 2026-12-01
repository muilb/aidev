import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeDecider, FakeGateRunner, FakeProvider, InMemorySkillRegistry, Orchestrator, AuditLog, ProjectStore, TaskStore, openDatabase, reviewJson } from '../../src/index.js';
import { GitWorkspace, compareUrlFromRemote, type GhClient } from '../../src/workspace/index.js';
import { tempDir } from '../helpers.js';

const dirs: string[] = [];
afterEach(() => void (dirs.length = 0));

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function setup(opts: { identity?: boolean } = {}) {
  const home = tempDir('aidev-ws-home-');
  const repo = tempDir('aidev-ws-repo-');
  dirs.push(home, repo);
  sh(repo, 'init', '-q', '-b', 'main');
  if (opts.identity !== false) {
    sh(repo, 'config', 'user.name', 'T');
    sh(repo, 'config', 'user.email', 't@example.com');
  }
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n');
  sh(repo, 'add', '-A');
  sh(repo, '-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-qm', 'init');
  return { home, repo };
}

class FakeGh implements GhClient {
  calls: { branch: string; title: string }[] = [];
  constructor(public ok = true, public fail = false) {}
  async available() { return this.ok; }
  async createPullRequest(i: { branch: string; title: string }) {
    if (this.fail) throw new Error('boom');
    this.calls.push(i);
    return 'https://github.com/acme/demo/pull/7';
  }
}

describe('GitWorkspace', () => {
  it('creates a worktree on aidev/<taskId> under home', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home });
    const h = await ws.create({ taskId: 't1', repoPath: repo });
    expect(h.branch).toBe('aidev/t1');
    expect(h.cwd).toBe(join(home, 'worktrees', 't1'));
    expect(existsSync(join(h.cwd, 'a.txt'))).toBe(true);
    expect(h.baseRef).toBe(sh(repo, 'rev-parse', 'HEAD'));
    await ws.remove(h, { deleteBranch: true });
    expect(existsSync(h.cwd)).toBe(false);
    expect(sh(repo, 'branch', '--list', 'aidev/t1')).toBe('');
  });

  it('diff counts added+deleted lines including uncommitted and untracked files', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home });
    const h = await ws.create({ taskId: 't2', repoPath: repo });
    writeFileSync(join(h.cwd, 'a.txt'), 'one\nTWO\nthree\nfour\n'); // +2 -1
    writeFileSync(join(h.cwd, 'b.txt'), 'x\ny\n'); // +2
    const d = await ws.diff(h);
    expect(d.files.sort()).toEqual(['a.txt', 'b.txt']);
    expect(d.linesChanged).toBe(5);
    expect(d.patch).toContain('+four');
    await ws.commit(h, 'c');
    expect((await ws.diff(h)).linesChanged).toBe(5);
  });

  it('commit returns null sha when nothing to commit, and works without configured identity', async () => {
    const { home, repo } = setup({ identity: false });
    const ws = new GitWorkspace({ home });
    const h = await ws.create({ taskId: 't3', repoPath: repo });
    expect(await ws.commit(h, 'empty')).toEqual({ sha: null });
    writeFileSync(join(h.cwd, 'n.txt'), 'n\n');
    const { sha } = await ws.commit(h, 'add n');
    expect(sha).toBe(sh(h.cwd, 'rev-parse', 'HEAD'));
    expect(await ws.commit(h, 'again')).toEqual({ sha: null });
  });

  it('refuses to push main/develop', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home, gh: new FakeGh() });
    for (const branch of ['main', 'develop']) {
      const h = { taskId: 'x', repoPath: repo, cwd: repo, branch, baseRef: 'HEAD' };
      await expect(ws.createPullRequest(h, { title: 't', body: 'b' })).rejects.toThrow(/protected/);
    }
  });

  it('falls back to a compare link when gh is unavailable (bare repo remote)', async () => {
    const { home, repo } = setup();
    const bare = tempDir('aidev-ws-bare-');
    dirs.push(bare);
    sh(bare, 'init', '-q', '--bare');
    sh(repo, 'remote', 'add', 'origin', 'git@github.com:acme/demo.git');
    sh(repo, 'config', `url.${bare}.insteadOf`, 'git@github.com:acme/demo.git');
    const ws = new GitWorkspace({ home, gh: new FakeGh(false) });
    const h = await ws.create({ taskId: 't4', repoPath: repo });
    writeFileSync(join(h.cwd, 'f.txt'), 'f\n');
    const pr = await ws.createPullRequest(h, { title: 'T', body: 'B' });
    expect(pr).toEqual({ kind: 'compare', url: 'https://github.com/acme/demo/compare/aidev/t4?expand=1' });
    expect(sh(bare, 'rev-parse', 'refs/heads/aidev/t4')).toBe(sh(h.cwd, 'rev-parse', 'HEAD'));
    expect(sh(bare, 'branch', '--list', 'main')).toBe('');
  });

  it('uses gh when available and a remote exists; falls back if gh fails', async () => {
    const { home, repo } = setup();
    const bare = tempDir('aidev-ws-bare-');
    dirs.push(bare);
    sh(bare, 'init', '-q', '--bare');
    sh(repo, 'remote', 'add', 'origin', bare);
    const gh = new FakeGh();
    const ws = new GitWorkspace({ home, gh });
    const h = await ws.create({ taskId: 't5', repoPath: repo });
    writeFileSync(join(h.cwd, 'g.txt'), 'g\n');
    expect(await ws.createPullRequest(h, { title: 'Title', body: 'B' })).toEqual({ kind: 'pr', url: 'https://github.com/acme/demo/pull/7' });
    expect(gh.calls).toMatchObject([{ branch: 'aidev/t5', title: 'Title', body: 'B' }]);
    gh.fail = true;
    const pr = await ws.createPullRequest(h, { title: 'Title', body: 'B' });
    expect(pr.kind).toBe('compare');
  });

  it('without a remote returns a local compare result and pushes nothing', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home, gh: new FakeGh() });
    const h = await ws.create({ taskId: 't6', repoPath: repo });
    const pr = await ws.createPullRequest(h, { title: 'T', body: 'B' });
    expect(pr.kind).toBe('compare');
    expect(pr.url.startsWith('file://')).toBe(true);
    expect(pr.url.endsWith('#aidev/t6')).toBe(true);
  });
});

describe('compareUrlFromRemote', () => {
  it.each([
    ['https://github.com/o/r.git', 'https://github.com/o/r/compare/aidev/x?expand=1'],
    ['https://user@github.com/o/r', 'https://github.com/o/r/compare/aidev/x?expand=1'],
    ['git@github.com:o/r.git', 'https://github.com/o/r/compare/aidev/x?expand=1'],
    ['ssh://git@github.com/o/r.git', 'https://github.com/o/r/compare/aidev/x?expand=1'],
    ['/tmp/some/bare', null],
  ])('%s', (remote, expected) => {
    expect(compareUrlFromRemote(remote, 'aidev/x')).toBe(expected);
  });
});

describe('e2e: FakeProvider + Orchestrator + GitWorkspace', () => {
  it('produces branch aidev/<taskId> with a commit containing the file', async () => {
    const { home, repo } = setup();
    const db = openDatabase({ path: join(home, 'aidev.db') });
    const tasks = new TaskStore(db);
    const projects = new ProjectStore(db);
    const provider = new FakeProvider({ phases: { plan: { finalText: '1. do it' }, implement: { files: { 'hello.txt': 'hi\n' }, finalText: 'done' }, review: { finalText: reviewJson('pass') } } });
    const orchestrator = new Orchestrator(
      {
        tasks,
        projects,
        audit: new AuditLog(db),
        implementer: provider,
        reviewer: provider,
        gates: new FakeGateRunner(),
        workspace: new GitWorkspace({ home, gh: new FakeGh(false) }),
        decider: new FakeDecider(),
        skills: new InMemorySkillRegistry([]),
      },
      { agentTimeoutMs: 10_000 },
    );
    const project = projects.create({ name: 'demo', path: repo });
    const t = orchestrator.createTask({ projectId: project.id, description: 'Add hello' });
    await orchestrator.whenIdle();
    const task = tasks.get(t.id)!;
    expect(task.state).toBe('PR_CREATED');
    expect(task.branch).toBe(`aidev/${t.id}`);
    expect(sh(repo, 'show', `${task.branch}:hello.txt`)).toBe('hi');
    expect(sh(repo, 'rev-list', '--count', `main..${task.branch}`)).not.toBe('0');
    expect(readFileSync(join(task.worktreePath!, 'hello.txt'), 'utf8')).toBe('hi\n');
    db.close();
  });
});
