/**
 * Gate self-test (B-045, H7): run one configured gate against the fixtures in
 * `<repo>/.aidev/gates/fixtures/<name>/{pass,fail}/` and require the right outcome
 * (`pass` fixture → pass, `fail` fixture → fail). Each fixture is a file tree plus an
 * optional `context.json`; it is copied to a throw-away directory outside the repo and the
 * gate runs there, so nothing is ever written to the user's repository.
 *
 * The gate's own script files (the ones its `run`/`args` reference) are overlaid from the
 * repository into the copy, so a command such as `node .aidev/gates/check.mjs` resolves.
 * The gate runs through the normal `runScriptGate` path (runtime, env scrubbing, contract).
 */
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { runBuiltinGate } from './builtinGates.js';
import { DEFAULT_GATE_TIMEOUT_SEC, loadGatesConfig } from './config.js';
import { GATE_CONTEXT_ENV, GATE_CONTEXT_VERSION, GateContextFile, buildGateContext, type GateContextV2 } from './context.js';
import type { PythonResolver } from './runtime.js';
import { defaultGateEnv, referencedScripts, runScriptGate } from './scriptGate.js';
import type { Finding } from '../types.js';
import type { GateDefinition, GateResult } from './types.js';

/** Fixture root, relative to the repository root. */
export const GATE_FIXTURES_DIR = '.aidev/gates/fixtures';
export type FixtureKind = 'pass' | 'fail';
const KINDS: FixtureKind[] = ['pass', 'fail'];
const MAX_FIXTURE_FILES = 2000;
const MAX_FIXTURE_BYTES = 20 * 1024 * 1024;

export interface FixtureCaseResult {
  kind: FixtureKind;
  /** What the fixture must produce: `pass` → pass, `fail` → fail. */
  expected: FixtureKind;
  /** Status the gate actually returned; null when the fixture could not be run. */
  actual: GateResult['status'] | null;
  ok: boolean;
  summary: string;
  findings: Finding[];
  durationMs: number;
}

export interface GateSelfTestResult {
  gate: string;
  /** `ok`: every present fixture behaved; `failed`: some did not; `no_fixtures`: neither `pass/` nor `fail/` exists. */
  status: 'ok' | 'failed' | 'no_fixtures';
  /** One entry per fixture directory that exists. */
  cases: FixtureCaseResult[];
  /** Fixture kinds without a directory (the gate was not checked for that outcome). */
  missing: FixtureKind[];
  fixturesDir: string;
}

export class GateSelfTestError extends Error {
  constructor(
    readonly code: 'gate_not_found' | 'bad_name',
    message: string,
  ) {
    super(message);
    this.name = 'GateSelfTestError';
  }
}

export interface GateSelfTestOptions {
  /** Timeout for gates without `timeout` (seconds). */
  defaultTimeoutSec?: number;
  env?: NodeJS.ProcessEnv;
  resolvePython?: PythonResolver;
  signal?: AbortSignal;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Recursively copy regular files and directories; symlinks are skipped (they could point outside the fixture). */
function copyTree(from: string, to: string, budget = { files: 0, bytes: 0 }, copied: string[] = [], prefix = ''): string[] {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    if (entry.isDirectory()) copyTree(src, dst, budget, copied, `${prefix}${entry.name}/`);
    else if (entry.isFile()) {
      copied.push(`${prefix}${entry.name}`);
      budget.files += 1;
      budget.bytes += lstatSync(src).size;
      if (budget.files > MAX_FIXTURE_FILES || budget.bytes > MAX_FIXTURE_BYTES) throw new Error(`fixture too large (limit ${MAX_FIXTURE_FILES} files / ${MAX_FIXTURE_BYTES >> 20} MB)`);
      cpSync(src, dst);
    }
  }
  return copied;
}

/**
 * Contract v2 context for a fixture (B-038): defaults (stage `g1`, iteration 1, every fixture file
 * as an added file) overlaid by the fixture's `context.json` object; `version` and `worktree` are
 * always the real ones. Written outside the fixture copy, like a real task's context.
 */
function fixtureContext(tmp: string, files: string[], raw: unknown): Record<string, unknown> {
  const changedFiles = files.map((path) => {
    const text = readFileSync(join(tmp, path), 'utf8');
    return { path, added: text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0), removed: 0 };
  });
  const base = buildGateContext({ taskId: 'selftest', stage: 'g1', iteration: 1, worktree: tmp, changedFiles, previous: [] });
  const own = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return { ...base, ...own, version: GATE_CONTEXT_VERSION, worktree: tmp };
}

