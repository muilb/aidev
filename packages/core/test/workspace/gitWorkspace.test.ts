import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FakeDecider, FakeGateRunner, FakeProvider, InMemorySkillRegistry, Orchestrator, AuditLog, ProjectStore, TaskStore, openDatabase, reviewJson } from '../../src/index.js';
import { GitError, GitWorkspace, cleanEnv, compareUrlFromRemote, isGitLockError, retryOnGitLock, type GhClient } from '../../src/workspace/index.js';
import { tempDir } from '../helpers.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// Isolate from the machine's git configuration.
const saved = { g: process.env.GIT_CONFIG_GLOBAL, n: process.env.GIT_CONFIG_NOSYSTEM };
let emptyCfgDir: string;
beforeAll(() => {
  emptyCfgDir = tempDir('aidev-ws-cfg-');
  writeFileSync(join(emptyCfgDir, 'gitconfig'), '');
  process.env.GIT_CONFIG_GLOBAL = join(emptyCfgDir, 'gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
});
afterAll(() => {
  if (saved.g === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = saved.g;
  if (saved.n === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = saved.n;
  rmSync(emptyCfgDir, { recursive: true, force: true });
});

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
  calls: { branch: string; title: string; base?: string }[] = [];
  constructor(public ok = true, public fail = false) {}
  async available() { return this.ok; }
  async createPullRequest(i: { branch: string; title: string; body: string; base?: string }) {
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

  it('diff counts added+deleted lines of committed changes only (D-85)', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home });
    const h = await ws.create({ taskId: 't2', repoPath: repo });
    writeFileSync(join(h.cwd, 'a.txt'), 'one\nTWO\nthree\nfour\n'); // +2 -1
    writeFileSync(join(h.cwd, 'b.txt'), 'x\ny\n'); // +2
    expect(await ws.diff(h)).toEqual({ patch: '', files: [], linesChanged: 0 });
    await ws.commit(h, 'c');
    const d = await ws.diff(h);
    expect(d.files.sort()).toEqual(['a.txt', 'b.txt']);
    expect(d.linesChanged).toBe(5);
    expect(d.patch).toContain('+four');
    writeFileSync(join(h.cwd, 'untracked.txt'), 'u\n');
    expect((await ws.diff(h)).files.sort()).toEqual(['a.txt', 'b.txt']);
  });

  it('commit returns null sha when nothing to commit, and works without configured identity', async () => {
    const { home, repo } = setup({ identity: false });
    const ws = new GitWorkspace({ home });
    const h = await ws.create({ taskId: 't3', repoPath: repo });
    expect(await ws.commit(h, 'empty')).toEqual({ sha: null });
    writeFileSync(join(h.cwd, 'n.txt'), 'n\n');
    const { sha } = await ws.commit(h, 'add n');
    expect(sha).toBe(sh(h.cwd, 'rev-parse', 'HEAD'));
    expect(sh(h.cwd, 'log', '-1', '--format=%an <%ae>')).toBe('aidev <aidev@localhost>');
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
    sh(bare, 'init', '-q', '--bare', '-b', 'main');
    sh(repo, 'remote', 'add', 'origin', 'git@github.com:acme/demo.git');
    sh(repo, 'config', `url.${bare}.insteadOf`, 'git@github.com:acme/demo.git');
    const ws = new GitWorkspace({ home, gh: new FakeGh(false) });
    const h = await ws.create({ taskId: 't4', repoPath: repo });
    sh(repo, 'push', '-q', 'origin', 'main');
    writeFileSync(join(h.cwd, 'f.txt'), 'f\n');
    await ws.commit(h, 'f');
    expect(h.baseBranch).toBe('main');
    const pr = await ws.createPullRequest(h, { title: 'T', body: 'B' });
    expect(pr).toEqual({ kind: 'compare', url: 'https://github.com/acme/demo/compare/main...aidev/t4?expand=1' });
    expect(sh(bare, 'rev-parse', 'refs/heads/aidev/t4')).toBe(sh(h.cwd, 'rev-parse', 'HEAD'));
    // Only the task branch was pushed by the app (main was pushed by the test itself, unchanged).
    expect(sh(bare, 'for-each-ref', '--format=%(refname)').split('\n').sort()).toEqual(['refs/heads/aidev/t4', 'refs/heads/main']);
    expect(sh(bare, 'rev-parse', 'refs/heads/main')).toBe(sh(repo, 'rev-parse', 'main'));
  });

  it('uses gh when available and a remote exists; falls back if gh fails', async () => {
    const { home, repo } = setup();
    const bare = tempDir('aidev-ws-bare-');
    dirs.push(bare);
    sh(bare, 'init', '-q', '--bare', '-b', 'main');
    sh(repo, 'remote', 'add', 'origin', bare);
    sh(repo, 'push', '-q', 'origin', 'main');
    const gh = new FakeGh();
    const ws = new GitWorkspace({ home, gh });
    const h = await ws.create({ taskId: 't5', repoPath: repo });
    writeFileSync(join(h.cwd, 'g.txt'), 'g\n');
    expect(await ws.createPullRequest(h, { title: 'Title', body: 'B' })).toEqual({ kind: 'pr', url: 'https://github.com/acme/demo/pull/7' });
    expect(gh.calls).toMatchObject([{ branch: 'aidev/t5', title: 'Title', body: 'B', base: 'main' }]);
    gh.fail = true;
    const pr = await ws.createPullRequest(h, { title: 'Title', body: 'B' });
    expect(pr).toMatchObject({ kind: 'compare', note: 'boom' });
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

describe('GitWorkspace restore / baseBranch / ancestry (D-85, D-88, D-90)', () => {
  it('restore discards untracked and modified files, keeps ignored ones, reports what it discarded', async () => {
    const { home, repo } = setup();
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
    sh(repo, 'add', '-A');
    sh(repo, 'commit', '-qm', 'ignore');
    const ws = new GitWorkspace({ home });
    const h = await ws.create({ taskId: 'rs1', repoPath: repo });
    expect(await ws.restore(h)).toEqual({ discarded: [] });
    mkdirSync(join(h.cwd, 'coverage'));
    writeFileSync(join(h.cwd, 'coverage', 'lcov.info'), 'x');
    writeFileSync(join(h.cwd, 'a.txt'), 'formatted\n');
    mkdirSync(join(h.cwd, 'node_modules'));
    writeFileSync(join(h.cwd, 'node_modules', 'dep.js'), 'x');
    const r = await ws.restore(h);
    expect(r.discarded.sort()).toEqual(['a.txt', 'coverage/lcov.info']);
    expect(existsSync(join(h.cwd, 'coverage'))).toBe(false);
    expect(readFileSync(join(h.cwd, 'a.txt'), 'utf8')).toBe('one\ntwo\nthree\n');
    expect(existsSync(join(h.cwd, 'node_modules', 'dep.js'))).toBe(true);
  });

  it('createPullRequest makes no commit of its own: a dirty tree is restored, not pushed', async () => {
    const { home, repo } = setup();
    const bare = tempDir('aidev-ws-bare-');
    dirs.push(bare);
    sh(bare, 'init', '-q', '--bare', '-b', 'main');
    sh(repo, 'remote', 'add', 'origin', bare);
    const ws = new GitWorkspace({ home, gh: new FakeGh(false) });
    const h = await ws.create({ taskId: 'np1', repoPath: repo });
    writeFileSync(join(h.cwd, 'work.txt'), 'w\n');
    await ws.commit(h, 'work');
    const head = sh(h.cwd, 'rev-parse', 'HEAD');
    writeFileSync(join(h.cwd, 'artifact.txt'), 'gate output\n');
    writeFileSync(join(h.cwd, 'a.txt'), 'rewritten\n');
    await ws.createPullRequest(h, { title: 'T', body: 'B' });
    expect(sh(h.cwd, 'rev-parse', 'HEAD')).toBe(head);
    expect(sh(bare, 'rev-parse', 'refs/heads/aidev/np1')).toBe(head);
    expect(existsSync(join(h.cwd, 'artifact.txt'))).toBe(false);
  });

  it('records baseBranch (checked-out branch, explicit branch base, undefined when detached)', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home });
    expect((await ws.create({ taskId: 'bb1', repoPath: repo })).baseBranch).toBe('main');
    sh(repo, 'branch', 'develop');
    expect((await ws.create({ taskId: 'bb2', repoPath: repo, baseRef: 'develop' })).baseBranch).toBe('develop');
    expect((await ws.create({ taskId: 'bb3', repoPath: repo, baseRef: 'HEAD' })).baseBranch).toBeUndefined();
    sh(repo, 'checkout', '-q', '--detach');
    expect((await ws.create({ taskId: 'bb4', repoPath: repo })).baseBranch).toBeUndefined();
  });

  it('commit fails when baseRef is no longer an ancestor of HEAD', async () => {
    const { home, repo } = setup();
    writeFileSync(join(repo, 'b.txt'), 'b\n');
    sh(repo, 'add', '-A');
    sh(repo, 'commit', '-qm', 'second');
    const ws = new GitWorkspace({ home });
    const h = await ws.create({ taskId: 'an1', repoPath: repo });
    sh(h.cwd, 'reset', '-q', '--hard', 'HEAD~1');
    writeFileSync(join(h.cwd, 'c.txt'), 'c\n');
    await expect(ws.commit(h, 'm')).rejects.toThrow(/no longer an ancestor/);
  });

  it('omits the base when it does not exist on the remote (D-93)', async () => {
    const { home, repo } = setup();
    const bare = tempDir('aidev-ws-bare-');
    dirs.push(bare);
    sh(bare, 'init', '-q', '--bare', '-b', 'main');
    sh(repo, 'remote', 'add', 'origin', 'git@github.com:acme/demo.git');
    sh(repo, 'config', `url.${bare}.insteadOf`, 'git@github.com:acme/demo.git');
    const gh = new FakeGh();
    const h = await new GitWorkspace({ home, gh }).create({ taskId: 'mb1', repoPath: repo });
    expect(h.baseBranch).toBe('main');
    writeFileSync(join(h.cwd, 'f.txt'), 'f\n');
    const ws = new GitWorkspace({ home, gh });
    await ws.commit(h, 'f');
    await ws.createPullRequest(h, { title: 'T', body: 'B' });
    expect(gh.calls[0]!.base).toBeUndefined();
    const noGhWs = new GitWorkspace({ home, gh: new FakeGh(false) });
    expect((await noGhWs.createPullRequest(h, { title: 'T', body: 'B' })).url).toBe('https://github.com/acme/demo/compare/aidev/mb1?expand=1');
  });

  it('compare link uses base...branch when the base is known', () => {
    expect(compareUrlFromRemote('git@github.com:o/r.git', 'aidev/x', 'release/1.0')).toBe('https://github.com/o/r/compare/release/1.0...aidev/x?expand=1');
  });
});

