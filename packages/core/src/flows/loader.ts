/**
 * Flow loading (B-049): built-in flows shipped in the package, then `<aidev home>/flows/*.yaml`,
 * then `<repo>/.aidev/flows/*.yaml`; a later source wins by name.
 */
import { readFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { aidevHome } from '../paths.js';
import { FlowsConfigError, type FlowDefinition, type FlowIssue } from './schema.js';
import { parseFlowYaml, type ValidateFlowOptions } from './validate.js';

export type FlowSource = 'builtin' | 'global' | 'project';

export interface LoadedFlow extends FlowDefinition {
  source: FlowSource;
  file: string;
}

/** A flow name whose winning file is invalid. The name is then absent from `flows` (no silent fallback). */
export interface FlowLoadError {
  name: string;
  source: FlowSource;
  file: string;
  issues: FlowIssue[];
}

export interface FlowLoadResult {
  /** Valid flows, sorted by name. */
  flows: LoadedFlow[];
  errors: FlowLoadError[];
}

export const DEFAULT_FLOW = 'standard';

/** Flows shipped in the package. `src/flows` and `dist/flows` are both two levels below the package root. */
export function builtinFlowsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'flows');
}

/** `<aidev home>/flows`. */
export function globalFlowsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(aidevHome(env), 'flows');
}

/** `<repo>/.aidev/flows`. */
export function projectFlowsDir(repoPath: string): string {
  return join(repoPath, '.aidev', 'flows');
}

async function listYaml(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && ['.yaml', '.yml'].includes(extname(e.name)))
      .map((e) => join(dir, e.name))
      .sort();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw e;
  }
}

export interface LoadFlowsOptions extends ValidateFlowOptions {
  env?: NodeJS.ProcessEnv;
  /** Repo whose `.aidev/flows` is read. Omit for built-in + global only. */
  repoPath?: string;
  /** Override the built-in directory (tests). */
  builtinDir?: string;
}

const builtinCache = new Map<string, Promise<[string, LoadedFlow | FlowLoadError][]>>();

async function readFlowDir(dir: string, source: FlowSource, opts: ValidateFlowOptions): Promise<[string, LoadedFlow | FlowLoadError][]> {
  const out: [string, LoadedFlow | FlowLoadError][] = [];
  for (const file of await listYaml(dir)) {
    const name = basename(file, extname(file));
    const r = parseFlowYaml(await readFile(file, 'utf8'), file, opts);
    const issues = [...r.issues];
    if (r.flow && r.flow.name !== name) issues.push({ file, path: 'name', message: `name "${r.flow.name}" must match the file name "${name}"` });
    out.push([name, r.flow && issues.length === 0 ? { ...r.flow, source, file } : { name, source, file, issues }]);
  }
  return out;
}

/**
 * Load every flow. A file's flow name is its file stem and must equal its `name` field. When the
 * winning (highest-priority) file of a name is invalid, the name is reported in `errors` and left
 * out of `flows`, so a broken project override never silently runs the built-in flow.
 */
export async function loadFlows(opts: LoadFlowsOptions = {}): Promise<FlowLoadResult> {
  const dirs: { dir: string; source: FlowSource }[] = [
    { dir: opts.builtinDir ?? builtinFlowsDir(), source: 'builtin' },
    { dir: globalFlowsDir(opts.env), source: 'global' },
  ];
  if (opts.repoPath) dirs.push({ dir: projectFlowsDir(opts.repoPath), source: 'project' });
  const winners = new Map<string, LoadedFlow | FlowLoadError>();
  for (const { dir, source } of dirs) {
    // The package's own flows never change while the process runs: read and validate them once (every task
    // start loads its flow, B-051). A `builtinDir` override (tests) is always read.
    const cached = source === 'builtin' && opts.builtinDir === undefined;
    const key = `${dir}\0${opts.allowFlowsWithoutReview === true}`;
    let entries = cached ? builtinCache.get(key) : undefined;
    if (!entries) {
      entries = readFlowDir(dir, source, opts);
      if (cached) {
        builtinCache.set(key, entries);
        entries.catch(() => builtinCache.delete(key)); // a read error is not remembered
      }
    }
    for (const [name, v] of await entries) winners.set(name, v);
  }
  const flows: LoadedFlow[] = [];
  const errors: FlowLoadError[] = [];
  for (const [, v] of [...winners].sort(([a], [b]) => a.localeCompare(b))) {
    if ('issues' in v) errors.push(v);
    else flows.push(v);
  }
  return { flows, errors };
}

