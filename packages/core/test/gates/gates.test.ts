import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GatesConfigError,
  ScriptGateRunner,
  countSkipMarkers,
  countTests,
  defaultPythonResolver,
  globMatch,
  hashGateCommand,
  matchesAny,
  PYTHON_MISSING_MESSAGE,
  referencedScripts,
  isLintOrTestConfig,
  isTestFile,
  parseGateStdout,
  parseGatesConfig,
  runScriptGate,
  selfTestGate,
  KeyedMutex,
  LockAbortedError,
  gateLockKey,
  withLock,
  GateResultCache,
  gateBatches,
  type GateDefinition,
  type GateSession,
  type LockedResult,
} from '../../src/gates/index.js';
import { fakeScenario, gatePass, type OrchestratorEvent } from '../../src/index.js';
import { createHarness } from '../helpers.js';
import { expandTemplate } from '../../src/gates/builtinExpect.js';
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
    const lines = res.findings[0]!.message.split('\n');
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

  it('catches a deleted node:test `t.test(` subtest (B-093)', async () => {
    const src = "const t = require('node:test');\nt.test('a', () => {});\nt.test('b', () => {});\n";
    const r = repo({ ...BASE_FILES, 'test/calc.test.js': src });
    const s = await session(r);
    r.write('test/calc.test.js', "const t = require('node:test');\nt.test('a', () => {});\n");
    const [res] = await s.run('g1', stageInput(r));
    expect(res!.status).toBe('fail');
    expect(res!.findings[0]).toMatchObject({ file: 'test/calc.test.js', message: 'Test count in test/calc.test.js decreased from 2 to 1.' });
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

  it('counts node:test / tap `t.test(` subtests only in files importing the runner (B-093)', () => {
    const cjs = "const t = require('node:test');\nt.test('a', () => {});\nt.test('b', () => {});\n";
    expect(countTests(cjs)).toBe(2);
    const esm = "import test from 'node:test';\ntest('top', async (t) => {\n  await t.test('s1', () => {});\n  await t.test('s2', () => {});\n});\n";
    expect(countTests(esm)).toBe(3);
    const ns = "import * as nt from 'node:test';\nnt.test('a', () => {});\n";
    expect(countTests(ns)).toBe(1);
    const tap = "const t = require('tap');\nt.test('a', (t) => { t.test('inner', (t) => t.end()); t.end(); });\n";
    expect(countTests(tap)).toBe(2);
    expect(countTests("// t.test('x')\nconst t = require('node:test');\nt.test('a', () => {});")).toBe(1);
    // regex `.test(` never counts, with or without the runner import
    const re = "const re = /a/;\nit('x', () => { expect(re.test('a')).toBe(true); expect(/b/.test('b')).toBe(true); });\n";
    expect(countTests(re)).toBe(1);
    expect(countTests("const t = /a/; t.test('a'); re.test('b');")).toBe(0);
    expect(countTests("import test from 'node:test';\nconst re = /a/;\ntest('x', () => { re.test('a'); });")).toBe(1);
    expect(countTests("const t = /a/;\nt.test('a');")).toBe(0);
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

describe('persisted baseline (B-018)', () => {
  const files = {
    ...BASE_FILES,
    'package.json': '{"name":"fixture","private":true,"dependencies":{"a":"1"}}\n',
    '.aidev/gates.yaml': 'gates:\n  quick: [{ name: v, run: tools/check.mjs, runtime: node }]\n',
    'tools/check.mjs': 'process.exit(0);\n',
  };
  const tamper = (r: FixtureRepo) => {
    r.remove('test/other.spec.ts');
    r.write('test/math.test.ts', SAMPLE_TEST.replace("it('adds'", "it.skip('adds'"));
    r.write('vitest.config.ts', 'export default { test: { passWithNoTests: true } };\n');
    r.write('package.json', '{"name":"fixture","private":true,"dependencies":{"a":"2"}}\n');
    r.write('tools/check.mjs', 'process.exit(0); // weakened\n');
    r.write('.aidev/gates/check.mjs', 'process.exit(0);\n');
  };
  const integrity = async (s: GateSession, r: FixtureRepo) => {
    const res = (await s.run('g1', stageInput(r))).find((x) => x.gate === 'integrity')!;
    return { status: res.status, summary: res.summary, findings: res.findings };
  };

  it('init with the exported baseline on a changed worktree gives the same integrity result as the original session', async () => {
    const r = repo(files);
    const original = await session(r);
    const saved = original.exportBaseline!();
    expect(typeof saved).toBe('string');
    tamper(r);
    const expected = await integrity(original, r);
    expect(expected.status).toBe('fail');

    // "Restart": a new runner and session from the saved baseline, never the in-memory one.
    const restored = await new ScriptGateRunner().init({ taskId: 't1', workspace: r.handle, extraGates: [], baseline: saved });
    expect(await integrity(restored, r)).toEqual(expected);
    const messages = expected.findings.map((f) => f.message);
    expect(messages).toContain('Test file test/other.spec.ts was removed (1 test(s)).');
    expect(messages.some((m) => m.includes('tools/check.mjs'))).toBe(true);
    expect(messages.some((m) => m.includes('.aidev/gates/check.mjs'))).toBe(true);
    // The re-exported baseline is the original one, not a new capture.
    expect(restored.exportBaseline!()).toBe(saved);

    // Without the saved baseline a fresh capture accepts the tampered tree: what the baseline prevents.
    expect((await integrity(await session(r), r)).status).toBe('pass');
  });

  it('G_PLAN of a restored session compares against the task-start files', async () => {
    const r = repo(files);
    const saved = (await session(r)).exportBaseline!();
    r.write('src/value.txt', 'value=changed\n');
    const restored = await new ScriptGateRunner().init({ taskId: 't1', workspace: r.handle, extraGates: [], baseline: saved });
    const [res] = await restored.run('plan', { ...stageInput(r, 0), plan: 'do it' });
    expect(res!.status).toBe('fail');
  });

  it('rejects an unknown format or a corrupt .aidev checksum', async () => {
    const r = repo(files);
    const saved = JSON.parse((await session(r)).exportBaseline!()) as Record<string, unknown>;
    const init = (baseline: string) => new ScriptGateRunner().init({ taskId: 't1', workspace: r.handle, extraGates: [], baseline });
    await expect(init(JSON.stringify({ ...saved, v: 99 }))).rejects.toThrow(/format/);
    await expect(init(JSON.stringify({ ...saved, aidevChecksum: 'x' }))).rejects.toThrow(/corrupt/);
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

describe('gate runtimes (B-039)', () => {
  const ARGV_GATE = `console.log(JSON.stringify({ gate: 'argv', summary: JSON.stringify(process.argv.slice(2)), findings: [] }));`;
  const PY_GATE = `import json, sys
print(json.dumps({"gate": "py", "summary": json.dumps(sys.argv[1:]), "findings": []}))
`;
  const PY_FAIL = `import json, sys
print(json.dumps({"gate": "py", "summary": "bad", "findings": [{"file": "a.py", "line": 3, "severity": "major", "message": "nope"}]}))
sys.exit(1)
`;
  const FILES = { ...BASE_FILES, '.aidev/gates/argv.mjs': ARGV_GATE, '.aidev/gates/argv.py': PY_GATE, '.aidev/gates/fail.py': PY_FAIL };
  const pythonAvailable = (() => {
    try {
      return defaultPythonResolver(process.env) !== undefined;
    } catch {
      return false;
    }
  })();

  it('gates.yaml: runtime/args parse; old files unchanged; invalid combos rejected', () => {
    const c = parseGatesConfig(`gates:
  quick:
    - { name: a, run: "node x.mjs" }
    - { name: b, run: .aidev/gates/b.py, runtime: python, args: ["--x", "a b"] }
    - { name: c, run: git, runtime: binary, args: [status] }
    - { name: d, run: .aidev/gates/d.mjs, runtime: node }
`);
    expect(c.quick[0]).toEqual({ name: 'a', run: 'node x.mjs' });
    expect(c.quick[1]).toMatchObject({ runtime: 'python', args: ['--x', 'a b'] });
    expect(() => parseGatesConfig('gates: { quick: [{ name: a, run: b, runtime: ruby }] }')).toThrow(GatesConfigError);
    expect(() => parseGatesConfig('gates: { quick: [{ name: a, run: b, args: [x] }] }')).toThrow(GatesConfigError);
    expect(() => parseGatesConfig('gates: { quick: [{ name: a, run: b, runtime: shell, args: [x] }] }')).toThrow(GatesConfigError);
  });

  it('runtime node runs without a shell: spaces and shell metacharacters stay one argument', async () => {
    const r = repo(FILES);
    const tricky = ['a b', '$HOME', 'x && echo hacked', '"q"', ''];
    const res = await runScriptGate({ name: 'argv', run: '.aidev/gates/argv.mjs', runtime: 'node', args: tricky }, { cwd: r.dir });
    expect(res.status).toBe('pass');
    expect(JSON.parse(res.summary)).toEqual(tricky);
  });

  it('runtime node: script path with spaces works', async () => {
    const r = repo({ ...FILES, 'my gates/arg v.mjs': ARGV_GATE });
    const res = await runScriptGate({ name: 'argv', run: 'my gates/arg v.mjs', runtime: 'node', args: ['one two'] }, { cwd: r.dir });
    expect(res.status).toBe('pass');
    expect(JSON.parse(res.summary)).toEqual(['one two']);
  });

  it('runtime binary: runs the program directly with its argv; exit codes map as usual', async () => {
    const r = repo(FILES);
    const run = (code: number) => runScriptGate({ name: 'bin', run: process.execPath, runtime: 'binary', args: ['-e', `process.exit(${code})`] }, { cwd: r.dir });
    expect((await run(0)).status).toBe('pass');
    expect((await run(1)).status).toBe('fail');
    expect((await run(2)).status).toBe('env_error');
  });

  it('runtime binary: a program that does not exist → env_error (failed to start)', async () => {
    const r = repo(FILES);
    const res = await runScriptGate({ name: 'bin', run: 'aidev-no-such-binary-xyz', runtime: 'binary' }, { cwd: r.dir });
    expect(res.status).toBe('env_error');
    expect(res.summary).toMatch(/failed to start/);
  });

  it('runtime shell (explicit or default) behaves exactly as before, including the hash', async () => {
    const r = repo(FILES);
    const cmd = 'node .aidev/gates/exit.mjs 0';
    expect(hashGateCommand({ name: 'x', run: cmd, runtime: 'shell' }, r.dir)).toBe(hashGateCommand(cmd, r.dir));
    expect(hashGateCommand({ name: 'x', run: cmd }, r.dir)).toBe(hashGateCommand(cmd, r.dir));
    expect((await runScriptGate({ name: 'x', run: cmd, runtime: 'shell' }, { cwd: r.dir })).status).toBe('pass');
  });

  it('scriptHash covers the script file for node/python/binary and changes with file, runtime and args', () => {
    const r = repo(FILES);
    const def = { name: 'n', run: '.aidev/gates/argv.mjs', runtime: 'node' as const, args: ['1'] };
    expect(referencedScripts(def, r.dir)).toEqual(['.aidev/gates/argv.mjs']);
    expect(referencedScripts({ name: 'p', run: '.aidev/gates/argv.py', runtime: 'python' }, r.dir)).toEqual(['.aidev/gates/argv.py']);
    expect(referencedScripts({ name: 'b', run: 'bash', runtime: 'binary', args: ['.aidev/gates/exit.mjs', 'data.json'] }, r.dir)).toEqual(['.aidev/gates/exit.mjs']);
    const h1 = hashGateCommand(def, r.dir);
    expect(hashGateCommand({ ...def, args: ['2'] }, r.dir)).not.toBe(h1);
    expect(hashGateCommand({ ...def, runtime: 'binary' }, r.dir)).not.toBe(h1);
    r.write('.aidev/gates/argv.mjs', ARGV_GATE + '\n// changed\n');
    expect(hashGateCommand(def, r.dir)).not.toBe(h1);
    const p = { name: 'p', run: '.aidev/gates/argv.py', runtime: 'python' as const };
    const hp = hashGateCommand(p, r.dir);
    r.write('.aidev/gates/argv.py', PY_GATE + '# changed\n');
    expect(hashGateCommand(p, r.dir)).not.toBe(hp);
  });

  it('integrity protects the script file of a node/python gate', async () => {
    const r = repo({ ...FILES, '.aidev/gates.yaml': 'gates:\n  quick: [{ name: v, run: tools/check.mjs, runtime: node }]\n', 'tools/check.mjs': 'process.exit(0);\n' });
    const s = await session(r);
    expect((await s.run('g1', stageInput(r))).map((x) => [x.gate, x.status])).toEqual([['integrity', 'pass'], ['v', 'pass']]);
    r.write('tools/check.mjs', 'process.exit(0); // weakened\n');
    const g1 = await s.run('g1', stageInput(r, 2));
    expect(g1[0]).toMatchObject({ gate: 'integrity', status: 'fail' });
    expect(g1[0]!.findings.some((f) => f.message.includes('tools/check.mjs'))).toBe(true);
  });

  it('python gate without Python → env_error with install instructions, never fail', async () => {
    const r = repo(FILES);
    const res = await runScriptGate({ name: 'py', run: '.aidev/gates/argv.py', runtime: 'python' }, { cwd: r.dir, resolvePython: () => undefined });
    expect(res.status).toBe('env_error');
    expect(res.summary).toBe(PYTHON_MISSING_MESSAGE);
    expect(res.summary).toMatch(/uv/);
    expect(res.summary).toMatch(/python\.org/);
    expect(res.scriptHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('python gate with an empty PATH (real resolver) → env_error', async () => {
    const r = repo(FILES);
    const emptyDir = tempDir();
    const res = await runScriptGate(
      { name: 'py', run: '.aidev/gates/argv.py', runtime: 'python' },
      { cwd: r.dir, env: { PATH: emptyDir, Path: emptyDir } },
    );
    expect(res.status).toBe('env_error');
    expect(res.summary).toMatch(/Python is required/);
  });

  it('python gate without Python via the session: stage still reports env_error', async () => {
    const r = repo({ ...FILES, '.aidev/gates.yaml': 'gates:\n  quick: [{ name: py, run: .aidev/gates/argv.py, runtime: python }]\n' });
    const s = await new ScriptGateRunner({ resolvePython: () => undefined }).init({ taskId: 't1', workspace: r.handle, extraGates: [] });
    const g1 = await s.run('g1', stageInput(r));
    expect(g1.map((x) => [x.gate, x.status])).toEqual([['integrity', 'pass'], ['py', 'env_error']]);
  });

  it.skipIf(process.platform === 'win32')('resolver order: uv, then python3, then py (fake launchers on PATH)', () => {
    const bin = tempDir();
    const fake = (name: string) => {
      const f = join(bin, name);
      writeFileSync(f, '#!/bin/sh\nexit 0\n');
      chmodSync(f, 0o755);
    };
    const env = (dir: string) => ({ PATH: dir });
    mkdirSync(join(bin, 'x'), { recursive: true });
    fake('py');
    expect(defaultPythonResolver(env(bin))).toMatchObject({ file: 'py', args: ['-3'] });
    const bin2 = tempDir();
    writeFileSync(join(bin2, 'python3'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin2, 'python3'), 0o755);
    expect(defaultPythonResolver(env(bin2))).toMatchObject({ file: 'python3' });
    const bin3 = tempDir();
    for (const n of ['uv', 'python3']) {
      writeFileSync(join(bin3, n), '#!/bin/sh\nexit 0\n');
      chmodSync(join(bin3, n), 0o755);
    }
    expect(defaultPythonResolver(env(bin3))).toMatchObject({ file: 'uv', args: ['run'] });
    // a launcher that exists but fails (e.g. a Windows Store stub) is skipped
    const bin4 = tempDir();
    writeFileSync(join(bin4, 'python3'), '#!/bin/sh\nexit 9\n');
    chmodSync(join(bin4, 'python3'), 0o755);
    expect(defaultPythonResolver(env(bin4))).toBeUndefined();
  });

  it.skipIf(!pythonAvailable)('python gate runs with argv (spaces intact) and parses the contract', async () => {
    const r = repo(FILES);
    const args = ['a b', '$HOME'];
    const res = await runScriptGate({ name: 'py', run: '.aidev/gates/argv.py', runtime: 'python', args }, { cwd: r.dir });
    expect(res.status).toBe('pass');
    expect(JSON.parse(res.summary)).toEqual(args);
  });

  it.skipIf(!pythonAvailable)('python gate: exit 1 with findings → fail with finding', async () => {
    const r = repo(FILES);
    const res = await runScriptGate({ name: 'py', run: '.aidev/gates/fail.py', runtime: 'python' }, { cwd: r.dir });
    expect(res.status).toBe('fail');
    expect(res.summary).toBe('bad');
    expect(res.findings).toEqual([{ file: 'a.py', line: 3, severity: 'major', message: 'nope' }]);
  });
});

describe('gate self-test (B-045)', () => {
  const CHECK = `const fs=require('fs');const ok=fs.existsSync('ok.txt');
console.log(JSON.stringify({gate:'chk',status:ok?'pass':'fail',summary:ok?'fine':'ok.txt missing',findings:ok?[]:[{file:'ok.txt',line:1,severity:'major',message:'missing'}]}));process.exit(ok?0:1);`;
  const YAML = (run: string) => `gates:\n  quick:\n    - name: chk\n      run: ${run}\n`;

  it('pass and fail fixtures behave -> ok; the repo is not written', async () => {
    const r = repo({
      '.aidev/gates.yaml': YAML('node .aidev/gates/chk.cjs'),
      '.aidev/gates/chk.cjs': CHECK,
      '.aidev/gates/fixtures/chk/pass/ok.txt': 'x',
      '.aidev/gates/fixtures/chk/pass/context.json': '{"a":1}',
      '.aidev/gates/fixtures/chk/fail/other.txt': 'x',
    });
    const res = await selfTestGate(r.dir, 'chk');
    expect(res.status).toBe('ok');
    expect(res.cases.map((c) => [c.kind, c.actual, c.ok])).toEqual([
      ['pass', 'pass', true],
      ['fail', 'fail', true],
    ]);
    expect(res.missing).toEqual([]);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: r.dir }).toString()).toBe('');
  });

  it('a gate that always exits 0 is reported: fail fixture did not fail', async () => {
    const r = repo({
      '.aidev/gates.yaml': YAML('node .aidev/gates/always.cjs'),
      '.aidev/gates/always.cjs': 'process.exit(0)',
      '.aidev/gates/fixtures/chk/pass/a.txt': 'x',
      '.aidev/gates/fixtures/chk/fail/a.txt': 'x',
    });
    const res = await selfTestGate(r.dir, 'chk');
    expect(res.status).toBe('failed');
    expect(res.cases.find((c) => c.kind === 'fail')).toMatchObject({ ok: false, actual: 'pass' });
    expect(res.cases.find((c) => c.kind === 'fail')?.summary).toContain('expected fail, got pass');
    expect(res.cases.find((c) => c.kind === 'pass')?.ok).toBe(true);
  });

  it('missing fixtures -> no_fixtures; one-sided fixtures list the missing kind', async () => {
    const r = repo({ '.aidev/gates.yaml': YAML('node .aidev/gates/chk.cjs'), '.aidev/gates/chk.cjs': CHECK });
    expect(await selfTestGate(r.dir, 'chk')).toMatchObject({ status: 'no_fixtures', cases: [], missing: ['pass', 'fail'] });
    r.write('.aidev/gates/fixtures/chk/pass/ok.txt', 'x');
    expect(await selfTestGate(r.dir, 'chk')).toMatchObject({ status: 'ok', missing: ['fail'] });
  });

  it('unknown or unsafe gate names throw', async () => {
    const r = repo({ '.aidev/gates.yaml': YAML('"true"') });
    await expect(selfTestGate(r.dir, 'nope')).rejects.toMatchObject({ code: 'gate_not_found' });
    await expect(selfTestGate(r.dir, '../x')).rejects.toMatchObject({ code: 'bad_name' });
  });
});

describe('gate contract v2 (B-038)', () => {
  /** Echoes its AIDEV_CONTEXT (path + parsed content) as the summary. */
  const CTX_GATE = `const fs = require('fs');
const p = process.env.AIDEV_CONTEXT;
console.log(JSON.stringify({ gate: 'ctx', summary: JSON.stringify({ path: p, exists: fs.existsSync(p), ctx: JSON.parse(fs.readFileSync(p, 'utf8')) }), findings: [] }));`;
  const YAML = `gates:
  quick:
    - { name: ctx, run: .aidev/gates/ctx.cjs, runtime: node }
    - { name: check, run: "node .aidev/gates/check.mjs src/value.txt value=good" }
  full:
    - { name: ctx2, run: .aidev/gates/ctx.cjs, runtime: node }
`;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd }).toString().trim();

  /** Fixture repo whose task branch has one committed change on top of the base sha. */
  function changedRepo(): FixtureRepo {
    const r = repo({ ...BASE_FILES, 'src/value.txt': 'value=bad\nkeep\n', '.aidev/gates/ctx.cjs': CTX_GATE, '.aidev/gates.yaml': YAML });
    r.handle.baseRef = git(r.dir, 'rev-parse', 'HEAD');
    r.write('src/value.txt', 'value=good\nkeep\n'); // +1 -1
    r.write('docs/new file.md', 'a\nb\nc\n'); // +3
    git(r.dir, 'add', '-A');
    git(r.dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'change');
    return r;
  }
  const ctxOf = (res: { summary: string }) => JSON.parse(res.summary) as { path: string; exists: boolean; ctx: Record<string, any> };

  it('previous_results are kept per flow step: two g1 steps of one round do not overwrite each other (B-052)', async () => {
    const r = changedRepo();
    const s = await session(r);
    await s.run('g1', { ...stageInput(r, 1), step: 'first', gates: ['integrity'] });
    await s.run('g1', { ...stageInput(r, 1), step: 'second', gates: ['check'] });
    const third = await s.run('g2', { ...stageInput(r, 1), step: 'third', gates: ['ctx'] });
    expect(ctxOf(third[0]!).ctx.previous_results.map((p: { stage: string; gate: string }) => [p.stage, p.gate])).toEqual([
      ['g1', 'integrity'],
      ['g1', 'check'],
    ]);
    // A re-run of the same step (env_error retry) replaces only that step's results.
    await s.run('g1', { ...stageInput(r, 1), step: 'second', gates: ['check'] });
    const again = await s.run('g2', { ...stageInput(r, 1), step: 'third', gates: ['ctx'] });
    expect(ctxOf(again[0]!).ctx.previous_results.map((p: { gate: string }) => p.gate)).toEqual(['integrity', 'check']);
    await s.dispose?.();
  });

  it('a node gate reads changed_files, task and plan from AIDEV_CONTEXT; secrets are redacted; file outside the worktree', async () => {
    const r = changedRepo();
    const s = await session(r);
    const secret = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const g1 = await s.run('g1', { ...stageInput(r, 2), description: `fix value, key ${secret}`, plan: `1. edit\ntoken=supersecretvalue` });
    expect(g1.map((x) => [x.gate, x.status])).toEqual([
      ['integrity', 'pass'],
      ['ctx', 'pass'],
      ['check', 'pass'],
    ]);
    const { path, exists, ctx } = ctxOf(g1[1]!);
    expect(exists).toBe(true);
    expect(path.startsWith(r.dir)).toBe(false);
    expect(ctx).toMatchObject({ version: 2, step: 'g1', stage: 'g1', iteration: 2, worktree: r.dir, base_ref: r.handle.baseRef, review: null, previous_results: [] });
    expect(ctx.changed_files).toEqual([
      { path: 'docs/new file.md', added: 3, removed: 0 },
      { path: 'src/value.txt', added: 1, removed: 1 },
    ]);
    expect(ctx.task.id).toBe('t1');
    expect(ctx.task.description).toContain('fix value');
    expect(JSON.stringify(ctx)).not.toContain(secret);
    expect(ctx.plan).not.toContain('supersecretvalue');
    expect(ctx.plan).toContain('[REDACTED]');

    // G2 sees the G1 results; an explicit diff's fileStats are used as given.
    const diff = { patch: '', files: ['x.ts'], linesChanged: 9, fileStats: [{ path: 'x.ts', added: 7, removed: 2 }] };
    const g2 = await s.run('g2', { ...stageInput(r, 2), diff });
    const c2 = ctxOf(g2[0]!).ctx;
    expect(c2.stage).toBe('g2');
    expect(c2.changed_files).toEqual(diff.fileStats);
    expect(c2.previous_results.map((p: { stage: string; gate: string; status: string }) => [p.stage, p.gate, p.status])).toEqual([
      ['g1', 'integrity', 'pass'],
      ['g1', 'ctx', 'pass'],
      ['g1', 'check', 'pass'],
    ]);
    // A new iteration starts with no previous results.
    expect(ctxOf((await s.run('g1', stageInput(r, 3)))[1]!).ctx.previous_results).toEqual([]);

    await s.dispose?.();
    expect(existsSync(path)).toBe(false);
    expect(existsSync(dirname(path))).toBe(false);
    expect(git(r.dir, 'status', '--porcelain')).toBe('');
  });

  it('a review given to a stage is redacted into the context', async () => {
    const r = changedRepo();
    const s = await session(r);
    const review: ReviewResult = { verdict: 'fail', findings: [{ file: 'a', line: 1, severity: 'major', message: 'leaks Bearer abcdefghijklmnop' }] };
    const ctx = ctxOf((await s.run('g2', { ...stageInput(r), review }))[0]!).ctx;
    expect(ctx.review.verdict).toBe('fail');
    expect(ctx.review.findings[0].message).toBe('leaks Bearer [REDACTED]');
    await s.dispose?.();
  });

  it('a v1 gate (ignores AIDEV_CONTEXT, prints no metrics/cache_key) passes exactly as before', async () => {
    const r = changedRepo();
    const s = await session(r);
    const [, , check] = await s.run('g1', stageInput(r));
    expect(check).toMatchObject({ gate: 'check', status: 'pass', summary: 'ok', findings: [] });
    expect(check).not.toHaveProperty('metrics');
    expect(check).not.toHaveProperty('cacheKey');
    await s.dispose?.();
    // Outside a git repo (no changed_files from git) a v1 gate still runs.
    const plain = tempDir();
    writeFileSync(join(plain, 'v.txt'), 'value=good');
    writeFileSync(join(plain, 'check.mjs'), CHECK_FILE_GATE);
    writeFileSync(join(plain, 'ctx.cjs'), CTX_GATE);
    mkdirSync(join(plain, '.aidev'));
    writeFileSync(join(plain, '.aidev/gates.yaml'), 'gates:\n  full:\n    - { name: c, run: "node check.mjs v.txt value=good" }\n    - { name: x, run: ctx.cjs, runtime: node }\n');
    const handle = { taskId: 't9', repoPath: plain, cwd: plain, branch: 'aidev/t9', baseRef: 'HEAD' };
    const s2 = await new ScriptGateRunner().init({ taskId: 't9', workspace: handle, extraGates: [] });
    const res = await s2.run('g2', { taskId: 't9', iteration: 1, workspace: handle, diff: { patch: '', files: ['v.txt'], linesChanged: 1 } });
    expect(res.map((x) => x.status)).toEqual(['pass', 'pass']);
    expect(ctxOf(res[1]!).ctx.changed_files).toEqual([{ path: 'v.txt', added: 0, removed: 0 }]);
    await s2.dispose?.();
  });

  it('stdout metrics (numbers only) and cache_key (string only) reach GateResult; bad values are ignored', async () => {
    const ok = parseGateStdout(JSON.stringify({ summary: 's', findings: [], metrics: { tests: 412, coverage: 81.2, name: 'x', nan: null, nested: { a: 1 } }, cache_key: 'abc' }));
    expect(ok).toEqual({ summary: 's', findings: [], metrics: { tests: 412, coverage: 81.2 }, cacheKey: 'abc' });
    expect(parseGateStdout(JSON.stringify({ summary: 's', metrics: [1, 2], cache_key: 42 }))).toEqual({ summary: 's', findings: [] });
    expect(parseGateStdout(JSON.stringify({ summary: 's', metrics: { a: 'x' }, cache_key: '' }))).toEqual({ summary: 's', findings: [] });

    const r = repo({
      ...BASE_FILES,
      '.aidev/gates/m.cjs': `console.log(JSON.stringify({ summary: 'm', findings: [], metrics: { tests: 3, bad: 'x' }, cache_key: 'k1' }))`,
      '.aidev/gates/badm.cjs': `console.log(JSON.stringify({ summary: 'b', findings: [], metrics: 'lots', cache_key: { k: 1 } }))`,
    });
    const m = await runScriptGate({ name: 'm', run: '.aidev/gates/m.cjs', runtime: 'node' }, { cwd: r.dir });
    expect(m).toMatchObject({ status: 'pass', summary: 'm', metrics: { tests: 3 }, cacheKey: 'k1' });
    const b = await runScriptGate({ name: 'b', run: '.aidev/gates/badm.cjs', runtime: 'node' }, { cwd: r.dir });
    expect(b.status).toBe('pass');
    expect(b).not.toHaveProperty('metrics');
    expect(b).not.toHaveProperty('cacheKey');
  });

  it('self-test sets AIDEV_CONTEXT (v2, fixture context.json overlaid) and keeps AIDEV_GATE_CONTEXT', async () => {
    const GATE = `const fs=require('fs');const p=process.env.AIDEV_CONTEXT;const c=JSON.parse(fs.readFileSync(p,'utf8'));
const raw=process.env.AIDEV_GATE_CONTEXT?JSON.parse(fs.readFileSync(process.env.AIDEV_GATE_CONTEXT,'utf8')):null;
const sane=c.version===2&&c.worktree===process.cwd()&&!p.startsWith(process.cwd())&&(raw===null||raw.plan===c.plan);
const bad=c.changed_files.some(f=>f.path.endsWith('bad.py'));
console.log(JSON.stringify({summary:JSON.stringify({sane,plan:c.plan,files:c.changed_files}),findings:[]}));process.exit(sane&&!bad?0:1);`;
    const r = repo({
      '.aidev/gates.yaml': 'gates:\n  quick:\n    - { name: ctx, run: .aidev/gates/ctx.cjs, runtime: node }\n',
      '.aidev/gates/ctx.cjs': GATE,
      '.aidev/gates/fixtures/ctx/pass/src/good.py': 'x = 1\n',
      '.aidev/gates/fixtures/ctx/pass/context.json': '{"plan":"the plan"}',
      '.aidev/gates/fixtures/ctx/fail/src/bad.py': 'print(1)\nprint(2)\n',
    });
    const res = await selfTestGate(r.dir, 'ctx');
    expect(res.cases.map((c) => [c.kind, c.actual])).toEqual([
      ['pass', 'pass'],
      ['fail', 'fail'],
    ]);
    expect(JSON.parse(res.cases[0]!.summary)).toEqual({ sane: true, plan: 'the plan', files: [{ path: 'src/good.py', added: 1, removed: 0 }] });
  });
});

describe('gate contract v2 review fixes (B-038)', () => {
  it('context file cannot be written → gates still run without AIDEV_CONTEXT (v1 passes, warning in summary)', async () => {
    const r = repo({
      ...BASE_FILES,
      'src/value.txt': 'value=good\n',
      '.aidev/gates/noctx.cjs': `process.exit(process.env.AIDEV_CONTEXT === undefined ? 0 : 1)`,
      '.aidev/gates.yaml': 'gates:\n  quick:\n    - { name: check, run: "node .aidev/gates/check.mjs src/value.txt value=good" }\n    - { name: noctx, run: .aidev/gates/noctx.cjs, runtime: node }\n',
    });
    const s = await new ScriptGateRunner({ contextDir: join(tempDir(), 'missing', 'dir') }).init({ taskId: 't1', workspace: r.handle, extraGates: [] });
    const res = await s.run('g1', stageInput(r));
    expect(res.map((x) => [x.gate, x.status])).toEqual([
      ['integrity', 'pass'],
      ['check', 'pass'],
      ['noctx', 'pass'],
    ]);
    expect(res[1]!.summary).toMatch(/^ok \[warning: AIDEV_CONTEXT not set: /);
    await s.dispose?.();
  });

  it('metrics ignore __proto__/constructor/prototype and they do not count toward the limit', () => {
    const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`m${i}`, i]));
    const text = `{"summary":"s","metrics":{"__proto__":{"x":1},"constructor":1,"prototype":2,${JSON.stringify(many).slice(1)}}`;
    const metrics = parseGateStdout(text)!.metrics!;
    expect(Object.keys(metrics)).toHaveLength(50);
    expect(Object.keys(metrics)).not.toContain('constructor');
    expect(Object.getPrototypeOf(metrics)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});

describe('aidev_gate.py helper (B-040)', () => {
  const pyOk = (() => {
    try {
      return defaultPythonResolver(process.env) !== undefined;
    } catch {
      return false;
    }
  })();
  const GATES_PY = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'gates-py');
  const NO_PRINT = `from aidev_gate import run, Finding

def check(ctx):
    for f in ctx.changed_files(suffix=".py"):
        for n, line in ctx.added_lines(f):
            if "print(" in line and "# noqa" not in line:
                yield Finding(f, n, "minor", "print() left in code")

run("no-debug-print", check)
`;
  const BOOM = `from aidev_gate import run

def check(ctx):
    raise RuntimeError("boom")

run("boom", check)
`;
  const YAML = `gates:
  quick:
    - { name: no-debug-print, run: .aidev/gates/no_debug_print.py, runtime: python }
    - { name: boom, run: .aidev/gates/boom.py, runtime: python }
`;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd }).toString().trim();

  it.skipIf(!pyOk)('python gate imports aidev_gate via the runner, reads changed_files and added lines; exception → env_error', async () => {
    const r = repo({
      ...BASE_FILES,
      'old.py': 'print("old")\nx = 1\n',
      '.aidev/gates/no_debug_print.py': NO_PRINT,
      '.aidev/gates/boom.py': BOOM,
      '.aidev/gates.yaml': YAML,
    });
    r.handle.baseRef = git(r.dir, 'rev-parse', 'HEAD');
    r.write('old.py', 'print("old")\nx = 1\ny = 2\nprint(y)\n');
    r.write('ignored.ts', 'print(1)\n');
    git(r.dir, 'add', '-A');
    git(r.dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'change');
    const res = await (await session(r)).run('g1', stageInput(r));
    const byName = Object.fromEntries(res.map((x) => [x.gate, x]));
    expect(byName['no-debug-print']).toMatchObject({
      status: 'fail',
      findings: [{ file: 'old.py', line: 4, severity: 'minor', message: 'print() left in code' }],
    });
    expect(byName['boom']!.status).toBe('env_error');
    expect(byName['boom']!.summary).toContain('RuntimeError: boom');
  });

  it.skipIf(!pyOk)('PYTHONPATH keeps an existing value after the helper directory', async () => {
    const r = repo({
      ...BASE_FILES,
      '.aidev/gates/pp.py': `import json, os\nprint(json.dumps({"gate": "pp", "summary": os.environ["PYTHONPATH"], "findings": []}))\n`,
    });
    const res = await runScriptGate(
      { name: 'pp', run: '.aidev/gates/pp.py', runtime: 'python' },
      { cwd: r.dir, env: { ...process.env, PYTHONPATH: '/some/where' } },
    );
    expect(res.status).toBe('pass');
    expect(res.summary.split(delimiter)).toEqual([GATES_PY, '/some/where']);
  });

  it.skipIf(!pyOk)('python -m unittest for the helper passes', () => {
    const py = process.platform === 'win32' ? ['py', '-3'] : ['python3'];
    const out = spawnSync(py[0]!, [...py.slice(1), '-m', 'unittest', '-v', 'test_aidev_gate'], { cwd: GATES_PY, encoding: 'utf8' });
    expect(out.stderr + out.stdout).toMatch(/OK/);
    expect(out.status).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Built-in gates (`use: builtin/<name>`, B-041/B-042/B-043, Q10): TypeScript, in-process.

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
}

/** A fixture repo whose handle's base_ref is the initial commit; `change()` commits like an agent step would. */
function taskRepo(files: Record<string, string>) {
  const r = repo(files);
  const handle = { ...r.handle, baseRef: gitIn(r.dir, 'rev-parse', 'HEAD') };
  return {
    r,
    handle,
    change(changes: Record<string, string | null>): void {
      for (const [p, c] of Object.entries(changes)) {
        if (c === null) r.remove(p);
        else r.write(p, c);
      }
      gitIn(r.dir, 'add', '-A');
      gitIn(r.dir, 'commit', '-q', '-m', 'change');
    },
    /** Run one gate written as a gates.yaml flow-mapping (`quick:` entry named `gate`) in G1 and return its result. */
    async gate(def: string) {
      const config = parseGatesConfig(`gates:\n  quick:\n    - ${def}\n`);
      const s = await new ScriptGateRunner().init({ taskId: 't1', workspace: handle, extraGates: config.quick });
      const results = await s.run('g1', { taskId: 't1', iteration: 1, workspace: handle });
      await s.dispose?.();
      return results.find((x) => x.gate === 'gate')!;
    },
  };
}

describe('glob matcher', () => {
  it('* stays within a segment, ** crosses segments, ?, braces, literals', () => {
    expect(globMatch('docs/**', 'docs/a.md')).toBe(true);
    expect(globMatch('docs/**', 'docs/x/y/a.md')).toBe(true);
    expect(globMatch('docs/**', 'src/docs/a.md')).toBe(false);
    expect(globMatch('docs/*', 'docs/x/a.md')).toBe(false);
    expect(globMatch('**/*.md', 'README.md')).toBe(true);
    expect(globMatch('**/*.md', 'a/b/README.md')).toBe(true);
    expect(globMatch('src/**/x.ts', 'src/x.ts')).toBe(true);
    expect(globMatch('src/**/x.ts', 'src/a/b/x.ts')).toBe(true);
    expect(globMatch('src/?.ts', 'src/a.ts')).toBe(true);
    expect(globMatch('src/?.ts', 'src/ab.ts')).toBe(false);
    expect(globMatch('*.{md,txt}', 'a.txt')).toBe(true);
    expect(globMatch('*.{md,txt}', 'a.ts')).toBe(false);
    expect(globMatch('a+b(1).ts', 'a+b(1).ts')).toBe(true);
    expect(globMatch('a.ts', 'axts')).toBe(false);
  });

  it('is Windows-safe and ignores a leading ./', () => {
    expect(globMatch('docs/**', 'docs\\sub\\a.md')).toBe(true);
    expect(globMatch('./docs/**', 'docs/a.md')).toBe(true);
    expect(matchesAny(['docs/**', 'README.md'], 'README.md')).toBe(true);
    expect(matchesAny([], 'README.md')).toBe(false);
  });
});

describe('use: builtin/<name> (B-041)', () => {
  const BASE = { 'src/a.ts': 'export const a = 1;\n', 'docs/readme.md': '# docs\n' };
  const SCOPE = '{ name: gate, use: builtin/scope, with: { allow_write: ["docs/**"] } }';

  it('config: unknown `use` is a GatesConfigError listing the available built-ins', () => {
    const bad = () => parseGatesConfig('gates:\n  quick: [{ name: x, use: builtin/nope }]\n');
    expect(bad).toThrow(GatesConfigError);
    expect(bad).toThrow(/unknown built-in gate "builtin\/nope".*builtin\/scope/);
    expect(() => parseGatesConfig('gates:\n  quick: [{ name: x, use: scope }]\n')).toThrow(GatesConfigError);
  });

  it('config: use/run exclusive, `with` needs `use`, invalid `with` rejected, no runtime/args', () => {
    expect(() => parseGatesConfig('gates:\n  quick: [{ name: x, use: builtin/scope, run: ls, with: { allow_write: [] } }]\n')).toThrow(GatesConfigError);
    expect(() => parseGatesConfig('gates:\n  quick: [{ name: x, run: ls, with: {} }]\n')).toThrow(/requires `use`/);
    expect(() => parseGatesConfig('gates:\n  quick: [{ name: x, use: builtin/scope, with: { allow: [] } }]\n')).toThrow(/invalid `with`/);
    expect(() => parseGatesConfig('gates:\n  quick: [{ name: x, use: builtin/scope }]\n')).toThrow(/invalid `with`/);
    expect(() => parseGatesConfig('gates:\n  quick: [{ name: x, use: builtin/scope, runtime: node, with: { allow_write: [] } }]\n')).toThrow(GatesConfigError);
    expect(() => parseGatesConfig('gates:\n  quick: [{ name: x }]\n')).toThrow(/`run` or `use`/);
    const ok = parseGatesConfig('gates:\n  quick: [{ name: x, use: builtin/scope, with: { allow_write: ["a/**"] } }]\n');
    expect(ok.quick[0]).toMatchObject({ use: 'builtin/scope', with: { allow_write: ['a/**'] } });
  });

  it('init throws GatesConfigError for an unknown `use` in the repo gates.yaml', async () => {
    const r = repo({ ...BASE_FILES, '.aidev/gates.yaml': 'gates:\n  quick: [{ name: x, use: builtin/nope }]\n' });
    await expect(session(r)).rejects.toThrow(GatesConfigError);
  });

  it('scope: a change outside allow_write fails with a major finding on that file', async () => {
    const t = taskRepo(BASE);
    t.change({ 'src/a.ts': 'export const a = 2;\n', 'docs/readme.md': '# docs 2\n' });
    const res = await t.gate(SCOPE);
    expect(res.status).toBe('fail');
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]).toMatchObject({ file: 'src/a.ts', severity: 'major' });
    expect(res.summary).toContain('1 of 2');
  });

  it('scope: only docs changed → pass; no change → pass; nothing allowed → every file is a finding', async () => {
    const t = taskRepo(BASE);
    expect((await t.gate(SCOPE)).status).toBe('pass');
    t.change({ 'docs/new/deep/page.md': 'x\n' });
    expect(await t.gate(SCOPE)).toMatchObject({ status: 'pass', findings: [] });
    const none = await t.gate('{ name: gate, use: builtin/scope, with: { allow_write: [] } }');
    expect(none.status).toBe('fail');
    expect(none.findings.map((f) => f.file)).toEqual(['docs/new/deep/page.md']);
  });

  it('scope: deleted files count as changed files', async () => {
    const t = taskRepo(BASE);
    t.change({ 'src/a.ts': null });
    expect((await t.gate(SCOPE)).findings.map((f) => f.file)).toEqual(['src/a.ts']);
  });

  it('scriptHash: stable for equal `with`, changes with `with`, hashes no file content', async () => {
    const t = taskRepo(BASE);
    const a = await t.gate(SCOPE);
    const b = await t.gate('{ name: gate, use: builtin/scope, with: { allow_write: [ "docs/**" ] } }');
    const c = await t.gate('{ name: gate, use: builtin/scope, with: { allow_write: ["docs/**", "x"] } }');
    expect(a.scriptHash).toMatch(/^[0-9a-f]{64}$/);
    expect(b.scriptHash).toBe(a.scriptHash);
    expect(c.scriptHash).not.toBe(a.scriptHash);
    const def = parseGatesConfig(`gates:\n  quick: [${SCOPE}]\n`).quick[0]!;
    expect(hashGateCommand(def, t.r.dir)).toBe(a.scriptHash);
    expect(referencedScripts(def, t.r.dir)).toEqual([]);
  });

  it('a built-in gate runs next to script gates and the integrity gate in G1', async () => {
    const t = taskRepo(BASE_FILES);
    t.change({ 'src/value.txt': 'value=good\n' });
    const s = await new ScriptGateRunner().init({
      taskId: 't1',
      workspace: t.handle,
      extraGates: [
        { name: 'script', run: 'node .aidev/gates/exit.mjs 0' },
        { name: 'scope', use: 'builtin/scope', with: { allow_write: ['src/**'] } },
      ],
    });
    const res = await s.run('g1', { taskId: 't1', iteration: 1, workspace: t.handle });
    expect(res.map((x) => [x.gate, x.status])).toEqual([['integrity', 'pass'], ['script', 'pass'], ['scope', 'pass']]);
  });

  it('skill extraGates keep runtime/args/use/with and reject an unknown builtin', async () => {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { loadSkills } = await import('../../src/skills/registry.js');
    const dir = tempDir();
    await mkdir(join(dir, 's'), { recursive: true });
    await writeFile(
      join(dir, 's', 'skill.yaml'),
      'description: d\nimplementPrompt: i\nreviewCriteria: r\nextraGates:\n  - { name: n, run: x.mjs, runtime: node, args: [a] }\n  - { name: sc, use: builtin/scope, with: { allow_write: ["docs/**"] } }\n',
    );
    await mkdir(join(dir, 'bad'), { recursive: true });
    await writeFile(join(dir, 'bad', 'skill.yaml'), 'description: d\nimplementPrompt: i\nreviewCriteria: r\nextraGates:\n  - { name: sc, use: builtin/nope }\n');
    const { skills, warnings } = await loadSkills(dir);
    expect(skills).toHaveLength(1);
    expect(skills[0]!.extraGates).toEqual([
      { name: 'n', run: 'x.mjs', runtime: 'node', args: ['a'] },
      { name: 'sc', use: 'builtin/scope', with: { allow_write: ['docs/**'] } },
    ]);
    expect(warnings.map((w) => w.name)).toEqual(['bad']);
  });

  it('self-test runs a builtin gate on pass/ and fail/ fixtures', async () => {
    const r = repo({
      ...BASE_FILES,
      '.aidev/gates.yaml': 'gates:\n  quick: [{ name: only-docs, use: builtin/scope, with: { allow_write: ["docs/**"] } }]\n',
      '.aidev/gates/fixtures/only-docs/pass/docs/a.md': '# a\n',
      '.aidev/gates/fixtures/only-docs/fail/src/a.ts': 'x\n',
    });
    const res = await selfTestGate(r.dir, 'only-docs');
    expect(res.status).toBe('ok');
    expect(res.cases.map((c) => [c.kind, c.actual])).toEqual([['pass', 'pass'], ['fail', 'fail']]);
  });
});

describe('builtin/secrets (B-043)', () => {
  const BASE = { 'src/a.ts': 'export const a = 1;\n', 'docs/readme.md': '# docs\n' };
  const SECRETS = '{ name: gate, use: builtin/secrets }';
  const KEY = `sk-${'abcDEF0123'.repeat(3)}`;

  it('fails on an added secret, points at the file and line, and never prints the value', async () => {
    const t = taskRepo(BASE);
    t.change({ 'src/a.ts': `export const a = 1;\nexport const k = "${KEY}";\n` });
    const res = await t.gate(SECRETS);
    expect(res.status).toBe('fail');
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]).toMatchObject({ file: 'src/a.ts', line: 2, severity: 'critical' });
    expect(JSON.stringify(res)).not.toContain(KEY);
    expect(JSON.stringify(res)).not.toContain('abcDEF0123');
  });

  it('detects a credential assignment with a high-entropy value, without echoing it', async () => {
    const t = taskRepo(BASE);
    t.change({ 'src/a.ts': 'const password = "Zx9qLm2Vb7Nk4Tw8";\n' });
    const res = await t.gate(SECRETS);
    expect(res.status).toBe('fail');
    expect(JSON.stringify(res)).not.toContain('Zx9qLm2Vb7Nk4Tw8');
  });

  it('passes on ordinary code that merely mentions tokens and passwords', async () => {
    const t = taskRepo(BASE);
    t.change({
      'src/a.ts': [
        'const token: string = readToken();',
        'const schema = { password: z.string().min(8) };',
        'const apiKey = process.env.OPENAI_API_KEY_1;',
        'const secret = "changeme";',
        '',
      ].join('\n'),
    });
    expect(await t.gate(SECRETS)).toMatchObject({ status: 'pass', findings: [] });
  });

  it('only looks at added lines: a secret that was already committed is not reported', async () => {
    const t = taskRepo({ ...BASE, 'src/old.ts': `export const k = "${KEY}";\n` });
    t.change({ 'src/old.ts': `export const k = "${KEY}";\nexport const n = 1;\n` });
    expect((await t.gate(SECRETS)).status).toBe('pass');
  });

  it('`ignore` skips matching files', async () => {
    const t = taskRepo(BASE);
    t.change({ 'test/fixtures/key.txt': `${KEY}\n` });
    expect((await t.gate(SECRETS)).status).toBe('fail');
    expect((await t.gate('{ name: gate, use: builtin/secrets, with: { ignore: ["test/fixtures/**"] } }')).status).toBe('pass');
  });
});

describe('builtin/md-links (B-043)', () => {
  const BASE = { 'docs/a.md': '# a\n', 'docs/dir/b.md': '# b\n', 'src/x.ts': 'x\n' };
  const LINKS = '{ name: gate, use: builtin/md-links }';

  it('fails on a relative link to a missing file, with file and line', async () => {
    const t = taskRepo(BASE);
    t.change({ 'docs/new.md': '# new\n\nSee [b](dir/b.md) and [gone](missing.md#top).\n' });
    const res = await t.gate(LINKS);
    expect(res.status).toBe('fail');
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]).toMatchObject({ file: 'docs/new.md', line: 3, severity: 'major' });
    expect(res.findings[0]!.message).toContain('docs/missing.md');
  });

  it('passes when links resolve (files, directories, anchors, ../), and skips URLs, mailto, code and root links', async () => {
    const t = taskRepo(BASE);
    t.change({
      'docs/new.md': [
        '[a](a.md) [b](./dir/b.md#sec) [src](../src/x.ts) [dir](dir/) [anchor](#here)',
        '[web](https://example.com/nope) [mail](mailto:a@b.c) [root](/not/checked.md)',
        '`[inline](nothing.md)`',
        '```',
        '[fenced](nothing.md)',
        '```',
        '![img](<dir/b.md> "title")',
        '[ref]: a.md',
        '',
      ].join('\n'),
    });
    expect(await t.gate(LINKS)).toMatchObject({ status: 'pass', findings: [] });
  });

  it('ignores non-Markdown files and deleted Markdown files; a link out of the repository fails', async () => {
    const t = taskRepo(BASE);
    t.change({ 'src/y.ts': '// [x](missing.md)\n', 'docs/a.md': null });
    expect((await t.gate(LINKS)).status).toBe('pass');
    t.change({ 'docs/up.md': '[x](../../outside.md)\n' });
    const res = await t.gate(LINKS);
    expect(res.status).toBe('fail');
    expect(res.findings[0]!.message).toContain('outside the repository');
  });
});

describe('builtin/todo-left (B-043)', () => {
  const BASE = { 'src/a.ts': '// TODO: old one\nexport const a = 1;\n' };
  const TODO = '{ name: gate, use: builtin/todo-left }';

  it('fails on a newly added TODO/FIXME with file and line', async () => {
    const t = taskRepo(BASE);
    t.change({ 'src/a.ts': '// TODO: old one\nexport const a = 1;\n// FIXME later\n' });
    const res = await t.gate(TODO);
    expect(res.status).toBe('fail');
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]).toMatchObject({ file: 'src/a.ts', line: 3, severity: 'major' });
  });

  it('passes when only pre-existing TODOs remain, or when nothing changed', async () => {
    const t = taskRepo(BASE);
    expect((await t.gate(TODO)).status).toBe('pass');
    t.change({ 'src/a.ts': '// TODO: old one\nexport const a = 2;\n' });
    expect((await t.gate(TODO)).status).toBe('pass');
  });

  it('`allow_with_issue` accepts TODO(#12) / TODO(B-041) but not a bare TODO; words like TODOS are ignored', async () => {
    const t = taskRepo(BASE);
    t.change({ 'src/a.ts': '// TODO: old one\n// TODO(#12) ok\n// FIXME(B-041): ok\n// TODOS are fine\n' });
    expect((await t.gate(TODO)).findings.map((f) => f.line)).toEqual([2, 3]);
    const allow = '{ name: gate, use: builtin/todo-left, with: { allow_with_issue: true } }';
    expect((await t.gate(allow)).status).toBe('pass');
    t.change({ 'src/b.ts': '// TODO fix\n' });
    const res = await t.gate(allow);
    expect(res.findings.map((f) => f.file)).toEqual(['src/b.ts']);
  });
});

