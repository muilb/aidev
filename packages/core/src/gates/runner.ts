/**
 * Real GateRunner (SPEC §5, D-01): reads `.aidev/gates.yaml` from the worktree at task start,
 * captures the integrity baseline, then runs the gates of each stage.
 */
import { DEFAULT_GATE_TIMEOUT_SEC, loadGatesConfig, type GatesConfig } from './config.js';
import { diffSizeGate, planGate, verdictGate } from './builtin.js';
import { captureIntegrityBaseline, runIntegrityGate, INTEGRITY_GATE, type IntegrityBaseline } from './integrity.js';
import { abortedResult, defaultGateEnv, referencedScripts, runScriptGate } from './scriptGate.js';
import type { PythonResolver } from './runtime.js';
import { snapshotChecksum, snapshotWorktree } from './snapshot.js';
import { GATE_CONTEXT_ENV, GateContextFile, buildGateContext, type GateContextV2 } from './context.js';
import { runBuiltinGate } from './builtinGates.js';
import { diffFileStats } from '../workspace/gitWorkspace.js';
import { LockAbortedError, PROJECT_LOCK, gateLockKey, gateLocks, type KeyedMutex, type LockRelease } from './locks.js';
import type { FileStat } from '../workspace/types.js';
import type {
  GateDefinition,
  GateInitInput,
  GateLoopSettings,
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
    return new ScriptGateSession(config, baseline, input.extraGates, this.options);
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

export class ScriptGateSession implements GateSession {
  readonly loop: GateLoopSettings;
  /** Aborted by dispose(): kills running gate processes and prevents new ones. */
  private readonly disposed = new AbortController();
  /** Temp dir (outside the worktree) holding the `AIDEV_CONTEXT` file; removed by dispose(). */
  private readonly contextFile: GateContextFile;
  /** Latest results per stage of the current iteration, for the context's `previous_results`. */
  private history: { iteration: number; stages: { stage: GateStage; results: GateResult[] }[] } = { iteration: -1, stages: [] };

  constructor(
    readonly config: GatesConfig,
    private readonly baseline: IntegrityBaseline,
    private readonly extraGates: GateDefinition[],
    private readonly options: ScriptGateRunnerOptions = {},
  ) {
    this.contextFile = new GateContextFile(options.contextDir);
    this.loop = config.maxIterations !== undefined ? { maxIterations: config.maxIterations } : {};
  }

  async run(stage: GateStage, input: GateStageInput): Promise<GateResult[]> {
    const results = await this.runStage(stage, input);
    if (this.history.iteration !== input.iteration) this.history = { iteration: input.iteration, stages: [] };
    this.history.stages = [...this.history.stages.filter((s) => s.stage !== stage), { stage, results }];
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
    const scripts = async (defs: GateDefinition[], results: GateResult[]) => {
      if (defs.length === 0) return results;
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
      for (const def of defs) {
        if (signal.aborted) {
          results.push(abortedResult(def.name));
          continue;
        }
        const r = def.use !== undefined ? await this.builtin(def, stage, input, context, signal) : await this.script(def, stage, input, contextPath, signal);
        results.push(warning && r.summary !== 'aborted' ? { ...r, summary: `${r.summary} [warning: ${warning}]` } : r);
      }
      return results;
    };
    switch (stage) {
      case 'plan':
        return [await guard('plan', async () => planGate(input.plan, this.baseline.files, await snapshotWorktree(cwd, { signal })))];
      case 'g1':
        return scripts(
          [...this.config.quick, ...this.extraGates],
          [await guard(INTEGRITY_GATE, () => runIntegrityGate(cwd, this.baseline, { signal }))],
        );
      case 'g2':
        return this.fullGates(input, signal, () => scripts(this.config.full, []));
      case 'g3':
        return [await guard('verdict', () => verdictGate(input.review, this.config.verdict))];
      case 'g4':
        return [await guard('diff-size', () => diffSizeGate(input.diff, this.config.maxDiffLines))];
    }
  }

  /**
   * B-027: the `full` gates of one project run one session at a time (FIFO). The lock covers the
   * whole stage and is always released; aborting while queued reports every full gate as `aborted`.
   */
  private async fullGates(input: GateStageInput, signal: AbortSignal, run: () => Promise<GateResult[]>): Promise<GateResult[]> {
    if (input.projectId === undefined || this.config.full.length === 0) return run();
    const locks = this.options.locks ?? gateLocks;
    const key = gateLockKey(input.projectId, PROJECT_LOCK);
    const queued = locks.isHeld(key);
    const started = Date.now();
    let release: LockRelease;
    try {
      release = await locks.acquire(key, signal);
    } catch (e) {
      if (e instanceof LockAbortedError) return this.config.full.map((d) => abortedResult(d.name));
      throw e;
    }
    try {
      if (queued) input.onLockWait?.({ lock: PROJECT_LOCK, waitedMs: Date.now() - started });
      return await run();
    } finally {
      release();
    }
  }

  exportBaseline(): string {
    return serializeIntegrityBaseline(this.baseline);
  }

  /** Kill any running gate processes and delete the context file; later runs report `aborted`. */
  dispose(): void {
    this.disposed.abort();
    this.contextFile.dispose();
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
    const previous = this.history.iteration === input.iteration ? this.history.stages.filter((s) => s.stage !== stage) : [];
    return buildGateContext({
      taskId: input.taskId,
      description: input.description,
      stage,
      iteration: input.iteration,
      worktree: cwd,
      baseRef,
      changedFiles,
      plan: input.plan,
      review: input.review,
      previous: previous.flatMap((s) => s.results.map((result) => ({ stage: s.stage, result }))),
    });
  }

  private gateEnv(stage: GateStage, input: GateStageInput, contextPath?: string): NodeJS.ProcessEnv {
    return {
      ...(this.options.env ?? defaultGateEnv()),
      AIDEV_TASK_ID: input.taskId,
      AIDEV_ITERATION: String(input.iteration),
      AIDEV_STAGE: stage,
      ...(contextPath !== undefined ? { [GATE_CONTEXT_ENV]: contextPath } : {}),
    };
  }

  /** Run a `use: builtin/…` gate in-process on the stage context (B-041). */
  private async builtin(def: GateDefinition, stage: GateStage, input: GateStageInput, context: GateContextV2 | undefined, signal: AbortSignal): Promise<GateResult> {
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

  private script(def: GateDefinition, stage: GateStage, input: GateStageInput, contextPath: string | undefined, signal: AbortSignal): Promise<GateResult> {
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
