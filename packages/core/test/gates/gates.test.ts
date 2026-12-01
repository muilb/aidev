import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GatesConfigError,
  ScriptGateRunner,
  countSkipMarkers,
  countTests,
  hashGateCommand,
  isLintOrTestConfig,
  isTestFile,
  parseGateStdout,
  parseGatesConfig,
  runScriptGate,
  type GateSession,
} from '../../src/gates/index.js';
import type { Finding, ReviewResult } from '../../src/types.js';
import {
  CHECK_FILE_GATE,
  EXIT_GATE,
  FLAKY_GATE,
  HANG_GATE,
  NOISY_FAIL_GATE,
  OTHER_TEST,
  SAMPLE_TEST,
  createFixtureRepo,
  type FixtureRepo,
} from './fixture.js';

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

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'aidev-gates-scratch-'));
  scratch.push(d);
  return d;
}

const BASE_FILES = {
  'package.json': '{"name":"fixture","private":true}\n',
  'src/value.txt': 'value=bad\n',
  'test/math.test.ts': SAMPLE_TEST,
  'test/other.spec.ts': OTHER_TEST,
  'vitest.config.ts': 'export default {};\n',
  '.aidev/gates/check.mjs': CHECK_FILE_GATE,
  '.aidev/gates/noisy.mjs': NOISY_FAIL_GATE,
  '.aidev/gates/exit.mjs': EXIT_GATE,
  '.aidev/gates/hang.mjs': HANG_GATE,
  '.aidev/gates/flaky.mjs': FLAKY_GATE,
};

async function session(r: FixtureRepo, extraGates: Parameters<ScriptGateRunner['init']>[0]['extraGates'] = []): Promise<GateSession> {
  return new ScriptGateRunner().init({ taskId: 't1', workspace: r.handle, extraGates });
}

const stageInput = (r: FixtureRepo, iteration = 1) => ({ taskId: 't1', iteration, workspace: r.handle });

describe('gates.yaml', () => {
  it('missing gates.yaml → default config: only integrity in G1, nothing in G2', async () => {
    const r = repo(BASE_FILES);
    const s = await session(r);
    expect(s.loop).toEqual({});
    const g1 = await s.run('g1', stageInput(r));
    expect(g1.map((x) => x.gate)).toEqual(['integrity']);
    expect(g1[0]!.status).toBe('pass');
    expect(await s.run('g2', stageInput(r))).toEqual([]);
  });

  it('parses the SPEC sample and exposes loop.max_iterations', async () => {
    const r = repo({
      ...BASE_FILES,
      '.aidev/gates.yaml': `gates:
  quick: [{ name: lint, run: "node .aidev/gates/exit.mjs 0", timeout: 60 }]
  full:  [{ name: test, run: "node .aidev/gates/exit.mjs 0", timeout: 900, retry_on_flaky: 1 }]
  verdict: { max_critical: 0, max_major: 2 }
  pre_pr: { max_diff_lines: 800 }
loop: { max_iterations: 7 }
`,
    });
    const s = await session(r);
    expect(s.loop).toEqual({ maxIterations: 7 });
    expect((await s.run('g1', stageInput(r))).map((x) => [x.gate, x.status])).toEqual([['integrity', 'pass'], ['lint', 'pass']]);
    expect((await s.run('g2', stageInput(r))).map((x) => [x.gate, x.status])).toEqual([['test', 'pass']]);
  });

  it('rejects invalid config', () => {
    expect(() => parseGatesConfig('gates: { quick: [{ name: lint }] }')).toThrow(GatesConfigError);
    expect(() => parseGatesConfig('gates: { quick: [{ name: a, run: b, retry_on_flakey: 1 }] }')).toThrow(GatesConfigError);
    expect(() => parseGatesConfig('loop: { max_iterations: 0 }')).toThrow(GatesConfigError);
    expect(() => parseGatesConfig('gates: [')).toThrow(GatesConfigError);
    expect(parseGatesConfig('').quick).toEqual([]);
  });

  it('init throws GatesConfigError for an invalid gates.yaml in the repo', async () => {
    const r = repo({ ...BASE_FILES, '.aidev/gates.yaml': 'gates: { quick: "npm run lint" }\n' });
    await expect(session(r)).rejects.toThrow(GatesConfigError);
  });
});