describe('compareUrlFromRemote', () => {
  it.each([
    ['https://github.com/o/r.git', 'https://github.com/o/r/compare/aidev/x?expand=1'],
    ['https://user@github.com/o/r', 'https://github.com/o/r/compare/aidev/x?expand=1'],
    ['git@github.com:o/r.git', 'https://github.com/o/r/compare/aidev/x?expand=1'],
    ['ssh://git@github.com/o/r.git', 'https://github.com/o/r/compare/aidev/x?expand=1'],
    ['https://x-access-token:ghp_secret@github.com/o/r.git', 'https://github.com/o/r/compare/aidev/x?expand=1'],
    ['https://user:p@ss@github.com/o/r.git', 'https://github.com/o/r/compare/aidev/x?expand=1'],
    ['https://ghe.example.com:8443/o/r.git', 'https://ghe.example.com:8443/o/r/compare/aidev/x?expand=1'],
    ['ssh://git@ghe.example.com:2222/o/r.git', 'https://ghe.example.com/o/r/compare/aidev/x?expand=1'],
    ['git@[2001:db8::1]:o/r.git', 'https://[2001:db8::1]/o/r/compare/aidev/x?expand=1'],
    ['ssh://git@[2001:db8::1]/o/r.git', 'https://[2001:db8::1]/o/r/compare/aidev/x?expand=1'],
    ['/tmp/some/bare', null],
    ['file:///tmp/some/bare', null],
  ])('%s', (remote, expected) => {
    const out = compareUrlFromRemote(remote, 'aidev/x');
    expect(out).toBe(expected);
    expect(out ?? '').not.toMatch(/secret|p@ss|x-access/);
  });
});

