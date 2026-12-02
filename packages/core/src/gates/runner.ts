/**
 * Real GateRunner (SPEC §5, D-01): reads `.aidev/gates.yaml` from the worktree at task start,
 * captures the integrity baseline, then runs the gates of each stage.
 */
import { DEFAULT_GATE_TIMEOUT_SEC, EDIT_GATE_TIMEOUT_SEC, GATES_CONFIG_PATH, loadGatesConfig, type GatesConfig } from './config.js';
import { diffSizeGate, planGate, verdictGate } from './builtin.js';
import { captureIntegrityBaseline, runIntegrityGate, INTEGRITY_GATE, type IntegrityBaseline } from './integrity.js';
import { abortedResult, defaultGateEnv, hashGateCommand, referencedScripts, runScriptGate } from './scriptGate.js';
import { availableParallelism } from 'node:os';
import { gateCache, gateCacheKey, type GateResultCache } from './cache.js';
import type { PythonResolver } from './runtime.js';
import { snapshotChecksum, snapshotWorktree } from './snapshot.js';
import { GATE_CONTEXT_ENV, GateContextFile, buildGateContext, type GateContextV2 } from './context.js';
import { runBuiltinGate } from './builtinGates.js';
import { diffFileStats } from '../workspace/gitWorkspace.js';
import { LockAbortedError, PROJECT_LOCK, acquireGateLocks, gateLocks, type HeldGateLock, type KeyedMutex } from './locks.js';
import { isAbsolute } from 'node:path';
import { matchesAny } from './glob.js';
import type { FileStat, WorkspaceHandle } from '../workspace/types.js';
import type {
  EditGateResult,
  GateDefinition,
  GateEditInfo,
  GateInitInput,
  GateLoopSettings,
  GateRef,
  GateResult,
  GateRunner,
  GateSession,
  GateStage,
  GateStageInput,
} from './types.js';

export interface ScriptGateRunnerOptions {
  /** Timeout for gates without `timeout` (seconds). Default 600. */
  defaultTimeoutSec?: number;
  /**
   * Base environment for gate processes, used as given (not scrubbed).
   * Default: `process.env` minus SCRUBBED_ENV_VARS (API keys, GitHub tokens).
   */
  env?: NodeJS.ProcessEnv;
  /** Override how `runtime: python` gates find Python (tests; default uv → python3 → py). */
  resolvePython?: PythonResolver;
  /** Parent directory of the `AIDEV_CONTEXT` temp dir (default `os.tmpdir()`); must be outside the worktree. */
  contextDir?: string;
  /** Gate locks (B-027); default the process-wide `gateLocks`. Tests inject their own. */
  locks?: KeyedMutex;
  /** Gate result cache (B-044); default the process-wide `gateCache`. Tests inject their own. */
  cache?: GateResultCache;
  /** Max gates of one `parallel` batch running at once (B-044). Default min(4, CPU count). */
  maxParallel?: number;
}

/** Which gates.yaml group a gate belongs to: `full` gates default to the `project` lock (D-125). */
type GateKind = 'quick' | 'full';

/** Default concurrency of a `parallel: true` batch. */
export function defaultMaxParallel(): number {
  return Math.max(1, Math.min(4, availableParallelism()));
}

/**
 * Split a stage's gates into batches run one after another, in declaration order (B-044): each
 * maximal run of adjacent `parallel: true` gates is one concurrent batch; every other gate is a batch
 * of its own. Returns indices into `defs`.
 */
export function gateBatches(defs: readonly GateDefinition[]): number[][] {
  const batches: number[][] = [];
  defs.forEach((d, i) => {
    const last = batches.at(-1);
    if (d.parallel === true && last !== undefined && defs[last[0]!]!.parallel === true) last.push(i);
    else batches.push([i]);
  });
  return batches;
}

/** Run `fn` over `items` with at most `limit` calls in flight. `fn` must not throw. */
async function runPool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
}

export class ScriptGateRunner implements GateRunner {
  constructor(private readonly options: ScriptGateRunnerOptions = {}) {}