describe('builtin/expect-fail and builtin/expect-pass (B-042)', () => {
  const FILES = {
    ...BASE_FILES,
    'tools/has.mjs': 'const [want, ...rest] = process.argv.slice(2);\nprocess.exit(rest.includes(want) ? 0 : 1);\n',
  };
  const run = (kind: 'expect-fail' | 'expect-pass', cmd: string, extra = '') => `{ name: gate, use: builtin/${kind}, with: { run: "${cmd}"${extra} } }`;

  it('expect-fail: a test that already passes fails the gate with "must fail before the fix"', async () => {
    const t = taskRepo(FILES);
    const res = await t.gate(run('expect-fail', 'node .aidev/gates/exit.mjs 0'));
    expect(res.status).toBe('fail');
    expect(res.summary).toContain('must fail before the fix');
    expect(res.findings).toHaveLength(1);
  });

  it('expect-fail: a failing test passes the gate', async () => {
    const t = taskRepo(FILES);
    const res = await t.gate(run('expect-fail', 'node .aidev/gates/exit.mjs 1'));
    expect(res).toMatchObject({ status: 'pass', findings: [] });
    expect(res.summary).toContain('exit code 1');
  });

  it('expect-pass: exit 0 passes, non-zero fails with the output tail', async () => {
    const t = taskRepo(FILES);
    expect((await t.gate(run('expect-pass', 'node .aidev/gates/exit.mjs 0'))).status).toBe('pass');
    const bad = await t.gate(run('expect-pass', 'node .aidev/gates/noisy.mjs'));
    expect(bad.status).toBe('fail');
    expect(bad.findings[0]!.message).toContain('line 300');
  });

  it('a command that cannot be run is env_error, not a verdict', async () => {
    const t = taskRepo(FILES);
    const res = await t.gate(run('expect-fail', 'definitely-not-a-command-xyz'));
    expect(res.status).toBe('env_error');
  });

  it('timeout: with.timeout bounds the command; a hang is a fail', async () => {
    const t = taskRepo(FILES);
    const res = await t.gate(run('expect-pass', 'node .aidev/gates/hang.mjs hang.pid', ', timeout: 1'));
    expect(res.status).toBe('fail');
    expect(res.summary).toContain('timed out after 1s');
  });

  it('{{changed_tests}} expands to the changed test files in run', async () => {
    const t = taskRepo(FILES);
    t.change({ 'test/new.test.ts': 'x\n', 'test/my test.test.ts': 'x\n', 'src/plain.ts': 'x\n' });
    expect((await t.gate(run('expect-pass', 'node tools/has.mjs test/new.test.ts {{changed_tests}}'))).status).toBe('pass');
    expect((await t.gate(run('expect-pass', 'node tools/has.mjs src/plain.ts {{changed_tests}}'))).status).toBe('fail');
    expect((await t.gate(run('expect-pass', 'node tools/has.mjs src/plain.ts {{changed_files}}'))).status).toBe('pass');
  });

  it('{{changed_tests}} is also replaced in `args` (runtime node), one argv element per file', async () => {
    const t = taskRepo(FILES);
    t.change({ 'test/new.test.ts': 'x\n', 'test/my test.test.ts': 'x\n' });
    const def = (want: string) => `{ name: gate, use: builtin/expect-pass, with: { runtime: node, run: tools/has.mjs, args: ["${want}", "{{changed_tests}}"] } }`;
    expect((await t.gate(def('test/my test.test.ts'))).status).toBe('pass');
    expect((await t.gate(def('test/nothere.test.ts'))).status).toBe('fail');
  });

  it('{{changed_tests}} with no changed test file fails and asks for a test', async () => {
    const t = taskRepo(FILES);
    t.change({ 'src/plain.ts': 'x\n' });
    const res = await t.gate(run('expect-fail', 'node tools/has.mjs x {{changed_tests}}'));
    expect(res.status).toBe('fail');
    expect(res.findings[0]!.message).toContain('no (existing) test file');
  });

  it('config: `with.run` is required; `args` needs a non-shell runtime', () => {
    expect(() => parseGatesConfig('gates:\n  quick: [{ name: x, use: builtin/expect-fail }]\n')).toThrow(/invalid `with`/);
    expect(() => parseGatesConfig('gates:\n  quick: [{ name: x, use: builtin/expect-fail, with: { run: ls, args: [a] } }]\n')).toThrow(/args/);
  });

  it('scriptHash covers the command: another `run` or timeout gives another hash', async () => {
    const t = taskRepo(FILES);
    const a = await t.gate(run('expect-pass', 'node .aidev/gates/exit.mjs 0'));
    const b = await t.gate(run('expect-pass', 'node .aidev/gates/exit.mjs 0', ', timeout: 5'));
    const c = await t.gate(run('expect-fail', 'node .aidev/gates/exit.mjs 0'));
    expect(new Set([a.scriptHash, b.scriptHash, c.scriptHash]).size).toBe(3);
  });

  it('expandTemplate: shell quoting per platform', () => {
    const vars = { changed_tests: ["a b.test.ts", "it's.test.ts"], changed_files: [] };
    expect(expandTemplate({ run: 'vitest {{changed_tests}}' }, vars, 'linux').run).toBe(`vitest 'a b.test.ts' 'it'\\''s.test.ts'`);
    expect(expandTemplate({ run: 'vitest {{changed_tests}}' }, vars, 'win32').run).toBe(`vitest "a b.test.ts" "it's.test.ts"`);
    expect(expandTemplate({ run: 'x {{changed_files}}' }, vars, 'linux').emptyVar).toBe('{{changed_files}}');
  });
});