describe('cleanEnv', () => {
  it('strips repo-redirecting variables and disables prompts', () => {
    const env = cleanEnv({ GIT_DIR: 'x', GIT_WORK_TREE: 'x', GIT_INDEX_FILE: 'x', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a', GIT_CONFIG_VALUE_0: 'b', GIT_NAMESPACE: 'n', PATH: '/bin' });
    expect(Object.keys(env).filter((k) => k.startsWith('GIT_')).sort()).toEqual(['GIT_SSH_COMMAND', 'GIT_TERMINAL_PROMPT']);
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.GIT_SSH_COMMAND).toBe('ssh -o BatchMode=yes');
    expect(env.PATH).toBe('/bin');
    expect(cleanEnv({ GIT_SSH_COMMAND: 'mine' }).GIT_SSH_COMMAND).toBe('mine');
  });

  it('git calls ignore a hostile GIT_DIR', async () => {
    const { home, repo } = setup();
    const prev = process.env.GIT_DIR;
    process.env.GIT_DIR = join(home, 'nope');
    try {
      const h = await new GitWorkspace({ home }).create({ taskId: 'env1', repoPath: repo });
      expect(h.branch).toBe('aidev/env1');
    } finally {
      if (prev === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prev;
    }
  });
});

describe('GitWorkspace hardening', () => {
  it('rejects commit/PR when HEAD moved off the task branch', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home, gh: new FakeGh() });
    const h = await ws.create({ taskId: 'd1', repoPath: repo });
    writeFileSync(join(h.cwd, 'z.txt'), 'z\n');
    sh(h.cwd, 'checkout', '-q', '-b', 'other');
    await expect(ws.commit(h, 'm')).rejects.toThrow(/expected refs\/heads\/aidev\/d1/);
    await expect(ws.createPullRequest(h, { title: 't', body: 'b' })).rejects.toThrow(/switched or detached/);
    sh(h.cwd, 'checkout', '-q', '--detach');
    await expect(ws.commit(h, 'm')).rejects.toThrow(/detached HEAD/);
  });

  it('refuses a branch that is not aidev/<taskId>', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home, gh: new FakeGh() });
    const h = { taskId: 'x', repoPath: repo, cwd: repo, branch: 'feature/y', baseRef: 'HEAD' };
    await expect(ws.createPullRequest(h, { title: 't', body: 'b' })).rejects.toThrow(/expected aidev\/x/);
  });

  it('never leaks remote credentials and falls back to <remote>#<branch>', async () => {
    const { home, repo } = setup();
    const bare = tempDir('aidev-ws-bare-');
    dirs.push(bare);
    sh(bare, 'init', '-q', '--bare', '-b', 'main');
    sh(repo, 'remote', 'add', 'origin', 'https://tok:secret@example.invalid/not-a-repo');
    sh(repo, 'config', `url.${bare}.insteadOf`, 'https://tok:secret@example.invalid/not-a-repo');
    const ws = new GitWorkspace({ home, gh: new FakeGh(false) });
    const h = await ws.create({ taskId: 'c1', repoPath: repo });
    writeFileSync(join(h.cwd, 'f.txt'), 'f\n');
    const pr = await ws.createPullRequest(h, { title: 'T', body: 'B' });
    expect(pr).toEqual({ kind: 'compare', url: 'origin#aidev/c1' });
  });

  it('passes the PR body to gh and records the error note when gh fails', async () => {
    const { home, repo } = setup();
    const bare = tempDir('aidev-ws-bare-');
    dirs.push(bare);
    sh(bare, 'init', '-q', '--bare', '-b', 'main');
    sh(repo, 'remote', 'add', 'origin', bare);
    const gh = new FakeGh();
    const ws = new GitWorkspace({ home, gh });
    const h = await ws.create({ taskId: 'g1', repoPath: repo });
    await ws.createPullRequest(h, { title: 'T', body: '--weird body\nline2' });
    expect(gh.calls[0]).toMatchObject({ body: '--weird body\nline2' });
  });

  it('commits despite failing hooks (--no-verify) and gpgsign', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home });
    const h = await ws.create({ taskId: 'k1', repoPath: repo });
    const hooks = join(sh(h.cwd, 'rev-parse', '--git-common-dir').replace(/^(?!\/)/, h.cwd + '/'), 'hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(hooks, 'pre-commit'), 0o755);
    sh(repo, 'config', 'commit.gpgsign', 'true');
    sh(repo, 'config', 'gpg.program', '/nonexistent');
    writeFileSync(join(h.cwd, 'n.txt'), 'n\n');
    expect((await ws.commit(h, 'x')).sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it('diff treats renames consistently (delete + add)', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home });
    const h = await ws.create({ taskId: 'r1', repoPath: repo });
    renameSync(join(h.cwd, 'a.txt'), join(h.cwd, 'b.txt'));
    await ws.commit(h, 'rename');
    const d = await ws.diff(h);
    expect(d.files.sort()).toEqual(['a.txt', 'b.txt']);
    expect(d.linesChanged).toBe(6);
    expect(d.patch).toContain('--- a/a.txt');
    expect(d.patch).toContain('+++ b/b.txt');
  });

  it('create gives clear errors', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home });
    await ws.create({ taskId: 'e1', repoPath: repo });
    await expect(ws.create({ taskId: 'e1', repoPath: repo })).rejects.toThrow(/branch already exists: aidev\/e1/);
    sh(repo, 'branch', 'aidev/e2');
    await expect(ws.create({ taskId: 'e2', repoPath: repo })).rejects.toThrow(/branch already exists/);
    mkdirSync(join(home, 'worktrees', 'e3'), { recursive: true });
    await expect(ws.create({ taskId: 'e3', repoPath: repo })).rejects.toThrow(/worktree path already exists/);
    mkdirSync(join(repo, 'sub'));
    await expect(ws.create({ taskId: 'e4', repoPath: join(repo, 'sub') })).rejects.toThrow(/repository root/);
    const empty = tempDir('aidev-ws-empty-');
    dirs.push(empty);
    sh(empty, 'init', '-q');
    await expect(ws.create({ taskId: 'e5', repoPath: empty })).rejects.toThrow(/no commits/);
    const plain = tempDir('aidev-ws-plain-');
    dirs.push(plain);
    await expect(ws.create({ taskId: 'e6', repoPath: plain })).rejects.toThrow(/not a git repository/);
  });

  it('honours an aborted signal', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home });
    const h = await ws.create({ taskId: 's1', repoPath: repo });
    const ac = new AbortController();
    ac.abort(new Error('stopped'));
    await expect(ws.diff(h, { signal: ac.signal })).rejects.toThrow();
    await expect(ws.commit(h, 'm', { signal: ac.signal })).rejects.toThrow();
    await expect(ws.create({ taskId: 's2', repoPath: repo }, { signal: ac.signal })).rejects.toThrow();
    expect(existsSync(join(home, 'worktrees', 's2'))).toBe(false);
  });
});