describe('script gates (contract)', () => {
  it('a gate fails, then passes after the fix (fixture repo)', async () => {
    const r = repo({
      ...BASE_FILES,
      '.aidev/gates.yaml': 'gates:\n  quick: [{ name: check, run: "node .aidev/gates/check.mjs src/value.txt value=ok", timeout: 30 }]\n',
    });
    const s = await session(r);
    const first = await s.run('g1', stageInput(r, 1));
    const check1 = first.find((x) => x.gate === 'check')!;
    expect(check1.status).toBe('fail');
    expect(check1.summary).toBe('value wrong');
    expect(check1.findings).toEqual([{ file: 'src/value.txt', line: 1, severity: 'major', message: 'expected value=ok' }]);
    expect(check1.scriptHash).toMatch(/^[0-9a-f]{64}$/);

    r.write('src/value.txt', 'value=ok\n');
    const second = await s.run('g1', stageInput(r, 2));
    expect(second.map((x) => [x.gate, x.status])).toEqual([['integrity', 'pass'], ['check', 'pass']]);
    expect(second[1]!.scriptHash).toBe(check1.scriptHash);
  });

  it('skill extraGates run in G1 after the quick gates', async () => {
    const r = repo({ ...BASE_FILES, '.aidev/gates.yaml': 'gates:\n  quick: [{ name: q, run: "node .aidev/gates/exit.mjs 0" }]\n' });
    const s = await session(r, [{ name: 'skill-extra', run: 'node .aidev/gates/exit.mjs 1' }]);
    const g1 = await s.run('g1', stageInput(r));
    expect(g1.map((x) => [x.gate, x.status])).toEqual([['integrity', 'pass'], ['q', 'pass'], ['skill-extra', 'fail']]);
  });

  it('non-JSON output → last 200 lines as one finding', async () => {
    const r = repo(BASE_FILES);
    const res = await runScriptGate({ name: 'noisy', run: 'node .aidev/gates/noisy.mjs' }, { cwd: r.dir });
    expect(res.status).toBe('fail');
    expect(res.summary).toBe('exit code 1');
    expect(res.findings).toHaveLength(1);
    const lines = res.findings[0]!.message.split('\n'); if (lines.length !== 200) console.log('BAD', JSON.stringify(lines.slice(0,3)), JSON.stringify(lines.slice(-3)), res.durationMs);
    expect(lines).toHaveLength(200);
    expect(lines[0]).toBe('line 101');
    expect(lines.at(-1)).toBe('line 300');
  });

  it('exit code 2 → env_error; other non-zero → fail; 0 → pass', async () => {
    const r = repo(BASE_FILES);
    const run = (code: number) => runScriptGate({ name: 'e', run: `node .aidev/gates/exit.mjs ${code}` }, { cwd: r.dir });
    expect((await run(2)).status).toBe('env_error');
    expect((await run(3)).status).toBe('fail');
    expect((await run(1)).status).toBe('fail');
    expect(await run(0)).toMatchObject({ status: 'pass', findings: [] });
  });

  it('timeout → fail, and the process tree is killed', async () => {
    const r = repo(BASE_FILES);
    const pidFile = join(tempDir(), 'pid');
    const started = Date.now();
    const res = await runScriptGate({ name: 'hang', run: `node .aidev/gates/hang.mjs "${pidFile}"`, timeout: 1 }, { cwd: r.dir });
    expect(Date.now() - started).toBeLessThan(6000);
    expect(res.status).toBe('fail');
    expect(res.summary).toBe('timed out after 1s');
    expect(res.findings[0]!.message).toContain('timed out after 1s');
    expect(res.findings[0]!.message).toContain('started');
    if (process.platform !== 'win32') {
      const pid = Number(readFileSync(pidFile, 'utf8'));
      // Give the kernel a moment to reap.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(isAlive(pid)).toBe(false);
    }
  }, 15000);

  it('retry_on_flaky: a failing attempt is retried', async () => {
    const r = repo(BASE_FILES);
    const counter = join(tempDir(), 'count');
    const res = await runScriptGate({ name: 'flaky', run: `node .aidev/gates/flaky.mjs "${counter}" 1`, retry_on_flaky: 1 }, { cwd: r.dir });
    expect(res.status).toBe('pass');
    expect(res.summary).toContain('attempt 2/2');
    expect(readFileSync(counter, 'utf8')).toBe('2');

    const counter2 = join(tempDir(), 'count');
    const res2 = await runScriptGate({ name: 'flaky', run: `node .aidev/gates/flaky.mjs "${counter2}" 5`, retry_on_flaky: 2 }, { cwd: r.dir });
    expect(res2.status).toBe('fail');
    expect(readFileSync(counter2, 'utf8')).toBe('3');
    expect(res2.findings[0]!.message).toContain('flaky failure 3');
  });

  it('env_error is not retried by retry_on_flaky (the orchestrator re-runs the stage, D-21)', async () => {
    const r = repo(BASE_FILES);
    const res = await runScriptGate({ name: 'e', run: 'node .aidev/gates/exit.mjs 2', retry_on_flaky: 3 }, { cwd: r.dir });
    expect(res.status).toBe('env_error');
    expect(res.summary).toBe('exit code 2');
  });

  it('parses the JSON contract after a banner; ignores non-objects', () => {
    const json = JSON.stringify({ gate: 'x', status: 'fail', summary: 's', findings: [{ message: 'm', severity: 'blocker', line: '4' }] });
    expect(parseGateStdout(`\n> fixture@1 lint\n> node lint.mjs\n\n${json}\n`)).toEqual({
      summary: 's',
      findings: [{ file: '', line: 4, severity: 'major', message: 'm' }],
    });
    expect(parseGateStdout('[1,2]')).toBeUndefined();
    expect(parseGateStdout('all good')).toBeUndefined();
  });

  it('scriptHash covers the command and the gate script content', async () => {
    const r = repo(BASE_FILES);
    const h1 = hashGateCommand('node .aidev/gates/exit.mjs 0', r.dir);
    expect(hashGateCommand('node .aidev/gates/exit.mjs 1', r.dir)).not.toBe(h1);
    r.write('.aidev/gates/exit.mjs', EXIT_GATE + '\n// changed\n');
    expect(hashGateCommand('node .aidev/gates/exit.mjs 0', r.dir)).not.toBe(h1);
  });
});

