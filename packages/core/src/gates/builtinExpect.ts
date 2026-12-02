/**
 * `builtin/expect-fail`, `builtin/expect-pass` and `builtin/deps-changed` (B-042).
 *
 *  - expect-fail: run `with.run` and require a non-zero exit (a reproduction test must fail before the fix).
 *  - expect-pass: run `with.run` and require exit 0.
 *  - deps-changed: a lockfile or dependency manifest changed. The agent cannot fix this itself, so
 *    the default severity is `minor` (Q12e, D-110); `with.severity` raises it.
 *
 * Template variables (D-100), replaced in `run` and in every `args` entry: `{{changed_tests}}` (changed
 * test files that still exist, per `isTestFile`; in a flow with a `repro` step (B-053): the files that step wrote, from the
 * context's `repro_files`) and `{{changed_files}}` (every changed file that still
 * exists). In a shell command each path is shell-quoted; with `runtime` node/binary/python no shell is
 * involved and an `args` entry that is exactly the variable expands to one argv element per file.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { redactSecrets } from '../providers/errors.js';
import type { Finding } from '../types.js';
import { changedPaths, defineBuiltin, type BuiltinOutcome, type BuiltinRunContext } from './builtinCore.js';
import { fileAtRef } from './builtinGit.js';
import { matchesAny } from './glob.js';
import { isTestFile } from './integrity.js';
import { runCommand, type RunCommandResult } from './process.js';
import { resolveGateLaunch, defaultPythonResolver } from './runtime.js';
import { capMessage, tailLines } from './scriptGate.js';

const expectSchema = z
  .strictObject({
    run: z.string().trim().min(1),
    runtime: z.enum(['shell', 'python', 'node', 'binary']).optional(),
    args: z.array(z.string()).optional(),
    timeout: z.number().positive().optional(),
  })
  .refine((w) => !(w.args !== undefined && (w.runtime ?? 'shell') === 'shell'), {
    message: '`args` requires runtime python, node or binary',
    path: ['args'],
  });
type ExpectOptions = z.output<typeof expectSchema>;

const VAR_TESTS = '{{changed_tests}}';
const VAR_FILES = '{{changed_files}}';

/** Quote one path for the platform shell (left bare when it only has safe characters). */
export function shellQuote(s: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return platform === 'win32' ? `"${s.replace(/"/g, '""')}"` : `'${s.replace(/'/g, `'\\''`)}'`;
}

interface Expanded {
  shell: boolean;
  run: string;
  args: string[];
  /** A variable was used and its list is empty. */
  emptyVar: string | undefined;
}

/** Replace the template variables of an expect gate (exported for tests). */
export function expandTemplate(w: Pick<ExpectOptions, 'run' | 'runtime' | 'args'>, vars: { changed_tests: string[]; changed_files: string[] }, platform: NodeJS.Platform = process.platform): Expanded {
  const shell = (w.runtime ?? 'shell') === 'shell';
  const lists: [string, string[]][] = [[VAR_TESTS, vars.changed_tests], [VAR_FILES, vars.changed_files]];
  const text = (s: string): string => lists.reduce((acc, [v, files]) => acc.split(v).join(files.map((f) => (shell ? shellQuote(f, platform) : f)).join(' ')), s);
  const args: string[] = [];
  for (const a of w.args ?? []) {
    const whole = lists.find(([v]) => v === a);
    if (whole) args.push(...whole[1]);
    else args.push(text(a));
  }
  const used = lists.find(([v]) => w.run.includes(v) || (w.args ?? []).some((a) => a.includes(v)));
  return { shell, run: text(w.run), args, emptyVar: used && used[1].length === 0 ? used[0] : undefined };
}

async function runExpected(w: ExpectOptions, ctx: BuiltinRunContext): Promise<{ result: RunCommandResult; timeoutSec: number; shell: boolean } | BuiltinOutcome> {
  const root = ctx.context.worktree;
  const existing = changedPaths(ctx).filter((f) => existsSync(join(root, f)));
  // B-053: a flow with a `repro` step names the tests itself (the files that step wrote); otherwise the test files of the diff.
  const reproFiles = ctx.context.repro_files?.map((f) => f.replace(/\\/g, '/'));
  const tests = reproFiles ? reproFiles.filter((f) => existsSync(join(root, f))) : existing.filter(isTestFile);
  const x = expandTemplate(w, { changed_tests: tests, changed_files: existing });
  if (x.emptyVar !== undefined) {
    return {
      status: 'fail',
      summary: `${x.emptyVar} is empty: no test file was changed`,
      findings: [{ file: '', line: 0, severity: 'major', message: `The command uses ${x.emptyVar} but the change contains no (existing) test file. Add or update a test.` }],
    };
  }
  const timeoutSec = w.timeout ?? ctx.timeoutSec ?? ctx.defaultTimeoutSec;
  const env = { ...ctx.env, AIDEV_GATE_ATTEMPT: '1' };
  const base = { cwd: root, timeoutMs: timeoutSec * 1000, env, ...(ctx.signal ? { signal: ctx.signal } : {}) };
  if (x.shell) return { result: await runCommand({ command: x.run, ...base }), timeoutSec, shell: true };
  const launch = await resolveGateLaunch({ name: 'expect', run: x.run, runtime: w.runtime ?? 'shell', args: x.args }, env, ctx.resolvePython ?? defaultPythonResolver);
  if (!launch.ok) return { status: 'env_error', summary: launch.summary, findings: [] };
  return { result: await runCommand({ command: launch.file, args: launch.args, ...base, env: launch.env }), timeoutSec, shell: false };
}

const isOutcome = (v: object): v is BuiltinOutcome => 'findings' in v;

/** Shared prologue: environment problems (spawn failure, abort, command not found in a shell) are env_error, never a verdict. */
function envProblem(r: RunCommandResult, shell: boolean): BuiltinOutcome | undefined {
  if (r.spawnError !== undefined) return { status: 'env_error', summary: `failed to start: ${r.spawnError}`, findings: [] };
  if (r.aborted) return { status: 'env_error', summary: 'aborted', findings: [] };
  if (shell && (r.exitCode === 126 || r.exitCode === 127)) {
    return { status: 'env_error', summary: `command could not be run (exit ${r.exitCode}): ${capMessage(tailLines(r.output, 5), 'end', 500)}`, findings: [] };
  }
  return undefined;
}

const outputFinding = (message: string, r: RunCommandResult): Finding => ({
  file: '',
  line: 0,
  severity: 'major',
  message: redactSecrets(`${message}\n${capMessage(tailLines(r.output), 'end') || '(no output)'}`),
});

export const expectFailGate = defineBuiltin('expect-fail', 1, expectSchema, async (w, ctx): Promise<BuiltinOutcome> => {
  const ran = await runExpected(w, ctx);
  if (isOutcome(ran)) return ran;
  const { result: r, timeoutSec, shell } = ran;
  const env = envProblem(r, shell);
  if (env) return env;
  if (r.timedOut) {
    return { status: 'fail', summary: `timed out after ${timeoutSec}s`, findings: [outputFinding(`The command timed out after ${timeoutSec}s; a failing test must fail quickly.`, r)] };
  }
  if (r.exitCode === 0) {
    return {
      status: 'fail',
      summary: 'the test passed, but it must fail before the fix',
      findings: [outputFinding('The test must fail before the fix (it should reproduce the problem), but the command exited 0. Make the test fail for the right reason first.', r)],
    };
  }
  const how = r.exitCode === null ? `killed by ${r.signal ?? 'signal'}` : `exit code ${r.exitCode}`;
  return { status: 'pass', summary: `the test fails as expected (${how})`, findings: [] };
});

export const expectPassGate = defineBuiltin('expect-pass', 1, expectSchema, async (w, ctx): Promise<BuiltinOutcome> => {
  const ran = await runExpected(w, ctx);
  if (isOutcome(ran)) return ran;
  const { result: r, timeoutSec, shell } = ran;
  const env = envProblem(r, shell);
  if (env) return env;
  if (r.timedOut) return { status: 'fail', summary: `timed out after ${timeoutSec}s`, findings: [outputFinding(`The command timed out after ${timeoutSec}s.`, r)] };
  if (r.exitCode === 0) return { status: 'pass', summary: 'the command passed', findings: [] };
  const how = r.exitCode === null ? `killed by ${r.signal ?? 'signal'}` : `exit code ${r.exitCode}`;
  return { status: 'fail', summary: `the test must pass but did not (${how})`, findings: [outputFinding(`The command must pass but exited with ${how}.`, r)] };
});

// --------------------------------------------------------------------------------- deps-changed

/** Lockfiles (any change counts) and manifests of the common ecosystems, matched at any depth. */
export const DEFAULT_DEP_FILES = [
  '**/pnpm-lock.yaml',
  '**/package-lock.json',
  '**/npm-shrinkwrap.json',
  '**/yarn.lock',
  '**/bun.lock',
  '**/bun.lockb',
  '**/package.json',
  '**/Cargo.lock',
  '**/Cargo.toml',
  '**/go.mod',
  '**/go.sum',
  '**/poetry.lock',
  '**/uv.lock',
  '**/Pipfile.lock',
  '**/pyproject.toml',
  '**/requirements*.txt',
  '**/Gemfile',
  '**/Gemfile.lock',
  '**/composer.json',
  '**/composer.lock',
];

const PACKAGE_JSON_DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'bundledDependencies', 'bundleDependencies', 'overrides', 'resolutions', 'packageManager', 'pnpm'];

function depFields(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const j: unknown = JSON.parse(text);
  if (j === null || typeof j !== 'object') return '';
  const o = j as Record<string, unknown>;
  return JSON.stringify(PACKAGE_JSON_DEP_FIELDS.map((k) => [k, o[k] ?? null]));
}

const EMPTY_FIELDS = JSON.stringify(PACKAGE_JSON_DEP_FIELDS.map((k) => [k, null]));

/** package.json is a dependency change only when a dependency field changed (scripts, version… do not count). */
async function packageJsonDepsChanged(ctx: BuiltinRunContext, file: string): Promise<boolean> {
  const root = ctx.context.worktree;
  const baseRef = ctx.context.base_ref;
  if (baseRef === null) return true;
  try {
    const before = depFields(await fileAtRef(root, baseRef, file, ctx.signal));
    const after = depFields(await readFile(join(root, file), 'utf8').catch(() => undefined));
    return (before ?? EMPTY_FIELDS) !== (after ?? EMPTY_FIELDS);
  } catch (e) {
    ctx.signal?.throwIfAborted();
    return true; // unparsable JSON: assume it changed
  }
}

export const depsChangedGate = defineBuiltin(
  'deps-changed',
  1,
  z.strictObject({
    files: z.array(z.string().trim().min(1)).min(1).optional(),
    severity: z.enum(['critical', 'major', 'minor']).default('minor'),
  }),
  async (w, ctx): Promise<BuiltinOutcome> => {
    const custom = w.files !== undefined;
    const candidates = changedPaths(ctx).filter((f) => matchesAny(w.files ?? DEFAULT_DEP_FILES, f));
    const changed: string[] = [];
    for (const f of candidates) {
      // Only the default list gets the smarter package.json check; an explicit list is taken literally.
      if (!custom && /(?:^|\/)package\.json$/.test(f) && !(await packageJsonDepsChanged(ctx, f))) continue;
      changed.push(f);
    }
    if (changed.length === 0) return { status: 'pass', summary: 'no dependency file changed', findings: [] };
    const advisory = w.severity === 'minor';
    return {
      // minor = advisory: the agent cannot undo a needed dependency change, so it must not block the loop (Q12e).
      status: advisory ? 'pass' : 'fail',
      summary: `${changed.length} dependency file(s) changed; needs human review${advisory ? ' (advisory)' : ''}`,
      findings: changed.map((file) => ({
        file,
        line: 0,
        severity: w.severity,
        message: `Dependency file ${file} changed. Dependency changes need a person's review; avoid them unless the task requires it.`,
      })),
    };
  },
);