describe('e2e: FakeProvider + Orchestrator + GitWorkspace', () => {
  it('produces branch aidev/<taskId> with a commit containing the file', async () => {
    const { home, repo } = setup();
    const bare = tempDir('aidev-ws-bare-');
    dirs.push(bare);
    sh(bare, 'init', '-q', '--bare', '-b', 'main');
    sh(repo, 'remote', 'add', 'origin', 'git@github.com:acme/demo.git');
    sh(repo, 'config', `url.${bare}.insteadOf`, 'git@github.com:acme/demo.git');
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
    sh(repo, 'push', '-q', 'origin', 'main');
    const project = projects.create({ name: 'demo', path: repo });
    const t = orchestrator.createTask({ projectId: project.id, description: 'Add hello' });
    await orchestrator.whenIdle();
    const task = tasks.get(t.id)!;
    expect(task.state).toBe('PR_CREATED');
    expect(task.branch).toBe(`aidev/${t.id}`);
    expect(sh(repo, 'show', `${task.branch}:hello.txt`)).toBe('hi');
    expect(sh(repo, 'rev-list', '--count', `main..${task.branch}`)).not.toBe('0');
    expect(readFileSync(join(task.worktreePath!, 'hello.txt'), 'utf8')).toBe('hi\n');
    expect(sh(bare, 'show', `${task.branch}:hello.txt`)).toBe('hi');
    expect(task.prUrl).toBe(`https://github.com/acme/demo/compare/main...aidev/${t.id}?expand=1`);
    db.close();
  });
});