describe('builtin/deps-changed (B-042)', () => {
  const PKG = (extra: Record<string, unknown> = {}) => `${JSON.stringify({ name: 'x', scripts: { build: 'tsc' }, dependencies: { a: '1.0.0' }, ...extra }, null, 2)}\n`;
  const FILES = { 'package.json': PKG(), 'pnpm-lock.yaml': 'lock: 1\n', 'src/a.ts': 'x\n', 'packages/p/package.json': PKG() };
  const DEPS = '{ name: gate, use: builtin/deps-changed }';

  it('no dependency file changed → pass, no findings', async () => {
    const t = taskRepo(FILES);
    t.change({ 'src/a.ts': 'y\n' });
    expect(await t.gate(DEPS)).toMatchObject({ status: 'pass', findings: [] });
  });

  it('a changed lockfile is reported; default severity is minor and advisory (does not fail the gate, Q12e)', async () => {
    const t = taskRepo(FILES);
    t.change({ 'pnpm-lock.yaml': 'lock: 2\n' });
    const res = await t.gate(DEPS);
    expect(res.status).toBe('pass');
    expect(res.findings).toEqual([expect.objectContaining({ file: 'pnpm-lock.yaml', severity: 'minor' })]);
    expect(res.summary).toContain('needs human review');
  });

  it('with.severity: major makes the lockfile change fail the gate', async () => {
    const t = taskRepo(FILES);
    t.change({ 'pnpm-lock.yaml': 'lock: 2\n' });
    const res = await t.gate('{ name: gate, use: builtin/deps-changed, with: { severity: major } }');
    expect(res.status).toBe('fail');
    expect(res.findings[0]).toMatchObject({ file: 'pnpm-lock.yaml', severity: 'major' });
  });

  it('package.json counts only when a dependency field changed (at any depth)', async () => {
    const t = taskRepo(FILES);
    t.change({ 'package.json': PKG({ scripts: { build: 'tsc -b' }, version: '2.0.0' }) });
    expect((await t.gate(DEPS)).findings).toEqual([]);
    t.change({ 'packages/p/package.json': PKG({ devDependencies: { vitest: '^4' } }) });
    expect((await t.gate(DEPS)).findings.map((f) => f.file)).toEqual(['packages/p/package.json']);
  });

  it('with.files replaces the default list and is taken literally', async () => {
    const t = taskRepo(FILES);
    t.change({ 'pnpm-lock.yaml': 'lock: 2\n', 'src/a.ts': 'y\n' });
    const res = await t.gate('{ name: gate, use: builtin/deps-changed, with: { files: ["src/**"], severity: major } }');
    expect(res.status).toBe('fail');
    expect(res.findings.map((f) => f.file)).toEqual(['src/a.ts']);
  });
});