/**
 * The flow a task runs (B-051): `name` (null / undefined = `standard`) among built-in → global → project,
 * where `repoPath` is the task's **worktree**, i.e. the committed `.aidev/flows` (like gates.yaml, D-46/D-82).
 * Throws `FlowsConfigError` when the name is unknown or its winning file is invalid (never falls back).
 */
export async function loadFlow(name: string | null | undefined, opts: LoadFlowsOptions = {}): Promise<LoadedFlow> {
  const wanted = name ?? DEFAULT_FLOW;
  const { flows, errors } = await loadFlows(opts);
  const flow = flows.find((f) => f.name === wanted);
  if (flow) return flow;
  const broken = errors.find((e) => e.name === wanted);
  if (broken) throw new FlowsConfigError(broken.issues);
  throw new FlowsConfigError([{ file: wanted, path: '', message: `unknown flow "${wanted}" (known: ${flows.map((f) => f.name).join(', ') || 'none'})` }]);
}

/** Reads one file of a flow source by its name (`<name>.yml`, `<name>.yaml`); null = absent. */
export type FlowFileReader = (fileName: string) => string | null;

/** Candidate file names of a flow, winner first (the directory loader lets `.yml` win over `.yaml`: sorted, later wins). */
const flowFileNames = (name: string) => [`${name}.yml`, `${name}.yaml`];

function parseNamed(name: string, file: string, text: string, source: FlowSource, opts: ValidateFlowOptions): LoadedFlow {
  const r = parseFlowYaml(text, file, opts);
  const issues = [...r.issues];
  if (r.flow && r.flow.name !== name) issues.push({ file, path: 'name', message: `name "${r.flow.name}" must match the file name "${name}"` });
  if (!r.flow || issues.length > 0) throw new FlowsConfigError(issues);
  return { ...r.flow, source, file };
}

/** First file of `name` found by `read` in one source, parsed; undefined when the source has none. */
async function fromSource(name: string, source: FlowSource, label: string, read: (fileName: string) => Promise<string | null> | string | null, opts: ValidateFlowOptions): Promise<LoadedFlow | undefined> {
  for (const fileName of flowFileNames(name)) {
    const text = await read(fileName);
    if (text !== null) return parseNamed(name, join(label, fileName), text, source, opts);
  }
  return undefined;
}

export interface LoadFlowAtOptions extends Omit<LoadFlowsOptions, 'repoPath'> {
  /**
   * Reads a file of the project source (`.aidev/flows/<fileName>`) from somewhere other than a directory on disk:
   * a resumed task reads the base commit it started from (B-052), so a change the agent committed to
   * `.aidev/flows` never alters the flow of its own task. Null = the file does not exist there.
   */
  readProjectFile: (fileName: string) => Promise<string | null> | string | null;
}

/**
 * Like `loadFlow`, but the project source is read through `readProjectFile` (B-052). Built-in and global flows
 * are read as usual. Same precedence and errors: a broken project file never falls back to the built-in flow.
 */
export async function loadFlowAt(name: string | null | undefined, opts: LoadFlowAtOptions): Promise<LoadedFlow> {
  const wanted = name ?? DEFAULT_FLOW;
  const own = await fromSource(wanted, 'project', '.aidev/flows', opts.readProjectFile, opts);
  if (own) return own;
  return loadFlow(wanted, { env: opts.env, builtinDir: opts.builtinDir, allowFlowsWithoutReview: opts.allowFlowsWithoutReview });
}

/**
 * Synchronous `loadFlowAt` (B-052) for callers that cannot await (Orchestrator.resumeCheck). Reads only the
 * files of `name`: project (through `readProjectFile`) → `<aidev home>/flows` → built-in.
 */
export function loadFlowAtSync(name: string | null | undefined, opts: Omit<LoadFlowAtOptions, 'readProjectFile'> & { readProjectFile: FlowFileReader }): LoadedFlow {
  const wanted = name ?? DEFAULT_FLOW;
  const readIn = (dir: string): FlowFileReader => (fileName) => {
    try {
      return readFileSync(join(dir, fileName), 'utf8');
    } catch {
      return null;
    }
  };
  const sources: [FlowSource, string, FlowFileReader][] = [
    ['project', '.aidev/flows', opts.readProjectFile],
    ['global', globalFlowsDir(opts.env), readIn(globalFlowsDir(opts.env))],
    ['builtin', opts.builtinDir ?? builtinFlowsDir(), readIn(opts.builtinDir ?? builtinFlowsDir())],
  ];
  for (const [source, label, read] of sources) {
    for (const fileName of flowFileNames(wanted)) {
      const text = read(fileName);
      if (text !== null) return parseNamed(wanted, join(label, fileName), text, source, opts);
    }
  }
  throw new FlowsConfigError([{ file: wanted, path: '', message: `unknown flow "${wanted}"` }]);
}
