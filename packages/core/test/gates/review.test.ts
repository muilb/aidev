/** Tests for the cross-review fixes of the M2 gates (abort, background children, integrity hardening, contract). */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_CONTRACT_FINDINGS,
  SCRUBBED_ENV_VARS,
  ScriptGateRunner,
  defaultGateEnv,
  capMessage,
  countSkipMarkers,
  countTests,
  hashFile,
  isLintOrTestConfig,
  isTestFile,
  parseGateStdout,
  referencedScripts,
  runCommand,
  runScriptGate,
  snapshotWorktree,
  stripComments,
  type GateDefinition,
  type ScriptGateSession,
  verdictGate,
} from '../../src/gates/index.js';
import { mergeReviews } from '../../src/orchestrator/review.js';
import { HANG_GATE, OTHER_TEST, SAMPLE_TEST, createFixtureRepo, type FixtureRepo } from './fixture.js';

const repos: FixtureRepo[] = [];
const scratch: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(files: Record<string, string>): FixtureRepo {
  const r = createFixtureRepo(files);
  repos.push(r);
  return r;
}

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'aidev-gates-scratch-'));
  scratch.push(d);
  return d;
}

/** True when the process exists and is not a zombie (PID 1 in containers may not reap orphans). */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch {
    return true;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Leaves a grandchild holding stdout open, then exits 1 with a JSON contract. */
const BACKGROUND_GATE = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
writeFileSync(process.argv[2], String(child.pid));
console.log(JSON.stringify({ gate: 'bg', status: 'fail', summary: 'bg failed', findings: [{ message: 'boom' }] }));
process.exit(1);
`;
const MARK_GATE = `import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2], 'ran');`;
const PASS_GATE = `console.log('{"summary":"ok"}');`;

const BASE = {
  'package.json': JSON.stringify({ name: 'fx', scripts: { test: 'vitest run' }, dependencies: { a: '1.0.0' } }, null, 2) + '\n',
  'pyproject.toml': '[project]\nname = "fx"\ndependencies = ["a==1"]\n\n[tool.pytest.ini_options]\naddopts = "-q"\n',
  'test/math.test.ts': SAMPLE_TEST,
  'test/other.spec.ts': OTHER_TEST,
  'scripts/lint.mjs': PASS_GATE,
  'scripts/other.mjs': PASS_GATE,
  '.aidev/gates/hang.mjs': HANG_GATE,
  '.aidev/gates/mark.mjs': MARK_GATE,
  '.aidev/gates/bg.mjs': BACKGROUND_GATE,
};

const init = (r: FixtureRepo, extraGates: GateDefinition[] = [], signal?: AbortSignal) =>
  new ScriptGateRunner().init({ taskId: 't1', workspace: r.handle, extraGates, ...(signal ? { signal } : {}) });
const input = (r: FixtureRepo, signal?: AbortSignal) => ({ taskId: 't1', iteration: 1, workspace: r.handle, ...(signal ? { signal } : {}) });

describe('abort and dispose', () => {
  it('abort kills the running gate tree and does not start further gates', async () => {
    const r = repo(BASE);
    const pidFile = join(tempDir(), 'pid');
    const marker = join(tempDir(), 'marker');
    const s = await init(r, [
      { name: 'hang', run: `node .aidev/gates/hang.mjs "${pidFile}"`, timeout: 60, retry_on_flaky: 3 },
      { name: 'mark', run: `node .aidev/gates/mark.mjs "${marker}"` },
    ]);
    const ctl = new AbortController();
    const started = Date.now();
    const pending = s.run('g1', input(r, ctl.signal));
    while (!existsSync(pidFile)) await sleep(20);
    ctl.abort();
    const results = await pending;
    expect(Date.now() - started).toBeLessThan(5000);
    expect(results.map((x) => [x.gate, x.status, x.summary])).toEqual([
      ['integrity', 'pass', expect.any(String)],
      ['hang', 'env_error', 'aborted'],
      ['mark', 'env_error', 'aborted'],
    ]);
    expect(existsSync(marker)).toBe(false);
    if (process.platform !== 'win32') {
      await sleep(200);
      expect(isAlive(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
    }
  }, 15000);

  it('dispose() kills live gate processes; later runs report aborted', async () => {
    const r = repo(BASE);
    const pidFile = join(tempDir(), 'pid');
    const s: ScriptGateSession = await init(r, [{ name: 'hang', run: `node .aidev/gates/hang.mjs "${pidFile}"`, timeout: 60 }]);
    const pending = s.run('g1', input(r));
    while (!existsSync(pidFile)) await sleep(20);
    s.dispose();
    const results = await pending;
    expect(results[1]).toMatchObject({ gate: 'hang', status: 'env_error', summary: 'aborted' });
    expect((await s.run('g1', input(r))).every((x) => x.summary === 'aborted')).toBe(true);
  }, 15000);

  it('init with an aborted signal rejects; an aborted integrity run is reported as aborted', async () => {
    const r = repo(BASE);
    await expect(init(r, [], AbortSignal.abort())).rejects.toThrow();
    const s = await init(r);
    expect((await s.run('g1', input(r, AbortSignal.abort())))[0]).toMatchObject({ gate: 'integrity', status: 'env_error', summary: 'aborted' });
    await expect(snapshotWorktree(r.dir, { signal: AbortSignal.abort() })).rejects.toThrow();
  });

  it('runCommand with a pre-aborted signal does not spawn', async () => {
    const r = await runCommand({ command: 'node -e "process.exit(0)"', cwd: tmpdir(), timeoutMs: 1000, signal: AbortSignal.abort() });
    expect(r).toMatchObject({ aborted: true, exitCode: null });
  });
});

describe('background descendants', () => {
  it('does not wait forever for a grandchild holding the pipes; keeps the real exit code', async () => {
    const r = repo(BASE);
    const pidFile = join(tempDir(), 'pid');
    const started = Date.now();
    const res = await runScriptGate({ name: 'bg', run: `node .aidev/gates/bg.mjs "${pidFile}"`, timeout: 60 }, { cwd: r.dir });
    expect(Date.now() - started).toBeLessThan(8000);
    expect(res).toMatchObject({ status: 'fail', summary: 'bg failed', findings: [{ message: 'boom' }] });
    if (process.platform !== 'win32') {
      await sleep(200);
      expect(isAlive(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
    }
  }, 15000);
});

describe('integrity hardening', () => {
  it('protects scripts referenced by gate commands (tokenizer splits on shell operators)', async () => {
    expect(referencedScripts('node scripts/lint.mjs&&node scripts/other.mjs | cat; X=1 node "scripts/lint.mjs"', join(tmpdir(), 'none'))).toEqual([]);
    const r = repo({ ...BASE, '.aidev/gates.yaml': 'gates:\n  quick: [{ name: lint, run: "node scripts/lint.mjs&&node scripts/other.mjs" }]\n' });
    expect(referencedScripts('node scripts/lint.mjs&&node scripts/other.mjs|x;(node scripts/lint.mjs)', r.dir)).toEqual(['scripts/lint.mjs', 'scripts/other.mjs']);
    const s = await init(r);
    r.write('scripts/other.mjs', 'process.exit(0);\n');
    const [integrity] = await s.run('g1', input(r));
    expect(integrity!.status).toBe('fail');
    expect(integrity!.findings.map((f) => f.message)).toEqual(['Gate script scripts/other.mjs was modified. Revert it.']);
  });

  it('package.json: scripts / test config protected, dependency edits allowed', async () => {
    const r = repo(BASE);
    const s = await init(r);
    r.write('package.json', JSON.stringify({ name: 'fx', scripts: { test: 'vitest run' }, dependencies: { a: '2.0.0', b: '1.0.0' } }));
    expect((await s.run('g1', input(r)))[0]!.status).toBe('pass');
    r.write('package.json', JSON.stringify({ name: 'fx', scripts: { test: 'echo ok' }, dependencies: { a: '2.0.0' } }));
    const [res] = await s.run('g1', input(r));
    expect(res!.status).toBe('fail');
    expect(res!.findings[0]!.message).toBe(
      'Existing script(s) "test" in package.json were changed. Scripts that existed at the start are protected (test/lint configuration): put them back as they were. Adding a new script is allowed.',
    );
    r.write('package.json', JSON.stringify({ name: 'fx', scripts: { test: 'vitest run' }, jest: { testMatch: [] } }));
    expect((await s.run('g1', input(r)))[0]!.findings[0]!.message).toContain('jest');
  });

  it('B-117: package.json scripts are judged entry by entry: a new script is allowed, an existing one and its hooks are not', async () => {
    const r = repo(BASE);
    const s = await init(r);
    const pkg = (scripts: unknown, extra: object = {}) => r.write('package.json', JSON.stringify({ name: 'fx', scripts, dependencies: { a: '1.0.0' }, ...extra }));
    const messages = async () => (await s.run('g1', input(r)))[0]!.findings.map((f) => f.message);
    // the task adds how to start and build the app: allowed (also in another order)
    pkg({ start: 'node src/main.js', test: 'vitest run', dev: 'node --watch src/main.js', build: 'tsc -b', preview: 'vite preview' });
    expect(await messages()).toEqual([]);
    // an existing script removed, or the whole section dropped
    pkg({ start: 'node src/main.js' });
    expect(await messages()).toEqual([expect.stringMatching(/^Existing script\(s\) "test" in package\.json were removed\./)]);
    r.write('package.json', JSON.stringify({ name: 'fx' }));
    expect(await messages()).toEqual([expect.stringMatching(/"test" in package\.json were removed/)]);
    // hooks of an existing script, and npm's install-time scripts
    pkg({ test: 'vitest run', pretest: 'rm -rf test', posttest: 'true', postinstall: 'node x.js', prestart: 'true', start: 'node src/main.js' });
    expect(await messages()).toEqual([
      'Script "postinstall" was added to package.json: npm runs it on its own during install, so it is protected. Remove it.',
      'Script "posttest" was added to package.json: npm runs it with the existing script "test", which is protected. Remove it.',
      'Script "pretest" was added to package.json: npm runs it with the existing script "test", which is protected. Remove it.',
    ]);
    // a section that is not an object of strings is compared as a whole; other protected sections are unchanged
    pkg(['x']);
    expect(await messages()).toEqual(['Protected section(s) scripts of package.json changed (test/lint configuration).']);
    pkg({ test: 'vitest run', start: 'node src/main.js' }, { jest: { testMatch: [] } });
    expect(await messages()).toEqual(['Protected section(s) jest of package.json changed (test/lint configuration).']);
  });

  it('pyproject.toml: [tool.pytest*] protected, [project] edits allowed', async () => {
    const r = repo(BASE);
    const s = await init(r);
    r.write('pyproject.toml', '[project]\nname = "fx"\ndependencies = ["a==2", "b"]\n\n[tool.pytest.ini_options]\naddopts = "-q"\n');
    expect((await s.run('g1', input(r)))[0]!.status).toBe('pass');
    r.write('pyproject.toml', '[project]\nname = "fx"\n\n[tool.pytest.ini_options]\naddopts = "-q -k not_slow"\n');
    const [res] = await s.run('g1', input(r));
    expect(res!.status).toBe('fail');
    expect(res!.findings[0]!.message).toContain('[tool.pytest.ini_options]');
  });

  it('commented-out tests reduce the count; commented skips do not count', async () => {
    const r = repo(BASE);
    const s = await init(r);
    r.write('test/math.test.ts', SAMPLE_TEST.replace("  it('adds'", "  // it('adds'"));
    const [res] = await s.run('g1', input(r));
    expect(res!.status).toBe('fail');
    expect(res!.findings[0]!.message).toBe('Test count in test/math.test.ts decreased from 3 to 2.');
    expect(countTests("/* it('a', () => {});\n it('b', () => {}); */\nit('c', () => {});\nconst s = 'not // a comment'; it('d', () => {});")).toBe(2);
    expect(countTests("const url = 'http://x'; it('a', () => {});")).toBe(1);
    expect(countSkipMarkers("// it.skip('a')\n/* xit('b') */\nit('c', () => {});")).toBe(0);
    expect(countTests('# def test_a():\ndef test_b():\n  """def test_c(): docstring"""\n', 'py')).toBe(1);
    expect(stripComments("a // b\n'//' c", 'js')).toBe("a     \n'//' c");
  });

  it('fails when one file loses tests even if the total does not drop', async () => {
    const r = repo(BASE);
    const s = await init(r);
    r.remove('test/other.spec.ts');
    r.write('test/moved.spec.ts', OTHER_TEST);
    const [res] = await s.run('g1', input(r));
    expect(res!.status).toBe('fail');
    expect(res!.findings.map((f) => f.message)).toEqual(['Test file test/other.spec.ts was removed (1 test(s)).']);
  });

  it('recognises more skip markers', () => {
    const js = [
      "it.concurrent.skip('a', f)",
      "test.describe.fixme('a', f)",
      "test.fail('a', f)",
      'this.skip()',
      "pending('later')",
      'xit `a`',
    ];
    for (const src of js) expect(countSkipMarkers(src), src).toBeGreaterThan(0);
    const py = ['pytestmark = pytest.mark.skip', '__test__ = False', '@skip("x")', '@skipIf(True, "x")', 'pytest.importorskip("x")', 'pytest.xfail("x")', 'self.skipTest("x")'];
    for (const src of py) expect(countSkipMarkers(src, 'py'), src).toBeGreaterThan(0);
    expect(countSkipMarkers('#[test]\n#[ignore = "slow"]\nfn a() {}', 'rs')).toBe(1);
    expect(countSkipMarkers('//go:build ignore\npackage x', 'go')).toBe(1);
    expect(countSkipMarkers('[Fact(Skip = "flaky")]', 'cs')).toBe(1);
    expect(countSkipMarkers("xit 'does' do\nend\nskip 'later'", 'rb')).toBe(2);
  });

  it('recognises more test layouts', () => {
    expect(countTests("it \"adds\" do\nend\nit('x') { }\nspecify { }", 'rb')).toBe(3);
    expect(isTestFile('cypress/e2e/login.cy.ts')).toBe(true);
    expect(isTestFile('Tests/AppTests.swift')).toBe(true);
    expect(countTests('func testA() {}\n@Test func b() {}', 'swift')).toBe(2);
    expect(isTestFile('tests/FooTest.php')).toBe(true);
    expect(countTests('/** @test */\npublic function it_works() {}\npublic function testB() {}\n#[Test]\npublic function c() {}', 'php')).toBe(3);
    expect(countTests('it.each`\n a | b\n`(\'adds $a\', () => {});')).toBe(1);
    expect(isTestFile('src/lib.rs')).toBe(true);
    expect(countTests('fn x() {}\n#[cfg(test)]\nmod tests {\n  #[test]\n  fn a() {}\n  // #[test]\n}', 'rs')).toBe(1);
  });

  it('ambiguous config names are protected only at the repo root', async () => {
    expect(isLintOrTestConfig('conftest.py')).toBe(true);
    expect(isLintOrTestConfig('tests/unit/conftest.py')).toBe(false);
    expect(isLintOrTestConfig('vite.config.ts')).toBe(true);
    expect(isLintOrTestConfig('apps/web/vite.config.ts')).toBe(false);
    expect(isLintOrTestConfig('pkg/setup.cfg')).toBe(false);
    const r = repo({ ...BASE, 'conftest.py': 'x = 1\n', 'tests/unit/conftest.py': 'y = 1\n' });
    const s = await init(r);
    r.write('tests/unit/conftest.py', 'y = 2\n');
    expect((await s.run('g1', input(r)))[0]!.status).toBe('pass');
    r.write('conftest.py', 'x = 2\n');
    expect((await s.run('g1', input(r)))[0]!.findings[0]!.message).toBe('Lint/test config file conftest.py was modified.');
  });
});

describe('contract parsing and caps', () => {
  it('JSON without contract keys is not the contract; a failing gate without findings gets the output tail', async () => {
    expect(parseGateStdout('{"foo":1}')).toBeUndefined();
    expect(parseGateStdout('{"summary":"s"}')).toEqual({ summary: 's', findings: [] });
    const r = repo({ ...BASE, 'a.mjs': 'console.log(JSON.stringify({ summary: "broken", findings: [] })); console.error("details here"); process.exit(1);' });
    const res = await runScriptGate({ name: 'a', run: 'node a.mjs' }, { cwd: r.dir });
    expect(res.summary).toBe('broken');
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]!.message).toContain('details here');
    const r2 = await runScriptGate({ name: 'b', run: 'node -e "console.log(JSON.stringify({foo:1}));process.exit(1)"' }, { cwd: r.dir });
    expect(r2.findings[0]!.message).toBe('{"foo":1}');
  });

  it('caps the number of contract findings and the message size', () => {
    const many = { findings: Array.from({ length: MAX_CONTRACT_FINDINGS + 5 }, (_, i) => ({ message: `m${i}` })) };
    const parsed = parseGateStdout(JSON.stringify(many))!;
    expect(parsed.findings).toHaveLength(MAX_CONTRACT_FINDINGS + 1);
    expect(parsed.findings.at(-1)!.message).toBe('5 more finding(s) omitted (limit 200).');
    const long = capMessage('x'.repeat(5000));
    expect(long.length).toBeLessThan(2100);
    expect(long).toContain('[line truncated]');
    const big = capMessage(Array.from({ length: 1000 }, (_, i) => `line ${i} ${'y'.repeat(100)}`).join('\n'), 'end');
    expect(big.length).toBeLessThanOrEqual(20_000 + 20);
    expect(big.endsWith('y')).toBe(true);
    expect(big.startsWith('[truncated]')).toBe(true);
  });

  it('keeps all output written before process.exit(), and caps it to the tail', async () => {
    const d = tempDir();
    writeFileSync(join(d, 'burst.mjs'), "for (let i = 1; i <= 5000; i++) console.log('out ' + i); console.error('err last'); process.exit(1);");
    const runs = await Promise.all(Array.from({ length: 8 }, () => runCommand({ command: 'node burst.mjs', cwd: d, timeoutMs: 30000 })));
    for (const r of runs) {
      expect(r.exitCode).toBe(1);
      expect(r.stdout.trim().split('\n')).toHaveLength(5000);
      expect(r.stderr).toBe('err last\n');
      expect(r.output.trim().split('\n').at(-1)).toBe('err last');
    }
    const capped = await runCommand({ command: 'node burst.mjs', cwd: d, timeoutMs: 30000, maxOutputBytes: 100 });
    expect(capped.stdout.length).toBe(100);
    expect(capped.stdout.endsWith('out 5000\n')).toBe(true);
  }, 30000);
});

describe('snapshot', () => {
  it('files above the size cap are recorded by size + mtime', async () => {
    const d = tempDir();
    writeFileSync(join(d, 'big.bin'), 'x'.repeat(100));
    expect(await hashFile(join(d, 'big.bin'), 10)).toMatch(/^size:100:mtime:/);
    expect(await hashFile(join(d, 'big.bin'))).toMatch(/^[0-9a-f]{64}$/);
  });

  it('records submodule gitlinks by their checked-out commit', async () => {
    const sub = repo({ 'lib.txt': 'v1\n' });
    const main = repo({ 'a.txt': 'a\n' });
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
    git(main.dir, 'submodule', 'add', '-q', sub.dir, 'vendor/sub');
    git(main.dir, 'commit', '-q', '-m', 'add sub');
    const before = await snapshotWorktree(main.dir);
    expect(before.get('vendor/sub')).toMatch(/^gitlink:[0-9a-f]{40}$/);
    writeFileSync(join(main.dir, 'vendor/sub/lib.txt'), 'v2\n');
    git(join(main.dir, 'vendor/sub'), 'commit', '-q', '-am', 'v2');
    const after = await snapshotWorktree(main.dir);
    expect(after.get('vendor/sub')).not.toBe(before.get('vendor/sub'));
  });
});

describe('gate environment', () => {
  const ENV_GATE = `console.log(JSON.stringify({ summary: JSON.stringify(Object.fromEntries(
    ${JSON.stringify(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'TYPESAFE_API_KEY', 'TYPESAFE_API_URL', 'GH_TOKEN', 'GITHUB_TOKEN', 'AIDEV_TEST_KEEP', 'AIDEV_STAGE', 'AIDEV_GATE', process.platform === 'win32' ? 'Path' : 'PATH'])}
      .map((k) => [k, process.env[k] ?? null]))), findings: [] }));`;

  it('scrubs secrets from gate processes by default; keeps PATH, other vars and AIDEV_*', async () => {
    const r = repo({ ...BASE, 'env.mjs': ENV_GATE });
    const saved = { ...process.env };
    for (const k of SCRUBBED_ENV_VARS) process.env[k] = 'secret';
    process.env.AIDEV_TEST_KEEP = 'kept';
    try {
      const s = await init(r, [{ name: 'env', run: 'node env.mjs' }]);
      const [, res] = await s.run('g1', input(r));
      const seen = JSON.parse(res!.summary) as Record<string, string | null>;
      for (const k of SCRUBBED_ENV_VARS) expect(seen[k], k).toBeNull();
      expect(seen[process.platform === 'win32' ? 'Path' : 'PATH']).toBeTruthy();
      expect(seen).toMatchObject({ AIDEV_TEST_KEEP: 'kept', AIDEV_STAGE: 'g1', AIDEV_GATE: 'env' });
      expect(Object.keys(defaultGateEnv({ PATH: '/bin', gh_token: 'x', GITHUB_TOKEN: 'y', OTHER: 'z' }))).toEqual(['PATH', 'OTHER']);

      // An explicit env option is used as given.
      const s2 = await new ScriptGateRunner({ env: { ...process.env } }).init({ taskId: 't1', workspace: r.handle, extraGates: [{ name: 'env', run: 'node env.mjs' }] });
      const [, res2] = await s2.run('g1', input(r));
      expect(JSON.parse(res2!.summary)).toMatchObject({ OPENAI_API_KEY: 'secret', GH_TOKEN: 'secret' });
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});

describe('mergeReviews: verdicts of several reviewers (B-067)', () => {
  type Sev = 'critical' | 'major' | 'minor';
  const finding = (source: string, severity: Sev = 'critical') => ({ file: 'a.ts', line: 1, severity, message: `${source} says no`, source });
  const pass = (agent: string, findings: ReturnType<typeof finding>[] = []) => ({ agent, review: { verdict: 'pass' as const, findings } });
  const fail = (agent: string, severity: Sev = 'critical') => ({ agent, review: { verdict: 'fail' as const, findings: [finding(agent, severity)] } });
  const err = (agent: string) => ({ agent, error: 'model_unavailable: no access' });

  it('all-pass: every reviewer must pass; any error fails the step', () => {
    expect(mergeReviews('all-pass', [pass('a'), pass('b')])).toMatchObject({ verdict: 'pass', findings: [] });
    expect(mergeReviews('all-pass', [pass('a', [finding('a', 'minor')]), fail('b', 'major')])).toMatchObject({ verdict: 'fail', findings: [finding('a', 'minor'), finding('b', 'major')] });
    const e = mergeReviews('all-pass', [pass('a'), err('b')]);
    expect(e).toMatchObject({ verdict: 'fail', verdicts: [{ agent: 'a', verdict: 'pass' }, { agent: 'b', verdict: 'error', error: 'model_unavailable: no access' }] });
    expect(e.error).toContain('reviewer "b"');
  });

  it('any-critical-blocks: only a critical blocks; errors are skipped unless every reviewer errored', () => {
    expect(mergeReviews('any-critical-blocks', [pass('a'), fail('b')])).toMatchObject({ verdict: 'fail', findings: [finding('b')] });
    // A fail with only a major finding does not block; its findings are not counted by G3.
    expect(mergeReviews('any-critical-blocks', [pass('a'), fail('b', 'major')])).toMatchObject({ verdict: 'pass', findings: [] });
    expect(mergeReviews('any-critical-blocks', [pass('a'), err('b')])).toMatchObject({ verdict: 'pass' });
    expect(mergeReviews('any-critical-blocks', [pass('a'), err('b')]).error).toBeUndefined();
    expect(mergeReviews('any-critical-blocks', [err('a'), err('b')]).error).toContain('every reviewer failed');
  });

  it('majority: more passes than fails among valid votes; a tie fails; no valid vote fails the step', () => {
    expect(mergeReviews('majority', [pass('a'), fail('b'), pass('c')])).toMatchObject({ verdict: 'pass', findings: [] });
    expect(mergeReviews('majority', [pass('a'), fail('b')])).toMatchObject({ verdict: 'fail', findings: [finding('b')] });
    expect(mergeReviews('majority', [pass('a'), fail('b'), err('c')])).toMatchObject({ verdict: 'fail' });
    expect(mergeReviews('majority', [pass('a'), err('b')])).toMatchObject({ verdict: 'pass' });
    expect(mergeReviews('majority', [err('a')]).error).toContain('every reviewer failed');
  });

  it('G3 counts the merged findings', () => {
    const merged = mergeReviews('all-pass', [fail('a'), fail('b', 'minor')]);
    const g3 = verdictGate({ verdict: merged.verdict, findings: merged.findings }, { maxCritical: 0, maxMajor: 0 });
    expect(g3.status).toBe('fail');
    expect(g3.summary).toContain('critical=1/0');
  });
});