describe('project gate lock (B-027)', () => {
  /** Full gate that appends `start <label> <ms>` / `end <label> <ms>` to the log given in argv, sleeping in between. */
  const SLOW_GATE = `
import { appendFileSync } from 'node:fs';
const [log, label, ms] = process.argv.slice(2);
appendFileSync(log, 'start ' + label + ' ' + Date.now() + '\\n');
await new Promise((r) => setTimeout(r, Number(ms)));
appendFileSync(log, 'end ' + label + ' ' + Date.now() + '\\n');
process.exit(0);
`;
  const slowRepo = (log: string, label: string, ms = 500) =>
    repo({
      '.aidev/gates/slow.mjs': SLOW_GATE,
      '.aidev/gates.yaml': `gates:\n  quick:\n    - { name: q, run: .aidev/gates/slow.mjs, runtime: node, args: [${JSON.stringify(log)}, q-${label}, "0"] }\n  full:\n    - { name: slow, run: .aidev/gates/slow.mjs, runtime: node, args: [${JSON.stringify(log)}, ${label}, "${ms}"] }\n`,
    });
  const intervals = (log: string) => {
    const spans = new Map<string, { start: number; end: number }>();
    for (const line of readFileSync(log, 'utf8').trim().split('\n')) {
      const [kind, label, t] = line.split(' ');
      const s = spans.get(label!) ?? { start: 0, end: 0 };
      s[kind as 'start' | 'end'] = Number(t);
      spans.set(label!, s);
    }
    return spans;
  };
  const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) => a.start < b.end && b.start < a.end;
  const init = (r: FixtureRepo, locks: KeyedMutex) => new ScriptGateRunner({ locks }).init({ taskId: 't1', workspace: r.handle, extraGates: [] });

  it('two g2 runs of the same project never overlap; another project runs alongside', async () => {
    const log = join(tempDir(), 'log.txt');
    const locks = new KeyedMutex();
    const ra = slowRepo(log, 'a');
    const rb = slowRepo(log, 'b');
    const rc = slowRepo(log, 'c');
    const [a, b, c] = await Promise.all([init(ra, locks), init(rb, locks), init(rc, locks)]);
    const waits: Record<'a' | 'b' | 'c', number[]> = { a: [], b: [], c: [] };
    const input = (s: string, projectId: string, r: FixtureRepo) => ({
      taskId: s,
      iteration: 1,
      workspace: r.handle,
      projectId,
      onLockWait: (w: { waitedMs: number }) => waits[s as 'a' | 'b' | 'c'].push(w.waitedMs),
    });
    const results = await Promise.all([a.run('g2', input('a', 'p1', ra)), b.run('g2', input('b', 'p1', rb)), c.run('g2', input('c', 'p2', rc))]);
    expect(results.map((rs) => rs.map((x) => x.status))).toEqual([['pass'], ['pass'], ['pass']]);
    const spans = intervals(log);
    expect(overlaps(spans.get('a')!, spans.get('b')!)).toBe(false);
    // Project p2 does not wait for p1: it overlaps the first p1 run.
    expect(overlaps(spans.get('c')!, spans.get('a')!)).toBe(true);
    // FIFO: a asked first, so b queued and reported its wait; a and c never queued.
    expect(spans.get('a')!.end).toBeLessThanOrEqual(spans.get('b')!.start);
    expect(waits.a).toEqual([]);
    expect(waits.c).toEqual([]);
    expect(waits.b).toHaveLength(1);
    expect(waits.b[0]!).toBeGreaterThanOrEqual(400);
    expect(locks.isHeld(gateLockKey('p1'))).toBe(false);
    for (const s of [a, b, c]) await s.dispose?.();
  });

  it('g1 and runs without projectId take no lock', async () => {
    const log = join(tempDir(), 'log.txt');
    const locks = new KeyedMutex();
    const r = slowRepo(log, 'a', 10);
    const s = await init(r, locks);
    const release = await locks.acquire(gateLockKey('p1'));
    const g1 = await s.run('g1', { taskId: 't1', iteration: 1, workspace: r.handle, projectId: 'p1' });
    expect(g1.map((x) => x.status)).toEqual(['pass', 'pass']);
    const g2 = await s.run('g2', { taskId: 't1', iteration: 1, workspace: r.handle });
    expect(g2.map((x) => x.status)).toEqual(['pass']);
    expect(locks.waiting(gateLockKey('p1'))).toBe(0);
    release();
    await s.dispose?.();
  });

  it('aborting while queued returns aborted at once and leaves the queue; dispose aborts too', async () => {
    const log = join(tempDir(), 'log.txt');
    const locks = new KeyedMutex();
    const r = slowRepo(log, 'a', 10);
    const s = await init(r, locks);
    const key = gateLockKey('p1');
    const release = await locks.acquire(key);
    const stop = new AbortController();
    const pending = s.run('g2', { taskId: 't1', iteration: 1, workspace: r.handle, projectId: 'p1', signal: stop.signal });
    await new Promise((res) => setTimeout(res, 50));
    expect(locks.waiting(key)).toBe(1);
    stop.abort();
    const results = await pending;
    expect(results.map((x) => [x.gate, x.status, x.summary])).toEqual([['slow', 'env_error', 'aborted']]);
    expect(locks.waiting(key)).toBe(0);
    expect(existsSync(log)).toBe(false); // the gate never ran

    const s2 = await init(r, locks);
    const pending2 = s2.run('g2', { taskId: 't1', iteration: 1, workspace: r.handle, projectId: 'p1' });
    await new Promise((res) => setTimeout(res, 20));
    await s2.dispose?.(); // shutdown while queued
    expect((await pending2).map((x) => x.summary)).toEqual(['aborted']);
    release();
    expect(locks.isHeld(key)).toBe(false);
    await s.dispose?.();
  });

  it('the orchestrator records waitedMs on gate_results only when the stage queued', async () => {
    let projectSeen: string | undefined;
    const h = createHarness({
      provider: fakeScenario('pass'),
      gates: {
        stages: {
          g2: (input) => {
            projectSeen = input.projectId;
            input.onLockWait?.({ lock: 'project', waitedMs: 42 });
            return [gatePass('full')];
          },
        },
      },
    });
    try {
      const task = await h.run();
      expect(task.state).toBe('PR_CREATED');
      expect(projectSeen).toBe(h.project.id);
      const gr = h.events.filter((e) => e.type === 'gate_results') as Extract<OrchestratorEvent, { type: 'gate_results' }>[];
      expect(gr.find((e) => e.stage === 'g2')!.waitedMs).toBe(42);
      for (const e of gr.filter((x) => x.stage !== 'g2')) expect('waitedMs' in e).toBe(false);
    } finally {
      h.close();
    }
  });
});

