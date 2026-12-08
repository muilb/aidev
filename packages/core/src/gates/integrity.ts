/**
 * Built-in `integrity` gate (SPEC §5, D-02). Baseline captured at task start:
 *  - test count (static regex count over test files, comments stripped) must not decrease,
 *    neither in total nor in any baseline test file (a removed/renamed file counts as removed)
 *  - no newly added skip / only / disabled markers in test files
 *  - lint/test config files unchanged; in manifests only the test/lint sections are protected
 *    (package.json `scripts`/`jest`/`vitest`/…, pyproject.toml `[tool.pytest…]`/`[tool.ruff…]`/…).
 *    package.json `scripts` (B-117): the scripts of the baseline must stay as they are; a new script may be added
 *    unless it is a hook npm runs with an existing script or on install (`scriptsViolations`)
 *  - script files referenced by gate commands unchanged
 *  - checksum of `.aidev/**` unchanged
 * All checks are heuristics on file content; nothing is executed.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Finding } from '../types.js';
import { diffSnapshots, hashFile, snapshotChecksum, snapshotDir, snapshotWorktree, type Snapshot } from './snapshot.js';
import type { GateResult } from './types.js';

export const INTEGRITY_GATE = 'integrity';
/** Recorded as the scriptHash of the built-in gate; bump when the rules change. */
export const INTEGRITY_VERSION = 'builtin:integrity@4';

// ------------------------------------------------------------------ languages

export type TestLanguage = 'js' | 'py' | 'go' | 'jvm' | 'cs' | 'rs' | 'rb' | 'php' | 'swift';

const EXT_LANG: [RegExp, TestLanguage][] = [
  [/\.[cm]?[jt]sx?$/i, 'js'],
  [/\.py$/i, 'py'],
  [/\.go$/i, 'go'],
  [/\.(?:java|kt|kts|scala)$/i, 'jvm'],
  [/\.cs$/i, 'cs'],
  [/\.rs$/i, 'rs'],
  [/\.rb$/i, 'rb'],
  [/\.php$/i, 'php'],
  [/\.swift$/i, 'swift'],
];

export function languageOf(path: string): TestLanguage | undefined {
  return EXT_LANG.find(([re]) => re.test(path))?.[1];
}