/** Script files of a gate that live inside the repository (relative POSIX paths). */
function gateScriptFiles(def: GateDefinition, repo: string): string[] {
  if (def.run === undefined) return [];
  if ((def.runtime ?? 'shell') === 'shell') return referencedScripts(def.run, repo);
  const out: string[] = [];
  for (const cand of [def.run, ...(def.args ?? [])]) {
    const abs = resolve(repo, cand);
    const rel = relative(repo, abs);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    try {
      if (statSync(abs).isFile()) out.push(rel.split('\\').join('/'));
    } catch {
      /* not a file in the repo */
    }
  }
  return out;
}

async function runCase(def: GateDefinition, repo: string, fixtureDir: string, kind: FixtureKind, options: GateSelfTestOptions): Promise<FixtureCaseResult> {
  const expected: FixtureKind = kind;
  const tmp = mkdtempSync(join(tmpdir(), 'aidev-gate-test-'));
  const contextFile = new GateContextFile();
  try {
    const files = copyTree(fixtureDir, tmp).filter((f) => f !== 'context.json');
    for (const rel of gateScriptFiles(def, repo)) {
      const dst = join(tmp, rel);
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(join(repo, rel), dst);
    }
    const env: NodeJS.ProcessEnv = { ...(options.env ?? defaultGateEnv()), AIDEV_GATE_SELFTEST: kind };
    // AIDEV_CONTEXT follows the same contract v2 as a real task; AIDEV_GATE_CONTEXT (B-045) still points
    // at the fixture's own context.json, unchanged, for gates written against it.
    let own: unknown;
    const ownPath = join(tmp, 'context.json');
    if (existsSync(ownPath)) {
      env.AIDEV_GATE_CONTEXT = ownPath;
      try {
        own = JSON.parse(readFileSync(ownPath, 'utf8'));
      } catch {
        own = undefined; // invalid JSON: the gate still gets the defaults
      }
    }
    const context = fixtureContext(tmp, files, own);
    env[GATE_CONTEXT_ENV] = contextFile.write(context, kind);
    // A `use: builtin/…` gate runs in-process on the fixture's context (base_ref null → every line counts as added).
    const r = def.use !== undefined
      ? await runBuiltinGate(def, {
          context: context as unknown as GateContextV2,
          env,
          defaultTimeoutSec: options.defaultTimeoutSec ?? DEFAULT_GATE_TIMEOUT_SEC,
          signal: options.signal,
          resolvePython: options.resolvePython,
        })
      : await runScriptGate(def, {
          cwd: tmp,
          env,
          ...(options.defaultTimeoutSec !== undefined ? { defaultTimeoutSec: options.defaultTimeoutSec } : {}),
          ...(options.resolvePython ? { resolvePython: options.resolvePython } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
    const ok = r.status === expected;
    return {
      kind,
      expected,
      actual: r.status,
      ok,
      summary: ok ? r.summary : `expected ${expected}, got ${r.status}: ${r.summary}`,
      findings: r.findings,
      durationMs: r.durationMs ?? 0,
    };
  } catch (e) {
    return { kind, expected, actual: null, ok: false, summary: `could not run fixture: ${e instanceof Error ? e.message : String(e)}`, findings: [], durationMs: 0 };
  } finally {
    contextFile.dispose();
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Self-test gate `name` of the repository at `repo` (gates.yaml read from the working
 * directory, so a gate being authored can be tested before it is committed).
 * Throws GateSelfTestError when the name is invalid or no such gate is configured; GatesConfigError for a bad gates.yaml.
 */
export async function selfTestGate(repo: string, name: string, options: GateSelfTestOptions = {}): Promise<GateSelfTestResult> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes('..')) throw new GateSelfTestError('bad_name', `invalid gate name: ${name}`);
  const config = await loadGatesConfig(repo);
  const def = [...config.quick, ...config.full].find((g) => g.name === name);
  if (!def) throw new GateSelfTestError('gate_not_found', `gate "${name}" is not defined in .aidev/gates.yaml`);
  const fixturesDir = join(repo, GATE_FIXTURES_DIR, name);
  const present = KINDS.filter((k) => isDir(join(fixturesDir, k)));
  const missing = KINDS.filter((k) => !present.includes(k));
  const cases: FixtureCaseResult[] = [];
  for (const kind of present) cases.push(await runCase(def, repo, join(fixturesDir, kind), kind, options));
  const status = present.length === 0 ? 'no_fixtures' : cases.every((c) => c.ok) ? 'ok' : 'failed';
  return { gate: name, status, cases, missing, fixturesDir: join(GATE_FIXTURES_DIR, name).split('\\').join('/') };
}