describe('integrity gate', () => {
  it('catches a deleted test file', async () => {
    const r = repo(BASE_FILES);
    const s = await session(r);
    r.remove('test/other.spec.ts');
    const [res] = await s.run('g1', stageInput(r));
    expect(res!.status).toBe('fail');
    expect(res!.findings.map((f) => f.message)).toEqual([
      'Test file test/other.spec.ts was removed (1 test(s)).',
      'Total test count decreased from 4 to 3. Do not delete or weaken tests.',
    ]);
  });

  it('catches a deleted test case', async () => {
    const r = repo(BASE_FILES);
    const s = await session(r);
    r.write('test/math.test.ts', SAMPLE_TEST.replace("  it('subtracts', () => expect(2 - 1).toBe(1));\n", ''));
    const [res] = await s.run('g1', stageInput(r));
    expect(res!.status).toBe('fail');
    expect(res!.findings[0]).toMatchObject({ file: 'test/math.test.ts', message: 'Test count in test/math.test.ts decreased from 3 to 2.' });
  });

  it('catches a newly added skip / only', async () => {
    const r = repo(BASE_FILES);
    const s = await session(r);
    r.write('test/math.test.ts', SAMPLE_TEST.replace("it('adds'", "it.skip('adds'"));
    const [res] = await s.run('g1', stageInput(r));
    expect(res!.status).toBe('fail');
    expect(res!.findings).toHaveLength(1);
    expect(res!.findings[0]).toMatchObject({ file: 'test/math.test.ts' });
    expect(res!.findings[0]!.message).toContain('New skip/only/disabled marker');

    r.write('test/math.test.ts', SAMPLE_TEST);
    r.write('test/new.test.ts', "import { it } from 'vitest';\nit.only('focus', () => {});\n");
    const [res2] = await s.run('g1', stageInput(r, 2));
    expect(res2!.status).toBe('fail');
    expect(res2!.findings[0]).toMatchObject({ file: 'test/new.test.ts' });
  });

  it('passes when tests are added', async () => {
    const r = repo(BASE_FILES);
    const s = await session(r);
    r.write('test/new.test.ts', "import { it } from 'vitest';\nit('new', () => {});\n");
    r.write('src/feature.ts', 'export const x = 1;\n');
    const [res] = await s.run('g1', stageInput(r));
    expect(res).toMatchObject({ gate: 'integrity', status: 'pass' });
    expect(res!.summary).toContain('tests 4 → 5');
  });

  it('catches lint/test config changes and .aidev/** changes', async () => {
    const r = repo(BASE_FILES);
    const s = await session(r);
    r.write('vitest.config.ts', 'export default { test: { passWithNoTests: true } };\n');
    r.write('.eslintrc.json', '{}\n');
    r.write('.aidev/gates/check.mjs', 'process.exit(0);\n');
    const [res] = await s.run('g1', stageInput(r));
    expect(res!.status).toBe('fail');
    const messages = res!.findings.map((f) => f.message);
    expect(messages).toContain('Lint/test config file vitest.config.ts was modified.');
    expect(messages).toContain('Lint/test config file .eslintrc.json was added.');
    expect(messages.some((m) => m.includes('.aidev/gates/check.mjs'))).toBe(true);
  });

  it('heuristics', () => {
    expect(countTests(SAMPLE_TEST)).toBe(3);
    expect(countTests('@Test\nvoid a() {}\n@Test void b() {}', 'jvm')).toBe(2);
    expect(countTests('def test_a():\n  pass\nasync def test_b():\n  pass\n', 'py')).toBe(2);
    expect(countTests('func TestA(t *testing.T) {}', 'go')).toBe(1);
    expect(countSkipMarkers("xit('a')\ndescribe.only('b')")).toBe(2);
    expect(countSkipMarkers('@Disabled\nvoid a() {}', 'jvm')).toBe(1);
    expect(countSkipMarkers('@pytest.mark.skip\ndef test_a(): pass', 'py')).toBe(1);
    expect(countSkipMarkers('t.Skip("x")', 'go')).toBe(1);
    expect(countSkipMarkers("it('a', () => { skip(); })")).toBe(0);
    expect(isTestFile('src/a.test.ts')).toBe(true);
    expect(isTestFile('tests/test_a.py')).toBe(true);
    expect(isTestFile('pkg/a_test.go')).toBe(true);
    expect(isTestFile('src/FooTest.java')).toBe(true);
    expect(isTestFile('src/a.ts')).toBe(false);
    expect(isTestFile('test/data.json')).toBe(false);
    expect(isLintOrTestConfig('packages/x/eslint.config.mjs')).toBe(true);
    expect(isLintOrTestConfig('jest.config.ts')).toBe(true);
    expect(isLintOrTestConfig('src/config.ts')).toBe(false);
  });
});