/** Heuristic: is this path a test source file? Every Rust file counts (inline `#[cfg(test)]` modules). */
export function isTestFile(path: string): boolean {
  const lang = languageOf(path);
  if (!lang) return false;
  if (/(?:^|\/)node_modules\//.test(path)) return false;
  if (lang === 'rs') return true;
  const base = path.slice(path.lastIndexOf('/') + 1);
  return (
    /(?:^|\/)(?:test|tests|__tests__|spec|specs)\//i.test(path) ||
    /\.(?:test|spec|cy)\.[^.]+$/i.test(base) ||
    /^test_.*\.(?:py|rb)$/i.test(base) ||
    /_test\.(?:py|go|rb)$/i.test(base) ||
    /_spec\.rb$/i.test(base) ||
    /Tests?\.(?:java|kt|cs|scala|swift|php)$/.test(base)
  );
}

// ------------------------------------------------------------------ comments

interface CommentStyle {
  line: string[];
  block?: [string, string];
  quotes: string[];
  /** Python-style triple-quoted strings. */
  triple?: boolean;
  /** PHP: `#[` starts an attribute, not a comment. */
  hashAttribute?: boolean;
}

const C_LIKE: CommentStyle = { line: ['//'], block: ['/*', '*/'], quotes: ['"', "'"] };
const COMMENT_STYLES: Record<TestLanguage, CommentStyle> = {
  js: { ...C_LIKE, quotes: ['"', "'", '`'] },
  go: { ...C_LIKE, quotes: ['"', "'", '`'] },
  jvm: C_LIKE,
  cs: C_LIKE,
  // `'` is a lifetime / char in Rust, too ambiguous to treat as a string delimiter.
  rs: { ...C_LIKE, quotes: ['"'] },
  swift: { ...C_LIKE, quotes: ['"'] },
  php: { line: ['//', '#'], block: ['/*', '*/'], quotes: ['"', "'"], hashAttribute: true },
  py: { line: ['#'], quotes: ['"', "'"], triple: true },
  rb: { line: ['#'], quotes: ['"', "'"] },
};

/**
 * Blank out comments (replaced by spaces, newlines kept), respecting string quotes.
 * A heuristic scanner: no regex literals, no nested interpolation.
 */
export function stripComments(source: string, lang: TestLanguage): string {
  const style = COMMENT_STYLES[lang];
  const out = source.split('');
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
  };
  const n = source.length;
  let i = 0;
  while (i < n) {
    const rest = (s: string) => source.startsWith(s, i);
    // Triple-quoted strings (Python): skip to the closing delimiter.
    if (style.triple && (rest('"""') || rest("'''"))) {
      const q = source.slice(i, i + 3);
      const end = source.indexOf(q, i + 3);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (style.block && rest(style.block[0])) {
      const end = source.indexOf(style.block[1], i + style.block[0].length);
      const stop = end < 0 ? n : end + style.block[1].length;
      blank(i, stop);
      i = stop;
      continue;
    }
    const lineMarker = style.line.find((m) => rest(m) && !(style.hashAttribute && m === '#' && source[i + 1] === '['));
    if (lineMarker) {
      let end = source.indexOf('\n', i);
      if (end < 0) end = n;
      blank(i, end);
      i = end;
      continue;
    }
    const ch = source[i]!;
    if (style.quotes.includes(ch)) {
      // Quoted string: skip; `'` / `"` strings end at a newline (limits damage of mis-detection).
      let j = i + 1;
      while (j < n && source[j] !== ch) {
        if (source[j] === '\\') j++;
        else if (source[j] === '\n' && ch !== '`') break;
        j++;
      }
      i = j + 1;
      continue;
    }
    i++;
  }
  return out.join('');
}

// ------------------------------------------------------------------ patterns

interface LanguagePatterns {
  /** Matched on comment-stripped source. */
  tests: RegExp[];
  skips: RegExp[];
  /** Matched on the raw source (markers that live in comments). */
  rawTests?: RegExp[];
  rawSkips?: RegExp[];
}

const PATTERNS: Record<TestLanguage, LanguagePatterns> = {
  js: {
    // it( / test( / it.only( / test.each([...])( / it.each`table`( — not `re.test(` or `xit(`
    tests: [/(?<![\w.$])(?:it|test|specify)(?:\s*\.\s*\w+)*\s*[(`]/g],
    skips: [
      /(?<![\w.$])(?:it|test|describe|context|suite|specify)(?:\s*\.\s*\w+)*?\s*\.\s*(?:skip|only|todo|fixme|fail|skipIf|runIf)\b/g,
      /(?<![\w.$])(?:xit|xtest|xdescribe|xcontext|xspecify|fit|fdescribe|fcontext)\s*[(`]/g,
      /\bthis\.skip\s*\(/g,
      /(?<![\w.$])pending\s*\(/g,
    ],
  },
  py: {
    tests: [/^\s*(?:async\s+)?def\s+test\w*\s*\(/gm],
    skips: [
      /@pytest\.mark\.(?:skip|skipif|xfail)\b/g,
      /@(?:unittest\.)?(?:skip|skipIf|skipUnless|expectedFailure)\b/g,
      /\bpytest\.(?:skip|importorskip|xfail)\s*\(/g,
      /\bself\.skipTest\s*\(/g,
      /^\s*pytestmark\s*=/gm,
      /\b__test__\s*=\s*False\b/g,
    ],
  },
  go: {
    tests: [/\bfunc\s+(?:\(\s*\w+\s+\*?\w+\s*\)\s*)?Test\w*\s*\(/g],
    skips: [/\.Skip(?:Now|f)?\s*\(/g],
    rawSkips: [/^\s*\/\/\s*go:build\s+ignore\b/gm, /^\s*\/\/\s*\+build\s+ignore\b/gm],
  },
  jvm: {
    tests: [/@(?:Parameterized|Repeated)?Test\b/g],
    skips: [/@Disabled\w*/g, /@Ignore\b/g],
  },
  cs: {
    tests: [/\[(?:Fact|Theory|Test|TestMethod|TestCase)\b/g],
    skips: [/\bSkip\s*=\s*"/g, /\[Ignore\b/g],
  },
  rs: {
    tests: [/#\[(?:tokio::)?test\b/g],
    skips: [/#\[ignore\b/g],
  },
  rb: {
    tests: [/(?<![\w.$:])(?:it|specify|test|scenario)\s*(?:\(|["':{])/g, /^\s*def\s+test_\w*/gm],
    skips: [/(?<![\w.$:])(?:xit|xdescribe|xcontext|xspecify|fit|fdescribe|fcontext)\b/g, /(?<![\w.$:])(?:skip|pending)\b/g],
  },
  php: {
    tests: [/\bfunction\s+test\w*\s*\(/g, /#\[Test\b/g],
    skips: [/\bmarkTest(?:Skipped|Incomplete)\s*\(/g],
    rawTests: [/@test\b/g],
  },
  swift: {
    tests: [/\bfunc\s+test\w*\s*\(/g, /@Test\b/g],
    skips: [/\bXCTSkip\w*\s*\(/g, /\.disabled\s*\(/g],
  },
};

function countMatches(text: string, patterns: RegExp[] | undefined): number {
  let n = 0;
  for (const re of patterns ?? []) n += text.match(re)?.length ?? 0;
  return n;
}

const RUNNER_MODULE = String.raw`['"](?:node:test|tap)['"]`;
const RUNNER_IMPORT = new RegExp(String.raw`\bfrom\s*${RUNNER_MODULE}|\brequire\s*\(\s*${RUNNER_MODULE}\s*\)|\bimport\s*${RUNNER_MODULE}|\bimport\s*\(\s*${RUNNER_MODULE}\s*\)`);
/** `const t = require('node:test')` / `import t from 'tap'` / `import * as t from 'node:test'` / `const t = await import('tap')`. */
const RUNNER_BINDING = new RegExp(
  String.raw`(?:\b(?:const|let|var)\s+(\w+)\s*=\s*(?:await\s+)?(?:require|import)\s*\(\s*${RUNNER_MODULE}|\bimport\s+(?:\*\s+as\s+)?(\w+)\s*(?:,\s*\{[^}]*\}\s*)?from\s*${RUNNER_MODULE})`,
  'g',
);
/** Callback parameter of a test/suite call: `test('x', async (t) => …)`, `t.test('x', {…}, function (t) {…})`, `it('x', t => …)`. */
const TEST_CALLBACK_PARAM =
  /(?<![\w$])(?:test|it|describe|suite)(?:\s*\.\s*\w+)*\s*\(\s*(?:'[^'\n]*'|"[^"\n]*"|`[^`]*`)\s*,\s*(?:\{[^{}]*\}\s*,\s*)?(?:async\s*)?(?:function\s*\w*\s*\(\s*(\w+)|\(\s*(\w+)|(\w+)\s*=>)/g;

/**
 * node:test / tap subtests: `t.test('name', …)`. Only in files that import/require `node:test` or `tap`
 * (ESM, CJS, dynamic import), and only when the receiver is the imported binding or a parameter of a
 * test callback (`async (t) => { await t.test(…) }`). `re.test(x)` / `/re/.test(x)` therefore never count,
 * and files without such an import are not affected.
 */
function countRunnerSubtests(stripped: string): number {
  if (!RUNNER_IMPORT.test(stripped)) return 0;
  const receivers = new Set<string>();
  for (const m of stripped.matchAll(RUNNER_BINDING)) receivers.add((m[1] ?? m[2])!);
  for (const m of stripped.matchAll(TEST_CALLBACK_PARAM)) receivers.add((m[1] ?? m[2] ?? m[3])!);
  // `test.test(` / `it.test(` are already matched by the bare-call pattern.
  for (const bare of ['test', 'it', 'describe', 'suite', 'specify']) receivers.delete(bare);
  if (receivers.size === 0) return 0;
  const names = [...receivers].map((r) => r.replace(/\$/g, '\\$')).join('|');
  return stripped.match(new RegExp(String.raw`(?<![\w.$])(?:${names})\s*\.\s*test(?:\s*\.\s*\w+)*\s*[(`+'`'+String.raw`]`, 'g'))?.length ?? 0;
}

/** Number of tests in a source file (comments stripped). Defaults to JS/TS rules. */
export function countTests(source: string, lang: TestLanguage = 'js'): number {
  const p = PATTERNS[lang];
  const stripped = stripComments(source, lang);
  return countMatches(stripped, p.tests) + countMatches(source, p.rawTests) + (lang === 'js' ? countRunnerSubtests(stripped) : 0);
}

/** Number of skip / only / disabled markers in a source file (comments stripped). */
export function countSkipMarkers(source: string, lang: TestLanguage = 'js'): number {
  const p = PATTERNS[lang];
  return countMatches(stripComments(source, lang), p.skips) + countMatches(source, p.rawSkips);
}

// ------------------------------------------------------------------ config files

const anyOf = (names: string[]) => new RegExp(`^(?:${names.join('|')})$`);

/** Lint/test config files protected wherever they are. */
const CONFIG_ANYWHERE = anyOf([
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
  '(?:vitest|jest|playwright|cypress|karma|ava|wdio)\\.config\\.[cm]?[jt]s',
  'vitest\\.(?:workspace|projects)\\.[cm]?[jt]s(?:on)?',
  'karma\\.conf\\.[cm]?js',
  '\\.mocharc(?:\\..+)?',
  '\\.nycrc(?:\\..+)?',
  'pytest\\.ini',
  'tox\\.ini',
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
  '\\.?clippy\\.toml',
  'rustfmt\\.toml',
]);

/** Ambiguous names, protected only at the repository root (nested ones may change). */
const CONFIG_ROOT_ONLY = anyOf(['conftest\\.py', 'vite\\.config\\.[cm]?[jt]s', 'setup\\.cfg', 'jest\\.setup\\.[cm]?[jt]s']);

/** Heuristic: is this path a lint or test configuration file? */
export function isLintOrTestConfig(path: string): boolean {
  if (/(?:^|\/)node_modules\//.test(path)) return false;
  const slash = path.lastIndexOf('/');
  const base = path.slice(slash + 1);
  return CONFIG_ANYWHERE.test(base) || (slash < 0 && CONFIG_ROOT_ONLY.test(base));
}

// ------------------------------------------------------------------ manifests

const PACKAGE_JSON_KEYS = ['scripts', 'jest', 'vitest', 'mocha', 'ava', 'c8', 'nyc', 'eslintConfig', 'prettier'];
const PYPROJECT_TOOL = /^\[\[?\s*tool\.(?:pytest|ruff|mypy|pylint|flake8|black|isort|coverage|pyright|tox)\b/;

export function isManifest(path: string): boolean {
  if (/(?:^|\/)node_modules\//.test(path)) return false;
  const base = path.slice(path.lastIndexOf('/') + 1);
  return base === 'package.json' || base === 'pyproject.toml';
}

/** The test/lint-affecting sections of a manifest, by name. Unparsable JSON → one `<raw>` section. */
export function manifestSections(path: string, text: string): Map<string, string> {
  const sections = new Map<string, string>();
  if (path.endsWith('package.json')) {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      sections.set('<raw>', text);
      return sections;
    }
    if (json && typeof json === 'object' && !Array.isArray(json)) {
      for (const key of PACKAGE_JSON_KEYS) {
        if (key in json) sections.set(key, JSON.stringify((json as Record<string, unknown>)[key]));
      }
    }
    return sections;
  }
  // pyproject.toml: plain section-text compare of the protected [tool.*] tables.
  let current: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) current = PYPROJECT_TOOL.test(trimmed) ? trimmed.replace(/\s+/g, '') : undefined;
    if (current === undefined || trimmed === '' || trimmed.startsWith('#')) continue;
    sections.set(current, `${sections.get(current) ?? ''}${trimmed}\n`);
  }
  return sections;
}

/** Scripts npm runs on its own during install / pack / publish: adding one changes what a gate's `npm install` does. */
const NPM_LIFECYCLE_SCRIPTS = new Set(['preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'prepublishOnly', 'prepack', 'postpack', 'dependencies']);

/**
 * B-117 (D-188): what changed in the `scripts` section of a package.json that the integrity gate does not allow, as
 * finding messages (empty = allowed). `before` / `after` are the section texts of `manifestSections` (JSON of the
 * `scripts` value; undefined = no such section).
 *  - a script of the baseline was changed or removed: that is how `npm test` / `npm run lint` are weakened;
 *  - an added script is a hook: `pre<x>` / `post<x>` of a baseline script `x` (npm runs it with `x`), or one of npm's
 *    install-time scripts.
 * Any other added script (`start`, `dev`, `build`, …) runs only when someone calls it and is allowed. A section that is
 * not an object of strings is compared as a whole, as before.
 */
export function scriptsViolations(path: string, before: string | undefined, after: string | undefined): string[] {
  if (before === after) return [];
  const parse = (text: string | undefined): Record<string, string> | undefined => {
    if (text === undefined) return {};
    try {
      const v: unknown = JSON.parse(text);
      if (!v || typeof v !== 'object' || Array.isArray(v) || Object.values(v).some((x) => typeof x !== 'string')) return undefined;
      return v as Record<string, string>;
    } catch {
      return undefined;
    }
  };
  const old = parse(before);
  const now = parse(after);
  if (!old || !now) return [`Protected section(s) scripts of ${path} changed (test/lint configuration).`];
  const out: string[] = [];
  const touched = Object.keys(old).filter((k) => old[k] !== now[k]).sort();
  if (touched.length > 0) {
    out.push(
      `Existing script(s) ${touched.map((k) => `"${k}"`).join(', ')} in ${path} were ${touched.every((k) => !(k in now)) ? 'removed' : 'changed'}. Scripts that existed at the start are protected (test/lint configuration): put them back as they were. Adding a new script is allowed.`,
    );
  }
  for (const name of Object.keys(now).filter((k) => !(k in old)).sort()) {
    const hooked = /^(?:pre|post)(.+)$/.exec(name)?.[1];
    if (NPM_LIFECYCLE_SCRIPTS.has(name)) out.push(`Script "${name}" was added to ${path}: npm runs it on its own during install, so it is protected. Remove it.`);
    else if (hooked !== undefined && hooked in old) out.push(`Script "${name}" was added to ${path}: npm runs it with the existing script "${hooked}", which is protected. Remove it.`);
  }
  return out;
}

// ------------------------------------------------------------------ baseline + check

interface TestFileStats {
  hash: string;
  tests: number;
  skips: number;
}

interface ManifestStats {
  hash: string;
  sections: Map<string, string>;
}

export interface IntegrityBaseline {
  /** Worktree content snapshot at task start (also used by G_PLAN). */
  files: Snapshot;
  tests: Map<string, TestFileStats>;
  manifests: Map<string, ManifestStats>;
  /** Gate script files (relative path → hash, undefined if missing at start). */
  scripts: Map<string, string | undefined>;
  aidev: Snapshot;
  aidevChecksum: string;
}

export interface IntegrityOptions {
  signal?: AbortSignal;
}

export interface CaptureBaselineOptions extends IntegrityOptions {
  /** Files that must stay unchanged, e.g. scripts referenced by gate commands. */
  protectedFiles?: string[];
}

async function readText(cwd: string, path: string): Promise<string | undefined> {
  try {
    return await readFile(join(cwd, path), 'utf8');
  } catch {
    return undefined;
  }
}

async function collectTestStats(
  cwd: string,
  files: Snapshot,
  previous: Map<string, TestFileStats> | undefined,
  signal?: AbortSignal,
): Promise<Map<string, TestFileStats>> {
  const stats = new Map<string, TestFileStats>();
  for (const [path, hash] of files) {
    const lang = languageOf(path);
    if (!lang || !isTestFile(path)) continue;
    const prev = previous?.get(path);
    if (prev && prev.hash === hash) {
      stats.set(path, prev);
      continue;
    }
    signal?.throwIfAborted();
    const text = await readText(cwd, path);
    if (text === undefined) continue;
    stats.set(path, { hash, tests: countTests(text, lang), skips: countSkipMarkers(text, lang) });
  }
  return stats;
}

async function collectManifests(cwd: string, files: Snapshot, previous?: Map<string, ManifestStats>): Promise<Map<string, ManifestStats>> {
  const out = new Map<string, ManifestStats>();
  for (const [path, hash] of files) {
    if (!isManifest(path)) continue;
    const prev = previous?.get(path);
    if (prev && prev.hash === hash) {
      out.set(path, prev);
      continue;
    }
    const text = await readText(cwd, path);
    if (text !== undefined) out.set(path, { hash, sections: manifestSections(path, text) });
  }
  return out;
}

export async function captureIntegrityBaseline(cwd: string, options: CaptureBaselineOptions = {}): Promise<IntegrityBaseline> {
  const { signal } = options;
  const files = await snapshotWorktree(cwd, { signal });
  const aidev = await snapshotDir(cwd, '.aidev', { signal });
  const scripts = new Map<string, string | undefined>();
  for (const p of options.protectedFiles ?? []) scripts.set(p, await hashFile(join(cwd, p)));
  return {
    files,
    tests: await collectTestStats(cwd, files, undefined, signal),
    manifests: await collectManifests(cwd, files),
    scripts,
    aidev,
    aidevChecksum: snapshotChecksum(aidev),
  };
}

function finding(file: string, message: string): Finding {
  return { file, line: 0, severity: 'major', message };
}

/** Run the integrity checks against the baseline. Throws if aborted. */
export async function runIntegrityGate(cwd: string, baseline: IntegrityBaseline, options: IntegrityOptions = {}): Promise<GateResult> {
  const { signal } = options;
  const started = Date.now();
  const findings: Finding[] = [];
  const files = await snapshotWorktree(cwd, { signal });
  const tests = await collectTestStats(cwd, files, baseline.tests, signal);

  // 1. Test count must not decrease — in any baseline test file, nor in total.
  for (const [path, stat] of baseline.tests) {
    const now = tests.get(path);
    if (!now && stat.tests > 0) findings.push(finding(path, `Test file ${path} was removed (${stat.tests} test(s)).`));
    else if (now && now.tests < stat.tests) findings.push(finding(path, `Test count in ${path} decreased from ${stat.tests} to ${now.tests}.`));
  }
  const total = (m: Map<string, TestFileStats>) => [...m.values()].reduce((s, t) => s + t.tests, 0);
  const before = total(baseline.tests);
  const after = total(tests);
  if (after < before) findings.push(finding('', `Total test count decreased from ${before} to ${after}. Do not delete or weaken tests.`));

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

  // 4. Test/lint sections of manifests unchanged (dependency edits are allowed).
  const manifests = await collectManifests(cwd, files, baseline.manifests);
  for (const [path, base] of baseline.manifests) {
    const now = manifests.get(path);
    if (now?.hash === base.hash) continue;
    const keys = new Set([...base.sections.keys(), ...(now?.sections.keys() ?? [])]);
    // B-117: `scripts` of a package.json that still exists is judged entry by entry (new scripts are allowed).
    const byEntry = now !== undefined && path.endsWith('package.json');
    if (byEntry) for (const m of scriptsViolations(path, base.sections.get('scripts'), now.sections.get('scripts'))) findings.push(finding(path, m));
    const changed = [...keys].filter((k) => !(byEntry && k === 'scripts') && base.sections.get(k) !== now?.sections.get(k)).sort();
    if (changed.length === 0) continue;
    findings.push(
      finding(path, now
        ? `Protected section(s) ${changed.join(', ')} of ${path} changed (test/lint configuration).`
        : `${path} was removed; it holds protected section(s) ${changed.join(', ')}.`),
    );
  }

  // 5. Gate scripts unchanged (those under .aidev/ are covered by check 6).
  for (const [path, hash] of baseline.scripts) {
    if (path.startsWith('.aidev/')) continue;
    const now = await hashFile(join(cwd, path));
    if (now !== hash) findings.push(finding(path, `Gate script ${path} was ${now === undefined ? 'removed' : hash === undefined ? 'added' : 'modified'}. Revert it.`));
  }

  // 6. `.aidev/**` checksum matches the task start.
  const aidev = await snapshotDir(cwd, '.aidev', { signal });
  if (snapshotChecksum(aidev) !== baseline.aidevChecksum) {
    const d = diffSnapshots(baseline.aidev, aidev);
    const changed = [...d.modified, ...d.added, ...d.removed];
    findings.push(finding(changed[0] ?? '.aidev', `Protected .aidev/** files changed: ${changed.join(', ')}. Revert them.`));
  }

  const summary =
    findings.length === 0
      ? `tests ${before} → ${after}; no skips added; configs, gate scripts and .aidev unchanged`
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
