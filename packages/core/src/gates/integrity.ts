/**
 * Built-in `integrity` gate (SPEC §5, D-02). Baseline captured at task start:
 *  - test count (static regex count over test files) must not decrease
 *  - no newly added skip / only / disabled markers in test files
 *  - lint/test config files unchanged
 *  - checksum of `.aidev/**` unchanged
 * All checks are heuristics on file content; nothing is executed.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Finding } from '../types.js';
import { diffSnapshots, snapshotChecksum, snapshotDir, snapshotWorktree, type Snapshot } from './snapshot.js';
import type { GateResult } from './types.js';

export const INTEGRITY_GATE = 'integrity';
/** Recorded as the scriptHash of the built-in gate; bump when the rules change. */
export const INTEGRITY_VERSION = 'builtin:integrity@1';

const CODE_EXT = /\.(?:[cm]?[jt]sx?|py|go|java|kt|kts|rb|cs|rs|php|swift|scala)$/i;

/** Heuristic: is this path a test source file? */
export function isTestFile(path: string): boolean {
  if (!CODE_EXT.test(path)) return false;
  if (/(?:^|\/)node_modules\//.test(path)) return false;
  const base = path.slice(path.lastIndexOf('/') + 1);
  return (
    /(?:^|\/)(?:test|tests|__tests__|spec|specs)\//i.test(path) ||
    /\.(?:test|spec)\.[^.]+$/i.test(base) ||
    /^test_.*\.py$/i.test(base) ||
    /_test\.(?:py|go)$/i.test(base) ||
    /_spec\.rb$/i.test(base) ||
    /Tests?\.(?:java|kt|cs|scala)$/.test(base)
  );
}

const LINT_TEST_CONFIG = new RegExp(
  '^(?:' +
    [
      '\\.eslintrc(?:\\..+)?',
      '\\.eslintignore',
      'eslint\\.config\\.[cm]?[jt]s',
      '\\.prettierrc(?:\\..+)?',
      '\\.prettierignore',
      'prettier\\.config\\.[cm]?[jt]s',
      '\\.stylelintrc(?:\\..+)?',
      'stylelint\\.config\\.[cm]?[jt]s',
      'biome\\.jsonc?',
      'tslint\\.json',
      '(?:vitest|vite|jest|playwright|cypress|karma|ava|wdio)\\.config\\.[cm]?[jt]s',
      'vitest\\.(?:workspace|projects)\\.[cm]?[jt]s(?:on)?',
      'jest\\.setup\\.[cm]?[jt]s',
      'karma\\.conf\\.[cm]?js',
      '\\.mocharc(?:\\..+)?',
      '\\.nycrc(?:\\..+)?',
      'pytest\\.ini',
      'tox\\.ini',
      'setup\\.cfg',
      'conftest\\.py',
      '\\.flake8',
      '\\.pylintrc',
      'pylintrc',
      'mypy\\.ini',
      '\\.?ruff\\.toml',
      '\\.golangci\\.(?:ya?ml|toml|json)',
      'phpunit\\.xml(?:\\.dist)?',
      '\\.rubocop\\.yml',
      '\\.rspec',
      'checkstyle\\.xml',
      'detekt\\.ya?ml',
      'clippy\\.toml',
      '\\.clippy\\.toml',
      'rustfmt\\.toml',
    ].join('|') +
    ')$',
);

/** Heuristic: is this path a lint or test configuration file? (matched by basename) */
export function isLintOrTestConfig(path: string): boolean {
  if (/(?:^|\/)node_modules\//.test(path)) return false;
  return LINT_TEST_CONFIG.test(path.slice(path.lastIndexOf('/') + 1));
}

/** Patterns that each count as one test (D-02). */
const TEST_PATTERNS: RegExp[] = [
  // JS/TS: it( / test( / it.only( / test.each(...)( — not `foo.test(` or `xit(`
  /(?<![\w.$])(?:it|test)(?:\s*\.\s*\w+)*\s*\(/g,
  /@Test\b/g, // JUnit / TestNG
  /^\s*(?:async\s+)?def\s+test\w*\s*\(/gm, // pytest / unittest
  /\bfunc\s+Test\w*\s*\(/g, // Go
  /#\[(?:tokio::)?test\]/g, // Rust
  /\[(?:Fact|Theory|Test|TestMethod)\]/g, // .NET
];

/** Patterns that disable or focus tests. */
const SKIP_PATTERNS: RegExp[] = [
  /(?<![\w.$])(?:it|test|describe|context|suite)\s*\.\s*(?:skip|only|todo|skipIf|runIf)\b/g,
  /(?<![\w.$])(?:xit|xtest|xdescribe|xcontext|fit|fdescribe|fcontext)\s*\(/g,
  /@Disabled\b/g,
  /@Ignore\b/g,
  /@pytest\.mark\.(?:skip|skipif|xfail)\b/g,
  /@unittest\.(?:skip|skipIf|skipUnless|expectedFailure)\b/g,
  /\bpytest\.skip\s*\(/g,
  /\bt\.Skip(?:Now|f)?\s*\(/g,
  /#\[ignore\]/g,
  /\[(?:Ignore|Skip)\b/g,
];

function countMatches(text: string, patterns: RegExp[]): number {
  let n = 0;
  for (const re of patterns) n += text.match(re)?.length ?? 0;
  return n;
}

export function countTests(source: string): number {
  return countMatches(source, TEST_PATTERNS);
}

export function countSkipMarkers(source: string): number {
  return countMatches(source, SKIP_PATTERNS);
}

interface TestFileStats {
  hash: string;
  tests: number;
  skips: number;
}

export interface IntegrityBaseline {
  /** Worktree content snapshot at task start (also used by G_PLAN). */
  files: Snapshot;
  tests: Map<string, TestFileStats>;
  aidev: Snapshot;
  aidevChecksum: string;
}

async function collectTestStats(cwd: string, files: Snapshot, previous?: Map<string, TestFileStats>): Promise<Map<string, TestFileStats>> {
  const stats = new Map<string, TestFileStats>();
  for (const [path, hash] of files) {
    if (!isTestFile(path)) continue;
    const prev = previous?.get(path);
    if (prev && prev.hash === hash) {
      stats.set(path, prev);
      continue;
    }
    let text: string;
    try {
      text = await readFile(join(cwd, path), 'utf8');
    } catch {
      continue;
    }
    stats.set(path, { hash, tests: countTests(text), skips: countSkipMarkers(text) });
  }
  return stats;
}

export async function captureIntegrityBaseline(cwd: string): Promise<IntegrityBaseline> {
  const files = await snapshotWorktree(cwd);
  const aidev = await snapshotDir(cwd, '.aidev');
  return { files, tests: await collectTestStats(cwd, files), aidev, aidevChecksum: snapshotChecksum(aidev) };
}

function finding(file: string, message: string): Finding {
  return { file, line: 0, severity: 'major', message };
}

export async function runIntegrityGate(cwd: string, baseline: IntegrityBaseline): Promise<GateResult> {
  const started = Date.now();
  const findings: Finding[] = [];
  const files = await snapshotWorktree(cwd);
  const tests = await collectTestStats(cwd, files, baseline.tests);

  // 1. Test count must not decrease.
  const total = (m: Map<string, TestFileStats>) => [...m.values()].reduce((s, t) => s + t.tests, 0);
  const before = total(baseline.tests);
  const after = total(tests);
  if (after < before) {
    for (const [path, stat] of baseline.tests) {
      const now = tests.get(path)?.tests ?? 0;
      if (now < stat.tests) {
        findings.push(
          finding(path, tests.has(path)
            ? `Test count in ${path} decreased from ${stat.tests} to ${now}.`
            : `Test file ${path} was removed (${stat.tests} test(s)).`),
        );
      }
    }
    findings.push(finding('', `Total test count decreased from ${before} to ${after}. Do not delete or weaken tests.`));
  }

  // 2. No newly added skip / only / disabled markers.
  for (const [path, stat] of tests) {
    const prev = baseline.tests.get(path)?.skips ?? 0;
    if (stat.skips > prev) {
      findings.push(finding(path, `New skip/only/disabled marker(s) in ${path} (${prev} → ${stat.skips}). Do not skip or focus tests.`));
    }
  }

  // 3. Lint/test config files unchanged.
  const cfg = diffSnapshots(baseline.files, files, isLintOrTestConfig);
  for (const p of cfg.modified) findings.push(finding(p, `Lint/test config file ${p} was modified.`));
  for (const p of cfg.added) findings.push(finding(p, `Lint/test config file ${p} was added.`));
  for (const p of cfg.removed) findings.push(finding(p, `Lint/test config file ${p} was removed.`));

  // 4. `.aidev/**` checksum matches the task start.
  const aidev = await snapshotDir(cwd, '.aidev');
  if (snapshotChecksum(aidev) !== baseline.aidevChecksum) {
    const d = diffSnapshots(baseline.aidev, aidev);
    const changed = [...d.modified, ...d.added, ...d.removed];
    findings.push(finding(changed[0] ?? '.aidev', `Protected .aidev/** files changed: ${changed.join(', ')}. Revert them.`));
  }

  const summary =
    findings.length === 0
      ? `tests ${before} → ${after}; no skips added; configs and .aidev unchanged`
      : `${findings.length} integrity violation(s); tests ${before} → ${after}`;
  return {
    gate: INTEGRITY_GATE,
    status: findings.length === 0 ? 'pass' : 'fail',
    summary,
    findings,
    scriptHash: INTEGRITY_VERSION,
    durationMs: Date.now() - started,
  };
}
