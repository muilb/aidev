/**
 * Gate runtimes (B-039, D-100): how a gate definition becomes a process.
 *  - shell  : `run` is a command line, executed through the shell (original behaviour).
 *  - node   : `process.execPath <run> ...args`, no shell.
 *  - python : `uv run <run>` if `uv` works, else `python3`, else `py -3`; no shell.
 *  - binary : `run` is the program, `args` its argv; no shell.
 * A missing Python is an `env_error` with install instructions, never a `fail`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GateDefinition } from './types.js';

/** A resolved program plus the argv that precedes the gate script. */
export interface PythonLauncher {
  file: string;
  /** Arguments placed before the script path. */
  args: string[];
  /** Human name, e.g. `uv`. */
  label: string;
}

/** Resolves a Python launcher for the given gate environment; undefined when none is available. */
export type PythonResolver = (env: NodeJS.ProcessEnv) => PythonLauncher | undefined | Promise<PythonLauncher | undefined>;

const CANDIDATES: Array<{ launcher: PythonLauncher; probe: string[] }> = [
  { launcher: { file: 'uv', args: ['run'], label: 'uv' }, probe: ['--version'] },
  { launcher: { file: 'python3', args: [], label: 'python3' }, probe: ['--version'] },
  { launcher: { file: 'py', args: ['-3'], label: 'py' }, probe: ['-3', '--version'] },
];

/** Does `file probe...` start and exit 0 with this environment? (Windows Store stubs of python3 fail here.) */
function works(file: string, probe: string[], env: NodeJS.ProcessEnv): boolean {
  try {
    const r = spawnSync(file, probe, { env, stdio: 'ignore', timeout: 10_000, windowsHide: true });
    return !r.error && r.status === 0;
  } catch {
    return false;
  }
}

/**
 * Directory of the `aidev_gate` helper (B-040, Q10). `src/gates/` and `dist/gates/` are both two levels
 * below the package root, so the same relative path works from source and from a build.
 * Undefined if the directory is missing (never throws).
 */
export function gatesPyDir(): string | undefined {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'gates-py');
  return existsSync(join(dir, 'aidev_gate.py')) ? dir : undefined;
}

/** `PYTHONPATH` for a python gate: the helper directory first, then any PYTHONPATH already set. */
export function withGatesPyPath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const dir = gatesPyDir();
  if (!dir) return env;
  const existing = env.PYTHONPATH;
  return { ...env, PYTHONPATH: existing ? `${dir}${delimiter}${existing}` : dir };
}

const cache = new Map<string, PythonLauncher | undefined>();

/** Default resolver: `uv`, then `python3`, then `py`, looked up on the gate environment's PATH. Cached per PATH. */
export const defaultPythonResolver: PythonResolver = (env) => {
  const key = `${env.PATH ?? env.Path ?? ''}\0${env.PATHEXT ?? ''}`;
  if (cache.has(key)) return cache.get(key);
  const found = CANDIDATES.find((c) => works(c.launcher.file, c.probe, env))?.launcher;
  cache.set(key, found);
  return found;
};

/** Summary of the env_error reported when no Python launcher exists. */
export const PYTHON_MISSING_MESSAGE =
  'Python is required for this gate (runtime: python) but none was found on PATH. ' +
  'Install uv (https://docs.astral.sh/uv/ , e.g. `pip install uv`) or Python 3 (https://www.python.org/downloads/ ; ' +
  'on Windows the `py` launcher is also accepted), then re-run. Looked for: uv, python3, py.';

export type GateLaunch = { ok: true; file: string; args: string[]; env: NodeJS.ProcessEnv } | { ok: false; summary: string };

/** Turn a non-shell gate definition into a program + argv. Shell gates are not handled here. */
export async function resolveGateLaunch(
  def: GateDefinition,
  env: NodeJS.ProcessEnv,
  resolvePython: PythonResolver = defaultPythonResolver,
): Promise<GateLaunch> {
  const args = def.args ?? [];
  const run = def.run ?? '';
  switch (def.runtime) {
    case 'node':
      return { ok: true, file: process.execPath, args: [run, ...args], env };
    case 'binary':
      return { ok: true, file: run, args, env };
    case 'python': {
      const py = await resolvePython(env);
      if (!py) return { ok: false, summary: PYTHON_MISSING_MESSAGE };
      return { ok: true, file: py.file, args: [...py.args, run, ...args], env: withGatesPyPath({ ...env, PYTHONUTF8: env.PYTHONUTF8 ?? '1' }) };
    }
    default:
      return { ok: false, summary: `internal: runtime ${String(def.runtime)} is not launchable` };
  }
}