  /** Reads gates.yaml (throws GatesConfigError when invalid) and captures the baselines. Throws if aborted. */
  async init(input: GateInitInput): Promise<ScriptGateSession> {
    input.signal?.throwIfAborted();
    const cwd = input.workspace.cwd;
    const config = await loadGatesConfig(cwd);
    let baseline: IntegrityBaseline;
    if (input.baseline !== undefined) {
      // Re-init of an existing task (B-018): keep the task-start baseline, never re-capture it.
      baseline = parseIntegrityBaseline(input.baseline);
    } else {
      const defs = [...config.quick, ...config.full, ...input.extraGates];
      const protectedFiles = [...new Set(defs.flatMap((d) => referencedScripts(d, cwd)))].sort();
      baseline = await captureIntegrityBaseline(cwd, { protectedFiles, ...(input.signal ? { signal: input.signal } : {}) });
    }
    return new ScriptGateSession(config, baseline, input.extraGates, this.options, { taskId: input.taskId, workspace: input.workspace });
  }
}

const BASELINE_FORMAT = 1;

/** JSON form of an IntegrityBaseline (Maps as entry arrays; a missing script is `null`). */
interface SerializedBaseline {
  v: typeof BASELINE_FORMAT;
  files: [string, string][];
  tests: [string, { hash: string; tests: number; skips: number }][];
  manifests: [string, { hash: string; sections: [string, string][] }][];
  scripts: [string, string | null][];
  aidev: [string, string][];
  aidevChecksum: string;
}

export function serializeIntegrityBaseline(b: IntegrityBaseline): string {
  const data: SerializedBaseline = {
    v: BASELINE_FORMAT,
    files: [...b.files],
    tests: [...b.tests],
    manifests: [...b.manifests].map(([path, m]) => [path, { hash: m.hash, sections: [...m.sections] }]),
    scripts: [...b.scripts].map(([path, hash]) => [path, hash ?? null]),
    aidev: [...b.aidev],
    aidevChecksum: b.aidevChecksum,
  };
  return JSON.stringify(data);
}