describe('GitWorkspace lock retry (B-027)', () => {
  const fast = { attempts: 8, baseDelayMs: 40, maxDelayMs: 200, totalMs: 4_000 };

  it('creates 4 worktrees of one repo concurrently', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home, lockRetry: fast });
    const handles = await Promise.all(['c1', 'c2', 'c3', 'c4'].map((taskId) => ws.create({ taskId, repoPath: repo })));
    for (const h of handles) {
      expect(existsSync(join(h.cwd, 'a.txt'))).toBe(true);
      expect(sh(h.cwd, 'symbolic-ref', '--short', 'HEAD')).toBe(h.branch);
    }
    expect(sh(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(5);
    // Commits in all of them at once (each worktree has its own index; shared refs/objects).
    for (const h of handles) writeFileSync(join(h.cwd, `${h.taskId}.txt`), h.taskId);
    const shas = await Promise.all(handles.map((h) => ws.commit(h, `c ${h.taskId}`)));
    expect(new Set(shas.map((s) => s.sha)).size).toBe(4);
    await Promise.all(handles.map((h) => ws.remove(h, { deleteBranch: true })));
    expect(sh(repo, 'branch', '--list', 'aidev/*')).toBe('');
  });

  it('commit retries while index.lock is held by another process, then succeeds', async () => {
    const { home, repo } = setup();
    const retries: number[] = [];
    const ws = new GitWorkspace({ home, lockRetry: fast, onLockRetry: (i) => retries.push(i.attempt) });
    const h = await ws.create({ taskId: 'l1', repoPath: repo });
    writeFileSync(join(h.cwd, 'n.txt'), 'n\n');
    const lock = resolve(h.cwd, sh(h.cwd, 'rev-parse', '--git-path', 'index.lock'));
    writeFileSync(lock, '');
    const timer = setTimeout(() => rmSync(lock, { force: true }), 300);
    try {
      const { sha } = await ws.commit(h, 'add n');
      expect(sha).toBe(sh(h.cwd, 'rev-parse', 'HEAD'));
    } finally {
      clearTimeout(timer);
      rmSync(lock, { force: true });
    }
    expect(retries.length).toBeGreaterThan(0);
  });

  it('worktree add retries on a held ref lock', async () => {
    const { home, repo } = setup();
    const retries: string[] = [];
    const ws = new GitWorkspace({ home, lockRetry: fast, onLockRetry: (i) => retries.push(i.error.result.stderr) });
    mkdirSync(join(repo, '.git', 'refs', 'heads', 'aidev'), { recursive: true });
    const lock = join(repo, '.git', 'refs', 'heads', 'aidev', 'l2.lock');
    writeFileSync(lock, '');
    const timer = setTimeout(() => rmSync(lock, { force: true }), 300);
    try {
      const h = await ws.create({ taskId: 'l2', repoPath: repo });
      expect(sh(h.cwd, 'symbolic-ref', '--short', 'HEAD')).toBe('aidev/l2');
      expect(sh(h.cwd, 'rev-parse', 'HEAD')).toBe(h.baseRef);
    } finally {
      clearTimeout(timer);
      rmSync(lock, { force: true });
    }
    expect(retries.length).toBeGreaterThan(0);
    expect(retries[0]).toMatch(/\.lock/);
  });

  it('gives up after the policy limit while the lock stays', async () => {
    const { home, repo } = setup();
    let retries = 0;
    const ws = new GitWorkspace({ home, lockRetry: { attempts: 3, baseDelayMs: 10, maxDelayMs: 20, totalMs: 1_000 }, onLockRetry: () => retries++ });
    const h = await ws.create({ taskId: 'l3', repoPath: repo });
    writeFileSync(join(h.cwd, 'n.txt'), 'n\n');
    const lock = resolve(h.cwd, sh(h.cwd, 'rev-parse', '--git-path', 'index.lock'));
    writeFileSync(lock, '');
    try {
      await expect(ws.commit(h, 'x')).rejects.toThrow(/index\.lock/);
    } finally {
      rmSync(lock, { force: true });
    }
    expect(retries).toBe(2);
  });

  it('other git errors are not retried', async () => {
    const { home, repo } = setup();
    let retries = 0;
    const ws = new GitWorkspace({ home, lockRetry: fast, onLockRetry: () => retries++ });
    const gone = { taskId: 'g1', repoPath: repo, cwd: join(home, 'worktrees', 'g1'), branch: 'aidev/g1', baseRef: 'HEAD' };
    await expect(ws.remove(gone)).rejects.toBeInstanceOf(GitError);
    expect(retries).toBe(0);

    let calls = 0;
    const bad = new GitError(['rev-parse'], { stdout: '', stderr: "fatal: bad revision 'nope'", code: 128 });
    await expect(
      retryOnGitLock(async () => {
        calls++;
        throw bad;
      }, { policy: fast }),
    ).rejects.toBe(bad);
    expect(calls).toBe(1);
    expect(isGitLockError(new GitError(['commit'], { stdout: '', stderr: "fatal: Unable to create '/r/.git/index.lock': File exists.", code: 128 }))).toBe(true);
    expect(isGitLockError(new GitError(['config'], { stdout: '', stderr: 'error: could not lock config file .git/config: File exists', code: 255 }))).toBe(true);
    expect(isGitLockError(new Error('index.lock'))).toBe(false);
  });

  it('a stop while backing off rejects without waiting out the policy', async () => {
    const ac = new AbortController();
    const err = new GitError(['commit'], { stdout: '', stderr: "fatal: Unable to create '/r/.git/index.lock': File exists.", code: 128 });
    const started = Date.now();
    const p = retryOnGitLock(
      async () => {
        throw err;
      },
      { policy: { attempts: 10, baseDelayMs: 2_000, maxDelayMs: 2_000, totalMs: 60_000 }, signal: ac.signal },
    );
    setTimeout(() => ac.abort(), 50);
    await expect(p).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe('GitWorkspace base sync (B-059)', () => {
  /** Commit `files` on the checked-out branch of `repo` (the base moving forward). */
  function advanceMain(repo: string, files: Record<string, string>, msg = 'upstream'): string {
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(join(repo, f, '..'), { recursive: true });
      writeFileSync(join(repo, f), c);
    }
    sh(repo, 'add', '-A');
    sh(repo, '-c', 'user.name=U', '-c', 'user.email=u@e.com', 'commit', '-qm', msg);
    return sh(repo, 'rev-parse', 'HEAD');
  }

  /** `repo` gets a local bare remote `origin` with its main; returns a clone that "someone else" pushes from. */
  function withRemote(repo: string): { bare: string; other: string } {
    const bare = tempDir('aidev-ws-bare-');
    const other = tempDir('aidev-ws-clone-');
    dirs.push(bare, other);
    sh(bare, 'init', '-q', '--bare', '-b', 'main');
    sh(repo, 'remote', 'add', 'origin', bare);
    sh(repo, 'push', '-q', 'origin', 'main');
    rmSync(other, { recursive: true, force: true });
    execFileSync('git', ['clone', '-q', '-b', 'main', bare, other]);
    return { bare, other };
  }

  /** What an agent could do with plain git: a hand-made commit (`commit-tree`) whose tree drops `a.txt`, put on `ref`. */
  function forge(cwd: string, ref: string): string {
    const tree = execFileSync('git', ['mktree'], { cwd, encoding: 'utf8', input: '' }).trim();
    const sha = execFileSync('git', ['-c', 'user.name=A', '-c', 'user.email=a@e.com', 'commit-tree', tree, '-p', 'HEAD', '-m', 'forged'], { cwd, encoding: 'utf8', input: '' }).trim();
    sh(cwd, 'update-ref', ref, sha);
    return sha;
  }

  it('never trusts local refs: no remote → no_remote even though the local base branch moved', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home });
    const h = await ws.create({ taskId: 'b1', repoPath: repo });
    expect(h.baseBranch).toBe('main');
    advanceMain(repo, { 'c.txt': 'c\n' });
    forge(h.cwd, 'refs/heads/main');
    expect(await ws.baseAdvanced(h)).toMatchObject({ advanced: false, reason: 'no_remote' });
    expect(await ws.baseAdvanced(h, { branch: '--upload-pack=x' })).toMatchObject({ advanced: false, reason: 'unknown_branch' });
  });

  it('baseAdvanced takes only the tip it just fetched: forged local / remote-tracking refs are ignored, the harness ref is removed', async () => {
    const { home, repo } = setup();
    const { bare, other } = withRemote(repo);
    const ws = new GitWorkspace({ home });
    const h = await ws.create({ taskId: 'b2', repoPath: repo });
    // The agent forges a "new base" that deletes a.txt and points the base refs at it.
    const forged = forge(h.cwd, 'refs/heads/main');
    sh(h.cwd, 'update-ref', 'refs/remotes/origin/main', forged);
    expect(await ws.baseAdvanced(h)).toEqual({ advanced: false, reason: 'up_to_date' });
    // Someone else pushes to the remote's main: that tip, and only that, is the new base.
    const tip = advanceMain(other, { 'r.txt': 'remote\n' });
    sh(other, 'push', '-q', 'origin', 'main');
    sh(h.cwd, 'update-ref', 'refs/remotes/origin/main', forged);
    expect(await ws.baseAdvanced(h)).toEqual({ advanced: true, from: h.baseRef, to: tip, branch: 'main' });
    expect(execFileSync('git', ['for-each-ref', 'refs/aidev/'], { cwd: repo, encoding: 'utf8' }).trim()).toBe('');
    expect(await ws.filesBetween(h, h.baseRef, tip)).toEqual(['r.txt']);
    expect(await ws.checkForward(h, tip)).toBe('ok');
    // A branch on the remote that does not contain the base is not a forward move; a missing one is unknown.
    sh(other, 'checkout', '-q', '--orphan', 'other');
    sh(other, '-c', 'user.name=U', '-c', 'user.email=u@e.com', 'commit', '-qm', 'orphan', '--allow-empty');
    sh(other, 'push', '-q', 'origin', 'other');
    expect(await ws.baseAdvanced(h, { branch: 'other' })).toEqual({ advanced: false, reason: 'diverged' });
    expect(await ws.baseAdvanced(h, { branch: 'missing' })).toMatchObject({ advanced: false, reason: 'unknown_branch' });
    sh(repo, 'remote', 'set-url', 'origin', join(bare, 'gone'));
    const r = await ws.baseAdvanced(h);
    expect(r).toMatchObject({ advanced: false, reason: 'fetch_failed' });
    expect((r as { detail?: string }).detail).toBeTruthy();
  });

  it('rebase (clean): the task commits move onto the new base; D-88 holds for the new base', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home });
    const h = await ws.create({ taskId: 'b3', repoPath: repo });
    writeFileSync(join(h.cwd, 'mine.txt'), 'task\n');
    await ws.commit(h, 'task work');
    const tip = advanceMain(repo, { 'c.txt': 'upstream\n' });
    expect(await ws.checkForward(h, tip)).toBe('ok');
    expect(await ws.containsCommit(h, tip)).toBe(false);
    const r = await ws.rebase(h, tip);
    expect(r).toEqual({ ok: true, newBaseRef: tip, head: sh(h.cwd, 'rev-parse', 'HEAD') });
    expect(readFileSync(join(h.cwd, 'c.txt'), 'utf8')).toBe('upstream\n');
    expect(readFileSync(join(h.cwd, 'mine.txt'), 'utf8')).toBe('task\n');
    expect(sh(h.cwd, 'symbolic-ref', 'HEAD')).toBe('refs/heads/aidev/b3');
    const moved = { ...h, baseRef: tip };
    expect((await ws.diff(moved)).files).toEqual(['mine.txt']);
    // D-88: the new base is an ancestor of HEAD, the old one too (it is an ancestor of the new base).
    await expect(ws.open(moved)).resolves.toBeTruthy();
    writeFileSync(join(h.cwd, 'more.txt'), 'x\n');
    expect((await ws.commit(moved, 'more')).sha).toBeTruthy();
    expect(await ws.containsCommit(moved, tip)).toBe(true);
    expect(await ws.checkForward(moved, tip)).toBe('up_to_date');
  });

  it('rebase (conflict): aborted, worktree and HEAD unchanged, conflicting files reported', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home });
    const h = await ws.create({ taskId: 'b4', repoPath: repo });
    writeFileSync(join(h.cwd, 'a.txt'), 'one\nTASK\nthree\n');
    await ws.commit(h, 'task edit');
    const head = sh(h.cwd, 'rev-parse', 'HEAD');
    const tip = advanceMain(repo, { 'a.txt': 'one\nUPSTREAM\nthree\n' });
    const r = await ws.rebase(h, tip);
    expect(r).toEqual({ ok: false, conflict: true, files: ['a.txt'] });
    expect(sh(h.cwd, 'rev-parse', 'HEAD')).toBe(head);
    expect(sh(h.cwd, 'symbolic-ref', 'HEAD')).toBe('refs/heads/aidev/b4');
    expect(sh(h.cwd, 'status', '--porcelain')).toBe('');
    expect(readFileSync(join(h.cwd, 'a.txt'), 'utf8')).toBe('one\nTASK\nthree\n');
    await expect(ws.open(h)).resolves.toBeTruthy(); // D-88 still holds for the old base
  });

  it('rebase refused without a conflict (a stale index.lock): git message returned, nothing changed, no rebase left', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home });
    const h = await ws.create({ taskId: 'b6', repoPath: repo });
    writeFileSync(join(h.cwd, 'mine.txt'), 'task\n');
    await ws.commit(h, 'task work');
    const tip = advanceMain(repo, { 'c.txt': 'upstream\n' });
    const head = sh(h.cwd, 'rev-parse', 'HEAD');
    const lock = resolve(h.cwd, sh(h.cwd, 'rev-parse', '--git-path', 'index.lock'));
    writeFileSync(lock, '');
    const r = await ws.rebase(h, tip);
    rmSync(lock);
    expect(r).toMatchObject({ ok: false, conflict: false, files: [] });
    expect((r as { error: string }).error).toMatch(/index\.lock/);
    expect(sh(h.cwd, 'rev-parse', 'HEAD')).toBe(head);
    expect(sh(h.cwd, 'symbolic-ref', 'HEAD')).toBe('refs/heads/aidev/b6');
    expect(sh(h.cwd, 'status', '--porcelain')).toBe('');
  });

  it('rebase refuses a dirty tree; withCheckout gives a temporary checkout of a commit and removes it', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home });
    const h = await ws.create({ taskId: 'b5', repoPath: repo });
    const tip = advanceMain(repo, { 'c.txt': 'new\n' });
    writeFileSync(join(h.cwd, 'dirty.txt'), 'x');
    await expect(ws.rebase(h, tip)).rejects.toThrow(/uncommitted/);
    let seen = '';
    const out = await ws.withCheckout(h, tip, async (cwd) => {
      seen = cwd;
      return readFileSync(join(cwd, 'c.txt'), 'utf8');
    });
    expect(out).toBe('new\n');
    expect(existsSync(seen)).toBe(false);
    expect(sh(repo, 'worktree', 'list').includes(seen)).toBe(false);
  });

  it('withCheckout removes checkouts orphaned by a crash (first use after start)', async () => {
    const { home, repo } = setup();
    const ws = new GitWorkspace({ home });
    const h = await ws.create({ taskId: 'b7', repoPath: repo });
    const orphan = join(home, 'worktrees', '.checkout-b7-crashed');
    sh(repo, 'worktree', 'add', '-q', '--detach', orphan, 'HEAD');
    expect(sh(repo, 'worktree', 'list')).toContain('.checkout-b7-crashed');
    const fresh = new GitWorkspace({ home }); // a restarted server
    expect(await fresh.withCheckout(h, 'HEAD', async (cwd) => existsSync(join(cwd, 'a.txt')))).toBe(true);
    expect(existsSync(orphan)).toBe(false);
    expect(sh(repo, 'worktree', 'list')).not.toContain('.checkout-');
    expect(existsSync(h.cwd)).toBe(true); // task worktrees are untouched
  });
});