describe('KeyedMutex (B-027)', () => {
  it('serves waiters in FIFO order and always releases, also when the holder throws', async () => {
    const m = new KeyedMutex();
    const order: number[] = [];
    const runs = [1, 2, 3, 4].map((n) =>
      withLock(m, 'k', undefined, async () => {
        order.push(n);
        await new Promise((res) => setTimeout(res, 5));
        if (n === 2) throw new Error('boom');
        return n;
      }),
    );
    const settled = await Promise.allSettled(runs);
    expect(order).toEqual([1, 2, 3, 4]);
    expect(settled.map((s) => s.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
    expect((settled[0] as PromiseFulfilledResult<LockedResult<number>>).value).toMatchObject({ value: 1, waitedMs: 0, queued: false });
    expect((settled[3] as PromiseFulfilledResult<LockedResult<number>>).value.queued).toBe(true);
    expect(m.isHeld('k')).toBe(false);
  });

  it('an aborted waiter leaves the queue without blocking the next one; release is idempotent', async () => {
    const m = new KeyedMutex();
    const r1 = await m.acquire('k');
    const ac = new AbortController();
    const aborted = m.acquire('k', ac.signal);
    const next = m.acquire('k');
    ac.abort();
    await expect(aborted).rejects.toBeInstanceOf(LockAbortedError);
    r1();
    r1(); // no-op: must not release the next holder
    const r3 = await next;
    expect(m.isHeld('k')).toBe(true);
    r3();
    expect(m.isHeld('k')).toBe(false);
    await expect(m.acquire('k', AbortSignal.abort())).rejects.toBeInstanceOf(LockAbortedError);
    expect(gateLockKey('a')).not.toBe(gateLockKey('b'));
    expect(gateLockKey('a', 'db')).not.toBe(gateLockKey('a'));
  });
});

describe('named gate locks, parallel gates and the gate cache (B-044)', () => {
  /** Gate that logs `start|end <label> <ms>` to argv[0], sleeps argv[2] ms and exits with argv[3] (default 0). */
  const TIMED_GATE = `
import { appendFileSync } from 'node:fs';
const [log, label, ms, code] = process.argv.slice(2);
appendFileSync(log, 'start ' + label + ' ' + Date.now() + '\\n');
await new Promise((r) => setTimeout(r, Number(ms)));
appendFileSync(log, 'end ' + label + ' ' + Date.now() + '\\n');
process.exit(Number(code ?? 0));
`;
  type Span = { start: number; end: number };
  const spans = (log: string): Map<string, Span[]> => {
    const out = new Map<string, Span[]>();
    if (!existsSync(log)) return out;
    for (const line of readFileSync(log, 'utf8').trim().split('\n')) {
      const [kind, label, t] = line.split(' ');
      const list = out.get(label!) ?? [];
      if (kind === 'start') list.push({ start: Number(t), end: Infinity });
      else list.at(-1)!.end = Number(t);
      out.set(label!, list);
    }
    return out;
  };
  const one = (log: string, label: string): Span => spans(log).get(label)![0]!;
  const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;
  /** A YAML gate entry running TIMED_GATE. */
  const gate = (log: string, label: string, ms: number, extra = '', code = 0) =>
    `{ name: ${label}, run: .aidev/gates/timed.mjs, runtime: node, args: [${JSON.stringify(log)}, ${label}, "${ms}", "${code}"]${extra ? `, ${extra}` : ''} }`;
  const list = (gates: string[]) => (gates.length === 0 ? ' []\n' : `\n${gates.map((g) => `    - ${g}\n`).join('')}`);
  const yaml = (quick: string[], full: string[] = []) => `gates:\n  quick:${list(quick)}  full:${list(full)}`;
  const timedRepo = (gatesYaml: string, files: Record<string, string> = {}) =>
    repo({ '.aidev/gates/timed.mjs': TIMED_GATE, '.aidev/gates.yaml': gatesYaml, ...files });
  const init = (r: FixtureRepo, opts: ConstructorParameters<typeof ScriptGateRunner>[0] = {}) =>
    new ScriptGateRunner(opts).init({ taskId: 't1', workspace: r.handle, extraGates: [] });
  const input = (r: FixtureRepo, projectId: string | undefined, extra: Record<string, unknown> = {}) => ({
    taskId: 't1',
    iteration: 1,
    workspace: r.handle,
    ...(projectId !== undefined ? { projectId } : {}),
    ...extra,
  });

  it('config: lock, parallel and cache_inputs are validated', () => {
    const c = parseGatesConfig(`gates:\n  quick: [{ name: a, run: x, lock: db, parallel: true, cache_inputs: ["src/**"] }]\n`);
    expect(c.quick[0]).toMatchObject({ lock: 'db', parallel: true, cache_inputs: ['src/**'] });
    expect(() => parseGatesConfig(`gates:\n  quick: [{ name: a, run: x, lock: "a b" }]\n`)).toThrow(GatesConfigError);
    expect(() => parseGatesConfig(`gates:\n  quick: [{ name: a, run: x, cache_inputs: [] }]\n`)).toThrow(GatesConfigError);
    expect(() => parseGatesConfig(`gates:\n  quick: [{ name: a, run: x, parallel: "yes" }]\n`)).toThrow(GatesConfigError);
  });

  it('gateBatches: adjacent parallel gates form one batch; others run alone, in order', () => {
    const d = (name: string, parallel?: boolean): GateDefinition => ({ name, run: 'x', ...(parallel ? { parallel } : {}) });
    expect(gateBatches([d('a'), d('b', true), d('c', true), d('s'), d('e', true), d('f', true), d('g', true), d('h', true)])).toEqual([
      [0],
      [1, 2],
      [3],
      [4, 5, 6, 7],
    ]);
    expect(gateBatches([d('a', true), d('b')])).toEqual([[0], [1]]);
  });

  it('a named lock queues two sessions of the same project; different lock names overlap', async () => {
    const log = join(tempDir(), 'log.txt');
    const locks = new KeyedMutex();
    const ra = timedRepo(yaml([gate(log, 'a', 400, 'lock: db')]));
    const rb = timedRepo(yaml([gate(log, 'b', 400, 'lock: db')]));
    const rc = timedRepo(yaml([gate(log, 'c', 400, 'lock: cache')]));
    const [a, b, c] = await Promise.all([init(ra, { locks }), init(rb, { locks }), init(rc, { locks })]);
    const waits: Record<string, { lock: string; waitedMs: number }[]> = { a: [], b: [], c: [] };
    const run = (s: GateSession, r: FixtureRepo, k: string) =>
      s.run('g1', input(r, 'p1', { onLockWait: (w: { lock: string; waitedMs: number }) => waits[k]!.push(w) }));
    const res = await Promise.all([run(a, ra, 'a'), run(b, rb, 'b'), run(c, rc, 'c')]);
    expect(res.map((rs) => rs.map((x) => x.status))).toEqual([
      ['pass', 'pass'],
      ['pass', 'pass'],
      ['pass', 'pass'],
    ]);
    expect(overlaps(one(log, 'a'), one(log, 'b'))).toBe(false);
    expect(overlaps(one(log, 'a'), one(log, 'c')) || overlaps(one(log, 'b'), one(log, 'c'))).toBe(true);
    // Whichever of a/b reached the lock second (the integrity gate runs first, so the order varies) queued once.
    expect(waits.c).toEqual([]);
    const queued = [...waits.a!, ...waits.b!];
    expect(queued).toEqual([{ lock: 'db', waitedMs: expect.any(Number) }]);
    expect(queued[0]!.waitedMs).toBeGreaterThanOrEqual(300);
    expect(locks.isHeld(gateLockKey('p1', 'db'))).toBe(false);
    for (const s of [a, b, c]) await s.dispose?.();
  });

  it('a quick gate takes no lock unless it declares one; a full gate with `lock` replaces the project lock', async () => {
    const log = join(tempDir(), 'log.txt');
    const locks = new KeyedMutex();
    const r = timedRepo(yaml([gate(log, 'q', 10)], [gate(log, 'f', 10, 'lock: db')]));
    const s = await init(r, { locks });
    const release = await locks.acquire(gateLockKey('p1')); // the `project` lock is busy
    expect((await s.run('g1', input(r, 'p1'))).map((x) => x.status)).toEqual(['pass', 'pass']);
    expect((await s.run('g2', input(r, 'p1'))).map((x) => x.status)).toEqual(['pass']);
    release();
    await s.dispose?.();
  });

  it('parallel gates overlap, keep declaration order and share their stage lock without deadlock; a plain gate runs after the batch', async () => {
    const log = join(tempDir(), 'log.txt');
    const locks = new KeyedMutex();
    // Full gates default to the `project` lock, which the stage takes once.
    const r = timedRepo(
      yaml([], [gate(log, 'p1', 500, 'parallel: true'), gate(log, 'p2', 150, 'parallel: true'), gate(log, 'p3', 300, 'parallel: true, lock: project'), gate(log, 's', 10)]),
    );
    const s = await init(r, { locks, maxParallel: 4 });
    const waits: unknown[] = [];
    const res = await s.run('g2', input(r, 'p1', { onLockWait: (w: unknown) => waits.push(w) }));
    expect(res.map((x) => [x.gate, x.status])).toEqual([
      ['p1', 'pass'],
      ['p2', 'pass'],
      ['p3', 'pass'],
      ['s', 'pass'],
    ]);
    expect(overlaps(one(log, 'p1'), one(log, 'p2'))).toBe(true);
    expect(overlaps(one(log, 'p1'), one(log, 'p3'))).toBe(true);
    const batchEnd = Math.max(one(log, 'p1').end, one(log, 'p2').end, one(log, 'p3').end);
    expect(one(log, 's').start).toBeGreaterThanOrEqual(batchEnd);
    expect(waits).toEqual([]);
    expect(locks.isHeld(gateLockKey('p1'))).toBe(false);
    await s.dispose?.();
  });

  it('maxParallel bounds a batch', async () => {
    const log = join(tempDir(), 'log.txt');
    const r = timedRepo(yaml([gate(log, 'a', 300, 'parallel: true'), gate(log, 'b', 300, 'parallel: true'), gate(log, 'c', 300, 'parallel: true')]));
    const s = await init(r, { maxParallel: 2 });
    await s.run('g1', input(r, undefined));
    const [a, b, c] = ['a', 'b', 'c'].map((l) => one(log, l));
    expect(overlaps(a!, b!)).toBe(true);
    expect(c!.start).toBeGreaterThanOrEqual(Math.min(a!.end, b!.end));
    await s.dispose?.();
  });

  it('abort stops every gate of a running parallel batch and the gates after it', async () => {
    const log = join(tempDir(), 'log.txt');
    const r = timedRepo(yaml([], [gate(log, 'a', 5000, 'parallel: true'), gate(log, 'b', 5000, 'parallel: true'), gate(log, 'c', 10)]));
    const s = await init(r, { locks: new KeyedMutex() });
    const stop = new AbortController();
    const started = Date.now();
    const pending = s.run('g2', input(r, 'p1', { signal: stop.signal }));
    setTimeout(() => stop.abort(), 300);
    const res = await pending;
    expect(Date.now() - started).toBeLessThan(4000);
    expect(res.map((x) => [x.gate, x.status, x.summary])).toEqual([
      ['a', 'env_error', 'aborted'],
      ['b', 'env_error', 'aborted'],
      ['c', 'env_error', 'aborted'],
    ]);
    expect(spans(log).has('c')).toBe(false);
    await s.dispose?.();
  });

  describe('cache (D-121f)', () => {
    const runs = (log: string, label: string) => spans(log).get(label)?.length ?? 0;
    const cachedRepo = (log: string, extra = 'cache_inputs: ["src/**"]', code = 0) =>
      timedRepo(yaml([], [gate(log, 'g', 0, extra, code)]), { 'src/a.txt': 'a\n', 'docs/x.md': 'x\n' });

    it('hit when inputs are unchanged; miss when a matching file changes; other files do not matter', async () => {
      const log = join(tempDir(), 'log.txt');
      const cache = new GateResultCache();
      const r = cachedRepo(log);
      const s = await init(r, { cache });
      const first = (await s.run('g2', input(r, 'p1')))[0]!;
      expect(first).toMatchObject({ gate: 'g', status: 'pass', cacheInputsKey: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect('cached' in first).toBe(false);
      const second = (await s.run('g2', input(r, 'p1')))[0]!;
      expect(second).toMatchObject({ status: 'pass', cached: true, cacheInputsKey: first.cacheInputsKey, scriptHash: first.scriptHash });
      expect(runs(log, 'g')).toBe(1);

      r.write('docs/x.md', 'changed\n');
      expect((await s.run('g2', input(r, 'p1')))[0]!.cached).toBe(true);
      expect(runs(log, 'g')).toBe(1);

      r.write('src/a.txt', 'changed\n');
      const third = (await s.run('g2', input(r, 'p1')))[0]!;
      expect('cached' in third).toBe(false);
      expect(third.cacheInputsKey).not.toBe(first.cacheInputsKey);
      expect(runs(log, 'g')).toBe(2);
      r.write('src/new.txt', 'n\n'); // a new matching file is an input change too
      expect((await s.run('g2', input(r, 'p1')))[0]!.cached).toBeUndefined();
      expect(runs(log, 'g')).toBe(3);

      // Another session of the same project hits; another project or no project id does not.
      const s2 = await init(r, { cache });
      expect((await s2.run('g2', input(r, 'p1')))[0]!.cached).toBe(true);
      expect((await s2.run('g2', input(r, 'p2')))[0]!.cached).toBeUndefined();
      const noProject = (await s2.run('g2', input(r, undefined)))[0]!;
      expect(noProject.cached).toBeUndefined();
      expect(noProject.cacheInputsKey).toBeUndefined();
      expect(runs(log, 'g')).toBe(5);
      for (const x of [s, s2]) await x.dispose?.();
    });

    it('miss when the script or the args change', async () => {
      const log = join(tempDir(), 'log.txt');
      const cache = new GateResultCache();
      const r = cachedRepo(log);
      const s = await init(r, { cache });
      await s.run('g2', input(r, 'p1'));
      r.write('.aidev/gates/timed.mjs', `${TIMED_GATE}\n// edited\n`);
      const s2 = await init(r, { cache });
      expect((await s2.run('g2', input(r, 'p1')))[0]!.cached).toBeUndefined();
      expect(runs(log, 'g')).toBe(2);
      expect((await s2.run('g2', input(r, 'p1')))[0]!.cached).toBe(true);
      r.write('.aidev/gates.yaml', yaml([], [gate(log, 'g', 1, 'cache_inputs: ["src/**"]')])); // args changed ("1" ms)
      const s3 = await init(r, { cache });
      expect((await s3.run('g2', input(r, 'p1')))[0]!.cached).toBeUndefined();
      expect(runs(log, 'g')).toBe(3);
      for (const x of [s, s2, s3]) await x.dispose?.();
    });

    it('a built-in gate caches when it declares cache_inputs; changing `with` is a miss', async () => {
      const cache = new GateResultCache();
      const builtinYaml = (allow: string) =>
        `gates:\n  full:\n    - { name: scope, use: builtin/scope, with: { allow_write: ["${allow}"] }, cache_inputs: ["src/**"] }\n`;
      const r = repo({ '.aidev/gates.yaml': builtinYaml('**'), 'src/a.txt': 'a\n' });
      const s = await init(r, { cache });
      expect((await s.run('g2', input(r, 'p1')))[0]).toMatchObject({ status: 'pass' });
      expect((await s.run('g2', input(r, 'p1')))[0]!.cached).toBe(true);
      r.write('.aidev/gates.yaml', builtinYaml('src/**'));
      const s2 = await init(r, { cache });
      const changed = (await s2.run('g2', input(r, 'p1')))[0]!;
      expect(changed.status).toBe('pass');
      expect(changed.cached).toBeUndefined();
      for (const x of [s, s2]) await x.dispose?.();
    });

    it('fail and env_error are never cached; gates without cache_inputs never are', async () => {
      const log = join(tempDir(), 'log.txt');
      const cache = new GateResultCache();
      for (const [code, status] of [
        [1, 'fail'],
        [2, 'env_error'],
      ] as const) {
        const r = cachedRepo(log, 'cache_inputs: ["src/**"]', code);
        const s = await init(r, { cache });
        const a = (await s.run('g2', input(r, 'p1')))[0]!;
        const b = (await s.run('g2', input(r, 'p1')))[0]!;
        expect([a.status, b.status]).toEqual([status, status]);
        expect(b.cached).toBeUndefined();
        await s.dispose?.();
      }
      expect(runs(log, 'g')).toBe(4);
      expect(cache.size).toBe(0);
      const plain = cachedRepo(log, '');
      const s = await init(plain, { cache });
      await s.run('g2', input(plain, 'p1'));
      const again = (await s.run('g2', input(plain, 'p1')))[0]!;
      expect(again.cached).toBeUndefined();
      expect('cacheInputsKey' in again).toBe(false);
      expect(runs(log, 'g')).toBe(6);
      await s.dispose?.();
    });

    it('the cache is bounded (LRU)', () => {
      const cache = new GateResultCache(2);
      const pass = { gate: 'g', status: 'pass' as const, summary: '', findings: [] };
      cache.set('p', 'k1', pass);
      cache.set('p', 'k2', pass);
      cache.get('p', 'k1');
      cache.set('p', 'k3', pass);
      expect(cache.size).toBe(2);
      expect(cache.get('p', 'k2')).toBeUndefined();
      expect(cache.get('p', 'k1')).toBeDefined();
    });

    const diffOf = (...stats: [string, number, number][]) => ({
      diff: { patch: '', files: stats.map(([p]) => p), linesChanged: 0, fileStats: stats.map(([path, added, removed]) => ({ path, added, removed })) },
    });

    it('the key covers the context: same input files but another base_ref or changed_files → miss', async () => {
      const log = join(tempDir(), 'log.txt');
      const cache = new GateResultCache();
      const r = cachedRepo(log);
      const s = await init(r, { cache });
      const ctxA = diffOf(['src/a.txt', 1, 0]);
      const a = (await s.run('g2', input(r, 'p1', ctxA)))[0]!;
      expect((await s.run('g2', input(r, 'p1', ctxA)))[0]!.cached).toBe(true);
      // Same files, changed_files in another order: still a hit (sorted by path).
      const reordered = diffOf(['src/z.txt', 2, 0], ['src/a.txt', 1, 0]);
      await s.run('g2', input(r, 'p1', reordered));
      expect((await s.run('g2', input(r, 'p1', diffOf(['src/a.txt', 1, 0], ['src/z.txt', 2, 0]))))[0]!.cached).toBe(true);
      expect(runs(log, 'g')).toBe(2);
      // Other changed_files (count or line numbers) → miss.
      expect((await s.run('g2', input(r, 'p1', diffOf(['src/a.txt', 2, 0]))))[0]!.cached).toBeUndefined();
      // Another base_ref with the same changed_files → miss.
      const other = { ...input(r, 'p1', ctxA), workspace: { ...r.handle, baseRef: 'other-base' } };
      const b = (await s.run('g2', other))[0]!;
      expect(b.cached).toBeUndefined();
      expect(b.cacheInputsKey).not.toBe(a.cacheInputsKey);
      expect(runs(log, 'g')).toBe(4);
      await s.dispose?.();
    });

    it('builtin scope never hits across tasks whose changed_files differ', async () => {
      const cache = new GateResultCache();
      const yamlText = `gates:\n  full:\n    - { name: scope, use: builtin/scope, with: { allow_write: ["src/**"] }, cache_inputs: ["src/**"] }\n`;
      const r = repo({ '.aidev/gates.yaml': yamlText, 'src/a.txt': 'a\n', 'docs/x.md': 'x\n' });
      const taskA = await init(r, { cache });
      expect((await taskA.run('g2', input(r, 'p1', diffOf(['src/a.txt', 1, 0]))))[0]).toMatchObject({ status: 'pass' });
      // Task B: identical src/** content, but it also touched docs/ → scope must run and fail.
      const taskB = await new ScriptGateRunner({ cache }).init({ taskId: 't2', workspace: { ...r.handle, taskId: 't2' }, extraGates: [] });
      const res = (await taskB.run('g2', { ...input(r, 'p1', diffOf(['src/a.txt', 1, 0], ['docs/x.md', 1, 0])), taskId: 't2' }))[0]!;
      expect(res.cached).toBeUndefined();
      expect(res.status).toBe('fail');
      expect(res.findings.map((f) => f.file)).toEqual(['docs/x.md']);
      for (const x of [taskA, taskB]) await x.dispose?.();
    });
  });
});

describe('on: edit fast-feedback gates (B-048)', () => {
  /** Fails with one finding per file of `changed_files`; the summary shows the stage it saw. */
  const EDIT_GATE = `const fs = require('fs');
const ctx = JSON.parse(fs.readFileSync(process.env.AIDEV_CONTEXT, 'utf8'));
const files = ctx.changed_files.map((c) => c.path);
console.log(JSON.stringify({ gate: 'lint', status: 'fail', summary: ctx.stage + '/' + process.env.AIDEV_STAGE + ':' + files.join(','),
  findings: files.map((p) => ({ file: p, line: 1, severity: 'minor', message: 'bad ' + p })) }));
process.exit(1);`;
  const files = (yaml: string) => ({ ...BASE_FILES, '.aidev/gates/edit.cjs': EDIT_GATE, '.aidev/gates.yaml': yaml });
  const signal = () => new AbortController().signal;

  it('config: on/match/timeout parse; timeout > 5, match without on: edit, internal names are rejected', () => {
    const c = parseGatesConfig('gates:\n  quick: [{ name: lint, run: "x", on: edit, match: ["**/*.ts"], timeout: 5 }]\n');
    expect(c.quick[0]).toMatchObject({ name: 'lint', on: 'edit', match: ['**/*.ts'], timeout: 5 });
    expect(() => parseGatesConfig('gates:\n  quick: [{ name: lint, run: "x", on: edit, timeout: 6 }]\n')).toThrow(/timeout/);
    expect(() => parseGatesConfig('gates:\n  quick: [{ name: lint, run: "x", match: ["*.ts"] }]\n')).toThrow(/match/);
    expect(() => parseGatesConfig('gates:\n  quick: [{ name: integrity, run: "x", on: edit }]\n')).toThrow(GatesConfigError);
    expect(() => parseGatesConfig('gates:\n  quick: [{ name: lint, run: "x", on: save }]\n')).toThrow(GatesConfigError);
    // A long timeout stays fine for ordinary gates.
    expect(parseGatesConfig('gates:\n  quick: [{ name: lint, run: "x", timeout: 600 }]\n').quick[0]!.timeout).toBe(600);
  });

  it('runs only the gates whose match covers the edited file, with changed_files = [file] and stage edit', async () => {
    const r = repo(
      files(`gates:
  quick:
    - { name: ts-lint, run: .aidev/gates/edit.cjs, runtime: node, on: edit, match: ["src/**/*.ts"] }
    - { name: any-lint, run: .aidev/gates/edit.cjs, runtime: node, on: edit }
    - { name: q, run: "node .aidev/gates/exit.mjs 0" }
  full:
    - { name: md-lint, run: .aidev/gates/edit.cjs, runtime: node, on: edit, match: ["**/*.md"] }
`),
    );
    const s = await session(r);
    expect(s.hasEditGates?.()).toBe(true);
    const ts = await s.runOnEdit!('src/a/b.ts', signal(), { iteration: 2 });
    expect(ts.map((x) => [x.gate, x.status])).toEqual([
      ['ts-lint', 'fail'],
      ['any-lint', 'fail'],
    ]);
    expect(ts[0]!.summary).toBe('edit/edit:src/a/b.ts');
    expect(ts[0]!.findings).toEqual([{ file: 'src/a/b.ts', line: 1, severity: 'minor', message: 'bad src/a/b.ts' }]);
    expect(ts[0]!.durationMs).toBeGreaterThanOrEqual(0);
    expect((await s.runOnEdit!('docs/x.md', signal())).map((x) => x.gate)).toEqual(['any-lint', 'md-lint']);
    expect((await s.runOnEdit!('./src/c.ts', signal())).map((x) => x.gate)).toEqual(['ts-lint', 'any-lint']);
    // Outside the worktree / aborted: nothing runs.
    expect(await s.runOnEdit!(join(r.dir, 'src/a.ts'), signal())).toEqual([]);
    expect(await s.runOnEdit!('../x.ts', signal())).toEqual([]);
    const ac = new AbortController();
    ac.abort();
    expect(await s.runOnEdit!('src/a.ts', ac.signal)).toEqual([]);
    await s.dispose?.();
  });

  it('an on: edit gate does not run in its stage (nor via the quick/full groups) unless a flow step names it', async () => {
    const r = repo(
      files(`gates:
  quick:
    - { name: fast, run: .aidev/gates/edit.cjs, runtime: node, on: edit }
    - { name: q, run: "node .aidev/gates/exit.mjs 0" }
  full:
    - { name: fast-full, run: .aidev/gates/edit.cjs, runtime: node, on: edit }
    - { name: t, run: "node .aidev/gates/exit.mjs 0" }
`),
    );
    const s = await session(r);
    expect((await s.run('g1', stageInput(r))).map((x) => x.gate)).toEqual(['integrity', 'q']);
    expect((await s.run('g2', stageInput(r))).map((x) => x.gate)).toEqual(['t']);
    expect((await s.run('g1', { ...stageInput(r), step: 's1', gates: ['quick', 'full'] })).map((x) => x.gate)).toEqual(['q', 't']);
    const named = await s.run('g1', { ...stageInput(r), step: 's2', gates: ['fast'] });
    expect(named.map((x) => [x.gate, x.status])).toEqual([['fast', 'fail']]);
    await s.dispose?.();
  });

  it('a gate over its timeout is skipped as `timeout` (not a failure) and its process tree is killed', async () => {
    const pidFile = join(tempDir(), 'pid');
    const r = repo(
      files(`gates:
  quick:
    - { name: hang, run: "node .aidev/gates/hang.mjs ${pidFile}", on: edit, timeout: 0.5 }
    - { name: ok, run: "node .aidev/gates/exit.mjs 0", on: edit }
`),
    );
    const s = await session(r);
    const started = Date.now();
    const res = await s.runOnEdit!('src/a.ts', signal());
    expect(Date.now() - started).toBeLessThan(4000);
    expect(res.map((x) => [x.gate, x.status])).toEqual([
      ['hang', 'timeout'],
      ['ok', 'pass'],
    ]);
    expect(res[0]!.findings).toEqual([]);
    expect(res[0]!.summary).toContain('skipped');
    const deadline = Date.now() + 3000;
    const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : undefined;
    while (pid !== undefined && isAlive(pid) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 50));
    if (pid !== undefined) expect(isAlive(pid)).toBe(false);
    await s.dispose?.();
  });

  it('without its own timeout a gate is cut off at the 5 s cap', { timeout: 20_000 }, async () => {
    const pidFile = join(tempDir(), 'pid');
    const r = repo(files(`gates:\n  quick: [{ name: hang, run: "node .aidev/gates/hang.mjs ${pidFile}", on: edit }]\n`));
    const s = await session(r);
    const started = Date.now();
    const res = await s.runOnEdit!('a.ts', signal());
    const took = Date.now() - started;
    expect(res.map((x) => [x.gate, x.status])).toEqual([['hang', 'timeout']]);
    expect(took).toBeGreaterThanOrEqual(4900);
    expect(took).toBeLessThan(9000);
    await s.dispose?.();
  });

  it('no on: edit gate → hasEditGates false and runOnEdit runs nothing', async () => {
    const r = repo(files('gates:\n  quick: [{ name: q, run: "node .aidev/gates/exit.mjs 0" }]\n'));
    const s = await session(r);
    expect(s.hasEditGates?.()).toBe(false);
    expect(await s.runOnEdit!('src/a.ts', signal())).toEqual([]);
    await s.dispose?.();
  });
});