/** Inverse of serializeIntegrityBaseline. Throws on an unknown format or a `.aidev/**` checksum that does not match. */
export function parseIntegrityBaseline(text: string): IntegrityBaseline {
  const d = JSON.parse(text) as SerializedBaseline;
  if (d?.v !== BASELINE_FORMAT) throw new Error(`unsupported gate baseline format: ${String(d?.v)}`);
  const baseline: IntegrityBaseline = {
    files: new Map(d.files),
    tests: new Map(d.tests),
    manifests: new Map(d.manifests.map(([path, m]) => [path, { hash: m.hash, sections: new Map(m.sections) }])),
    scripts: new Map(d.scripts.map(([path, hash]) => [path, hash ?? undefined])),
    aidev: new Map(d.aidev),
    aidevChecksum: d.aidevChecksum,
  };
  if (snapshotChecksum(baseline.aidev) !== baseline.aidevChecksum) throw new Error('gate baseline is corrupt: .aidev checksum mismatch');
  return baseline;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Not an `on: edit` gate: part of the stage default sets and the flow groups `quick` / `full` (B-048). */
const stageGate = (d: GateDefinition): boolean => d.on !== 'edit';

/** At most this many `on: edit` gates of one edit run at once (B-048). */
const EDIT_GATE_CONCURRENCY = 2;

/** Normalise a written path to worktree-relative `/` form; undefined when it is outside the worktree. */
function editPath(file: string): string | undefined {
  const p = file.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (!p || isAbsolute(p) || /^[A-Za-z]:\//.test(p) || p === '..' || p.startsWith('../')) return undefined;
  return p;
}

export class ScriptGateSession implements GateSession {
  readonly loop: GateLoopSettings;
  /** Aborted by dispose(): kills running gate processes and prevents new ones. */
  private readonly disposed = new AbortController();
  /** Temp dir (outside the worktree) holding the `AIDEV_CONTEXT` file; removed by dispose(). */
  private readonly contextFile: GateContextFile;
  /**
   * Latest results per gate step of the current iteration (latest attempt), for the context's `previous_results`.
   * Keyed by the flow step id (B-052: two steps of one stage do not overwrite each other), else by the stage.
   */
  private history: { iteration: number; stages: { key: string; stage: GateStage; results: GateResult[] }[] } = { iteration: -1, stages: [] };

  constructor(
    readonly config: GatesConfig,
    private readonly baseline: IntegrityBaseline,
    private readonly extraGates: GateDefinition[],
    private readonly options: ScriptGateRunnerOptions = {},
    /** Task and worktree, needed by `runOnEdit` (B-048); without them it runs nothing. */
    private readonly task?: { taskId: string; workspace: WorkspaceHandle },
  ) {
    this.contextFile = new GateContextFile(options.contextDir);
    this.loop = config.maxIterations !== undefined ? { maxIterations: config.maxIterations } : {};
  }

  async run(stage: GateStage, input: GateStageInput): Promise<GateResult[]> {
    const results = await this.runStage(stage, input);
    if (this.history.iteration !== input.iteration) this.history = { iteration: input.iteration, stages: [] };
    const key = input.step ?? stage;
    this.history.stages = [...this.history.stages.filter((s) => s.key !== key), { key, stage, results }];
    return results;
  }

  private async runStage(stage: GateStage, input: GateStageInput): Promise<GateResult[]> {
    const signal = input.signal ? AbortSignal.any([input.signal, this.disposed.signal]) : this.disposed.signal;
    const cwd = input.workspace.cwd;
    const guard = async (gate: string, fn: () => Promise<GateResult> | GateResult): Promise<GateResult> => {
      if (signal.aborted) return abortedResult(gate);
      try {
        return await fn();
      } catch (e) {
        if (signal.aborted) return abortedResult(gate);
        return { gate, status: 'env_error', summary: `gate crashed: ${errorMessage(e)}`, findings: [] };
      }
    };
    const scripts = async (defs: GateDefinition[], results: GateResult[], kind: GateKind | ReadonlyMap<GateDefinition, GateKind>) => {
      const kindOf = (d: GateDefinition): GateKind => (typeof kind === 'string' ? kind : kind.get(d) ?? 'quick');
      if (defs.length === 0) return results;
      // B-044: named locks (D-122 default `project` for full gates), taken once per stage run.
      const projectId = input.projectId;
      const lockOf = (d: GateDefinition): string | undefined => (projectId === undefined ? undefined : d.lock ?? (kindOf(d) === 'full' ? PROJECT_LOCK : undefined));
      const users = new Map<string, number>();
      for (const d of defs) {
        const l = lockOf(d);
        if (l !== undefined) users.set(l, (users.get(l) ?? 0) + 1);
      }
      let held = new Map<string, HeldGateLock>();
      if (projectId !== undefined && users.size > 0) {
        try {
          held = await acquireGateLocks(this.options.locks ?? gateLocks, projectId, users.keys(), signal);
        } catch (e) {
          if (e instanceof LockAbortedError) return [...results, ...defs.map((d) => abortedResult(d.name))];
          throw e;
        }
        for (const [lock, h] of held) if (h.waitedMs !== undefined) input.onLockWait?.({ lock, waitedMs: h.waitedMs });
      }
      // A lock is released as soon as the last gate of this stage that uses it has finished.
      const finished = (d: GateDefinition) => {
        const l = lockOf(d);
        if (l === undefined) return;
        const left = (users.get(l) ?? 1) - 1;
        users.set(l, left);
        if (left === 0) held.get(l)?.release();
      };
      try {
        // The context is an extra (contract v2): failing to write it (EACCES, disk full…) must not turn
        // the gates into env_error. They run without AIDEV_CONTEXT and the summary carries a warning.
        // Built-in gates (`use`) read the context object directly and need no file.
        let context: GateContextV2 | undefined;
        let contextPath: string | undefined;
        let warning: string | undefined;
        try {
          context = await this.buildContext(stage, input, signal);
          if (defs.some((d) => d.use === undefined)) contextPath = this.contextFile.write(context, stage);
        } catch (e) {
          warning = `AIDEV_CONTEXT not set: ${errorMessage(e)}`;
        }
        const out: GateResult[] = new Array<GateResult>(defs.length);
        const runOne = async (i: number) => {
          const def = defs[i]!;
          try {
            if (signal.aborted) {
              out[i] = abortedResult(def.name);
              return;
            }
            const r = await this.runGate(def, stage, input, context, contextPath, signal);
            out[i] = warning && r.summary !== 'aborted' && !r.cached ? { ...r, summary: `${r.summary} [warning: ${warning}]` } : r;
          } finally {
            finished(def);
          }
        };
        for (const batch of gateBatches(defs)) {
          if (batch.length === 1) await runOne(batch[0]!);
          else await runPool(batch, this.options.maxParallel ?? defaultMaxParallel(), runOne);
        }
        return [...results, ...out];
      } finally {
        for (const h of held.values()) h.release(); // idempotent
      }
    };
    // B-051: a flow gate step with its own gate list. Integrity (in-process, no lock) runs first; the
    // script/built-in gates then run as one lock/batch/cache unit; results keep the list order.
    if (input.gates !== undefined && (stage === 'g1' || stage === 'g2')) {
      const list = this.resolveGateList(input.gates);
      const integrity = list.slots.includes('integrity') ? await guard(INTEGRITY_GATE, () => runIntegrityGate(cwd, this.baseline, { signal })) : undefined;
      const ran = await scripts(list.defs, [], list.kinds);
      let next = 0;
      return list.slots.map((slot) => (slot === 'integrity' ? integrity! : slot === 'def' ? ran[next++]! : slot));
    }
    switch (stage) {
      case 'plan':
        return [await guard('plan', async () => planGate(input.plan, this.baseline.files, await snapshotWorktree(cwd, { signal })))];
      case 'g1':
        return scripts(
          [...this.config.quick.filter(stageGate), ...this.extraGates],
          [await guard(INTEGRITY_GATE, () => runIntegrityGate(cwd, this.baseline, { signal }))],
          'quick',
        );
      case 'g2':
        return scripts(this.config.full.filter(stageGate), [], 'full');
      case 'g3':
        return [await guard('verdict', () => verdictGate(input.review, this.config.verdict))];
      case 'g4':
        return [await guard('diff-size', () => diffSizeGate(input.diff, this.config.maxDiffLines))];
    }
  }

  /**
   * Resolve a flow step's gate list (B-051) in order: `integrity`; the groups `quick` (+ skill extraGates)
   * and `full`; a single gate by name (quick, then skill, then full); an inline built-in. The group names
   * win over a gate of the same name; a gate named twice runs once; an unknown name becomes an
   * `env_error` result in its slot (the flow cannot be checked against gates.yaml when it is loaded).
   */
  private resolveGateList(refs: readonly GateRef[]): { slots: ('integrity' | 'def' | GateResult)[]; defs: GateDefinition[]; kinds: Map<GateDefinition, GateKind> } {
    const slots: ('integrity' | 'def' | GateResult)[] = [];
    const defs: GateDefinition[] = [];
    const kinds = new Map<GateDefinition, GateKind>();
    const seen = new Set<string>();
    const add = (def: GateDefinition, kind: GateKind) => {
      if (seen.has(def.name)) return;
      seen.add(def.name);
      defs.push(def);
      kinds.set(def, kind);
      slots.push('def');
    };
    const quick = [...this.config.quick, ...this.extraGates];
    for (const ref of refs) {
      if (typeof ref !== 'string') add({ name: ref.name, use: ref.use, ...(ref.with !== undefined ? { with: ref.with } : {}) }, 'quick');
      else if (ref === INTEGRITY_GATE) {
        if (!seen.has(ref)) slots.push('integrity');
        seen.add(ref);
      } else if (ref === 'quick') quick.filter(stageGate).forEach((d) => add(d, 'quick'));
      else if (ref === 'full') this.config.full.filter(stageGate).forEach((d) => add(d, 'full'));
      else {
        const q = quick.find((d) => d.name === ref);
        const f = q ? undefined : this.config.full.find((d) => d.name === ref);
        if (q) add(q, 'quick');
        else if (f) add(f, 'full');
        else if (!seen.has(ref)) {
          seen.add(ref);
          slots.push({ gate: ref, status: 'env_error', summary: `gate "${ref}" is not defined in ${GATES_CONFIG_PATH} (quick/full) or the skill's extraGates`, findings: [] });
        }
      }
    }
    return { slots, defs, kinds };
  }

  exportBaseline(): string {
    return serializeIntegrityBaseline(this.baseline);
  }

  /** Kill any running gate processes and delete the context file; later runs report `aborted`. */
  dispose(): void {
    this.disposed.abort();
    this.contextFile.dispose();
    for (const f of this.editContextFiles) f.dispose();
    this.editContextFiles.clear();
  }

  /** Context files of `runOnEdit` calls still running (one temp dir per call: calls may overlap). */
  private readonly editContextFiles = new Set<GateContextFile>();

  private editGates(): { def: GateDefinition; kind: GateKind }[] {
    return [
      ...this.config.quick.filter((d) => d.on === 'edit').map((def) => ({ def, kind: 'quick' as const })),
      ...this.config.full.filter((d) => d.on === 'edit').map((def) => ({ def, kind: 'full' as const })),
    ];
  }

  hasEditGates(): boolean {
    return this.editGates().length > 0;
  }

  /**
   * B-048: run the `on: edit` gates matching `file` (contract v2 with `changed_files` = [file], stage `edit`).
   * Each gate is cut off after min(its `timeout`, 5 s) and reported as `timeout`; no lock (D-125); a gate
   * with `cache_inputs` may replay a cached `pass` when a project id is given. Never throws.
   */
  async runOnEdit(file: string, signal: AbortSignal, info: GateEditInfo = {}): Promise<EditGateResult[]> {
    const path = editPath(file);
    if (!this.task || path === undefined || signal.aborted || this.disposed.signal.aborted) return [];
    const gates = this.editGates().filter(({ def }) => def.match === undefined || matchesAny(def.match, path));
    if (gates.length === 0) return [];
    const { taskId, workspace } = this.task;
    const callSignal = AbortSignal.any([signal, this.disposed.signal]);
    const input: GateStageInput = {
      taskId,
      iteration: info.iteration ?? 0,
      workspace,
      ...(info.description !== undefined ? { description: info.description } : {}),
      ...(info.projectId !== undefined ? { projectId: info.projectId } : {}),
    };
    const context = buildGateContext({
      taskId,
      description: info.description,
      stage: 'edit',
      iteration: input.iteration,
      worktree: workspace.cwd,
      baseRef: workspace.baseRef,
      changedFiles: [{ path, added: 0, removed: 0 }],
      previous: [],
    });
    const ctxFile = new GateContextFile(this.options.contextDir);
    this.editContextFiles.add(ctxFile);
    let contextPath: string | undefined;
    try {
      if (gates.some(({ def }) => def.use === undefined)) {
        try {
          contextPath = ctxFile.write(context, 'edit');
        } catch {
          // As for a stage (D-107): the gate still runs, just without AIDEV_CONTEXT.
        }
      }
      const out = new Array<EditGateResult>(gates.length);
      await runPool(
        gates.map((_, i) => i),
        Math.min(EDIT_GATE_CONCURRENCY, this.options.maxParallel ?? defaultMaxParallel()),
        async (i) => {
          out[i] = await this.runEditGate(gates[i]!.def, input, context, contextPath, callSignal);
        },
      );
      return out;
    } finally {
      ctxFile.dispose();
      this.editContextFiles.delete(ctxFile);
    }
  }

  /** One `on: edit` gate under its hard time limit; a limit hit is `timeout`, a crash `env_error`. */
  private async runEditGate(def: GateDefinition, input: GateStageInput, context: GateContextV2, contextPath: string | undefined, signal: AbortSignal): Promise<EditGateResult> {
    const started = Date.now();
    const limitSec = Math.min(def.timeout ?? EDIT_GATE_TIMEOUT_SEC, EDIT_GATE_TIMEOUT_SEC);
    const timer = new AbortController();
    let handle: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      handle = setTimeout(() => {
        timer.abort(new Error('edit gate timeout'));
        resolve('timeout');
      }, limitSec * 1000);
    });
    // The gate's own timeout is set past the hard limit, so a slow gate ends here as `timeout`, never as `fail`.
    const runDef: GateDefinition = { ...def, timeout: limitSec + 1 };
    const gateSignal = AbortSignal.any([signal, timer.signal]);
    try {
      const r = await Promise.race([
        this.runGate(runDef, 'edit', input, context, contextPath, gateSignal).catch(
          (e: unknown): GateResult => ({ gate: def.name, status: 'env_error', summary: `gate crashed: ${errorMessage(e)}`, findings: [] }),
        ),
        timedOut,
      ]);
      const durationMs = Date.now() - started;
      if (r === 'timeout' || timer.signal.aborted) return { gate: def.name, status: 'timeout', summary: `skipped: exceeded ${limitSec}s`, findings: [], durationMs };
      return { gate: def.name, status: r.status, summary: r.summary, findings: r.findings, durationMs };
    } finally {
      clearTimeout(handle);
      timer.abort(); // stop whatever is still running (no-op when finished)
    }
  }

  /** Build the contract v2 context for this stage run (B-038). */
  private async buildContext(stage: GateStage, input: GateStageInput, signal: AbortSignal): Promise<GateContextV2> {
    const { cwd, baseRef } = input.workspace;
    let changedFiles: FileStat[] | undefined = input.diff?.fileStats;
    if (!changedFiles) {
      try {
        changedFiles = await diffFileStats(cwd, baseRef, { signal });
      } catch {
        // Not a git worktree / unknown base: a v1 gate must still run, so degrade to the file list only.
        changedFiles = (input.diff?.files ?? []).map((path) => ({ path, added: 0, removed: 0 }));
      }
    }
    // Checked after the await: never recreate the temp dir once dispose() has removed it.
    signal.throwIfAborted();
    const key = input.step ?? stage;
    const previous = this.history.iteration === input.iteration ? this.history.stages.filter((s) => s.key !== key) : [];
    return buildGateContext({
      taskId: input.taskId,
      description: input.description,
      flow: input.flow,
      step: input.step,
      stage,
      iteration: input.iteration,
      worktree: cwd,
      baseRef,
      changedFiles,
      reproFiles: input.reproFiles,
      plan: input.plan,
      review: input.review,
      previous: previous.flatMap((s) => s.results.map((result) => ({ stage: s.stage, result }))),
    });
  }

  private gateEnv(stage: GateStage | 'edit', input: GateStageInput, contextPath?: string): NodeJS.ProcessEnv {
    return {
      ...(this.options.env ?? defaultGateEnv()),
      AIDEV_TASK_ID: input.taskId,
      AIDEV_ITERATION: String(input.iteration),
      AIDEV_STAGE: stage,
      ...(contextPath !== undefined ? { [GATE_CONTEXT_ENV]: contextPath } : {}),
    };
  }

  /**
   * Run one gate definition. With `cache_inputs`, a project id and a stage context (B-044, D-121f):
   * compute the cache key (inputs + definition + base_ref + changed_files) first and replay a stored
   * `pass` instead of running; store the new result when it passes. `plan`/`review` are not in the key.
   */
  private async runGate(def: GateDefinition, stage: GateStage | 'edit', input: GateStageInput, context: GateContextV2 | undefined, contextPath: string | undefined, signal: AbortSignal): Promise<GateResult> {
    const run = () => (def.use !== undefined ? this.builtin(def, stage, input, context, signal) : this.script(def, stage, input, contextPath, signal));
    const projectId = input.projectId;
    // No context (it failed to build) → no cache: the key must cover base_ref + changed_files.
    if (def.cache_inputs === undefined || projectId === undefined || context === undefined) return run();
    const started = Date.now();
    let key: string;
    try {
      key = await gateCacheKey(def, hashGateCommand(def, input.workspace.cwd), input.workspace.cwd, context, signal);
    } catch {
      // Unreadable inputs or a bad definition: never skip a gate on doubt, just run it uncached.
      return signal.aborted ? abortedResult(def.name) : run();
    }
    const cache = this.options.cache ?? gateCache;
    const hit = cache.get(projectId, key);
    if (hit) return { ...hit, cached: true, cacheInputsKey: key, durationMs: Date.now() - started };
    const result: GateResult = { ...(await run()), cacheInputsKey: key };
    cache.set(projectId, key, result); // only `pass` is stored
    return result;
  }

  /** Run a `use: builtin/…` gate in-process on the stage context (B-041). */
  private async builtin(def: GateDefinition, stage: GateStage | 'edit', input: GateStageInput, context: GateContextV2 | undefined, signal: AbortSignal): Promise<GateResult> {
    if (!context) return { gate: def.name, status: 'env_error', summary: 'could not build the gate context for a built-in gate', findings: [] };
    try {
      return await runBuiltinGate(def, {
        context,
        env: { ...this.gateEnv(stage, input), AIDEV_GATE: def.name },
        defaultTimeoutSec: this.options.defaultTimeoutSec ?? DEFAULT_GATE_TIMEOUT_SEC,
        signal,
        resolvePython: this.options.resolvePython,
      });
    } catch (e) {
      if (signal.aborted) return abortedResult(def.name);
      return { gate: def.name, status: 'env_error', summary: `gate crashed: ${errorMessage(e)}`, findings: [] };
    }
  }

  private script(def: GateDefinition, stage: GateStage | 'edit', input: GateStageInput, contextPath: string | undefined, signal: AbortSignal): Promise<GateResult> {
    const env = this.gateEnv(stage, input, contextPath);
    return runScriptGate(def, {
      cwd: input.workspace.cwd,
      env,
      defaultTimeoutSec: this.options.defaultTimeoutSec ?? DEFAULT_GATE_TIMEOUT_SEC,
      signal,
      ...(this.options.resolvePython ? { resolvePython: this.options.resolvePython } : {}),
    }).catch((e: unknown) => ({ gate: def.name, status: 'env_error' as const, summary: `gate crashed: ${errorMessage(e)}`, findings: [] }));
  }
}