describe('plan, verdict and diff-size gates', () => {
  it('G_PLAN: non-empty plan and no file changes', async () => {
    const r = repo(BASE_FILES);
    const s = await session(r);
    expect((await s.run('plan', { ...stageInput(r, 0), plan: '1. do it' }))[0]!.status).toBe('pass');
    expect((await s.run('plan', { ...stageInput(r, 0), plan: '  ' }))[0]).toMatchObject({ status: 'fail', findings: [{ message: 'The plan is empty.' }] });
    r.write('src/new.ts', 'x');
    const [res] = await s.run('plan', { ...stageInput(r, 0), plan: 'plan' });
    expect(res).toMatchObject({ status: 'fail', findings: [{ file: 'src/new.ts' }] });
  });

  const review = (verdict: 'pass' | 'fail', severities: Finding['severity'][]): ReviewResult => ({
    verdict,
    findings: severities.map((severity, i) => ({ id: `F${i + 1}`, file: 'a.ts', line: i, severity, message: `m${i}` })),
  });

  it('G3 verdict: counts by severity vs thresholds', async () => {
    const r = repo({ ...BASE_FILES, '.aidev/gates.yaml': 'gates:\n  verdict: { max_critical: 0, max_major: 1 }\n' });
    const s = await session(r);
    const g3 = async (rv: ReviewResult) => (await s.run('g3', { ...stageInput(r), review: rv }))[0]!;
    expect((await g3(review('pass', []))).status).toBe('pass');
    expect((await g3(review('fail', ['major', 'minor', 'minor']))).status).toBe('pass');
    const fail = await g3(review('fail', ['major', 'major']));
    expect(fail).toMatchObject({ gate: 'verdict', status: 'fail' });
    expect(fail.findings).toHaveLength(2);
    expect((await g3(review('pass', ['critical']))).status).toBe('fail');
  });

  it('G3 default thresholds are 0/0 without gates.yaml', async () => {
    const r = repo(BASE_FILES);
    const s = await session(r);
    expect((await s.run('g3', { ...stageInput(r), review: review('fail', ['major']) }))[0]!.status).toBe('fail');
    expect((await s.run('g3', { ...stageInput(r), review: review('pass', ['minor']) }))[0]!.status).toBe('pass');
  });

  it('G4 diff-size vs pre_pr.max_diff_lines', async () => {
    const r = repo({ ...BASE_FILES, '.aidev/gates.yaml': 'gates:\n  pre_pr: { max_diff_lines: 10 }\n' });
    const s = await session(r);
    const g4 = async (linesChanged: number) => (await s.run('g4', { ...stageInput(r), diff: { patch: '', files: [], linesChanged } }))[0]!;
    expect((await g4(10)).status).toBe('pass');
    const fail = await g4(11);
    expect(fail).toMatchObject({ gate: 'diff-size', status: 'fail', summary: '11/10 line(s) changed' });
    expect(fail.findings).toHaveLength(1);

    const s2 = await session(repo(BASE_FILES));
    expect((await s2.run('g4', { ...stageInput(r), diff: { patch: '', files: [], linesChanged: 100000 } }))[0]!.status).toBe('pass');
  });
});
