/**
 * Gate contracts (SPEC §5, D-01, D-03). Real implementation: gates/ (M2).
 */
import type { Finding, ReviewResult } from '../types.js';
import type { DiffResult, WorkspaceHandle } from '../workspace/types.js';

/** Result of one gate, in the SPEC §5 stdout contract shape. */
export interface GateResult {
  gate: string;
  /** exit 0 → pass, 1 → fail, 2 → env_error (not counted as a fix round). */
  status: 'pass' | 'fail' | 'env_error';
  summary: string;
  findings: Finding[];
  /** Hash of the gate script/command, recorded in the audit log (SPEC §9). */
  scriptHash?: string;
  durationMs?: number;
  /** Contract v2 (B-038): numeric metrics printed by the gate (`metrics` in stdout), e.g. `{tests: 412}`. */
  metrics?: Record<string, number>;
  /** Contract v2 (B-038): `cache_key` printed by the gate. Recorded only; never used to skip a gate (D-121f). */
  cacheKey?: string;
  /** B-044: true when this is a stored `pass` replayed from the gate cache (the gate did not run). */
  cached?: true;
  /** B-044: harness-computed cache key (hex) of a gate that declares `cache_inputs`; set on hits and misses. */
  cacheInputsKey?: string;
}

/** Gate runtimes. Only `shell` goes through a shell. */
export type GateRuntime = 'shell' | 'python' | 'node' | 'binary';

/** One configured command gate, as in `.aidev/gates.yaml` (`quick` / `full`) or a skill's `extraGates`. */
export interface GateDefinition {
  name: string;
  /**
   * `shell` (default): a shell command line. `python` / `node`: path of the script file
   * (relative to the worktree). `binary`: the program to execute.
   */
  run?: string;
  /**
   * `builtin/<name>` (B-041): an in-process built-in gate instead of `run` (exactly one of the two).
   * Its options go in `with`. Not combinable with `runtime`, `args` or `retry_on_flaky`.
   */
  use?: string;
  /** Options of a `use` gate; validated by the built-in (a bad value is a config error). */
  with?: Record<string, unknown>;
  /** How `run` is executed (D-100). Default `shell` = the original behaviour. */
  runtime?: GateRuntime;
  /** Extra argv for `python` / `node` / `binary` (passed as-is, never through a shell). Not allowed with `shell`. */
  args?: string[];
  /** Seconds. */
  timeout?: number;
  retry_on_flaky?: number;
  /**
   * B-044: named gate lock (`project + lock`), held against other sessions of the same project.
   * Default: `project` for `full` gates, none for `quick` / skill gates. Ignored without a project id.
   */
  lock?: string;
  /** B-044: run concurrently with the adjacent `parallel: true` gates of the same stage. */
  parallel?: boolean;
  /**
   * B-044 (D-121f): worktree globs whose content (with the gate's definition and `scriptHash`) forms
   * the cache key; a stored `pass` with the same key is replayed instead of running the gate.
   */
  cache_inputs?: string[];
  /**
   * B-048: `edit` = a fast-feedback gate, run after each file write of an implement turn (Claude only) on the
   * written file instead of in its stage: the stage default set and the flow groups `quick` / `full` skip it;
   * a flow gate step that names it explicitly still runs it there. `timeout` ≤ 5 s.
   */
  on?: 'edit';
  /** B-048: worktree-relative globs (`gates/glob.ts`) of the files an `on: edit` gate runs for. Default: every file. */
  match?: string[];
}

/**
 * Gate stages run by the orchestrator:
 *  - plan: G_PLAN — plan non-empty and no file changed during PLANNING (D-01)
 *  - g1:   `quick` gates + integrity + skill extraGates (D-01, D-13)
 *  - g2:   `full` gates
 *  - g3:   review verdict vs `verdict.max_critical` / `verdict.max_major`
 *  - g4:   diff size vs `pre_pr.max_diff_lines`
 */
export type GateStage = 'plan' | 'g1' | 'g2' | 'g3' | 'g4';

export interface GateInitInput {
  taskId: string;
  workspace: WorkspaceHandle;
  /** Skill extraGates, appended to G1 (D-13). */
  extraGates: GateDefinition[];
  /** Aborted when the user stops the task; long-running work should cancel. */
  signal?: AbortSignal;
  /**
   * A baseline exported by `GateSession.exportBaseline()` of the task's first session (B-018).
   * When given, init must use it instead of capturing a new one, so the integrity gate still
   * compares against the task start even though the worktree has been changed since.
   */
  baseline?: string;
}

/**
 * A gate named by a flow gate step (B-051, D-123): a gates.yaml name — `quick` / `full` (the whole group;
 * `quick` includes the skill's extraGates), one gate's name, or `integrity` — or an inline built-in (D-111).
 */
export type GateRef = string | { name: string; use: string; with?: Record<string, unknown> };

export interface GateStageInput {
  taskId: string;
  /**
   * Stages g1/g2 only (B-051): run exactly these gates, in this order, instead of the stage's default set
   * (g1 = integrity + quick + extraGates, g2 = full). Absent = the stage's default set, unchanged.
   * Locks, `parallel` batches and the cache (D-125) work as for a stage; a gates.yaml `full` gate keeps its
   * default `project` lock. A name defined nowhere gives an `env_error` result for that name.
   */
  gates?: readonly GateRef[];
  /** Flow name and step id (B-051), written to the gate context as `flow` / `step`. */
  flow?: string;
  step?: string;
  /**
   * Files the flow's `repro` steps wrote (B-053), written to the gate context as `repro_files`. The expect gates use them
   * as `{{changed_tests}}` instead of the test files of the whole diff.
   */
  reproFiles?: string[];
  /** The task description, written (redacted) to the gate context file `AIDEV_CONTEXT` (B-038). */
  description?: string;
  /** 0 for the plan stage, otherwise the current IMPLEMENTING iteration (1-based). */
  iteration: number;
  workspace: WorkspaceHandle;
  /** The approved plan (stage 'plan': the plan to check). Also written to `AIDEV_CONTEXT`. */
  plan?: string;
  /** stage 'g3': the parsed review. */
  review?: ReviewResult;
  /**
   * The committed diff vs the base ref (required by 'g4'). For 'g1'/'g2' its `fileStats` become the
   * context's `changed_files`; when absent the runner computes them from git.
   */
  diff?: DiffResult;
  /** Aborted when the user stops the task; running gate processes should be killed. */
  signal?: AbortSignal;
  /**
   * Project of the task (B-027, B-044). With it, gates hold their named lock (`full` gates default to
   * `project`) so two sessions of one project never run gates of the same lock at once, and gates with
   * `cache_inputs` use the project's gate cache. Without it: no lock, no cache.
   */
  projectId?: string;
  /** Called once per lock the stage had to queue for (never when the lock was free), after it was granted. */
  onLockWait?: (wait: GateLockWait) => void;
}

/** A gate lock the stage waited for (B-027, B-044). */
export interface GateLockWait {
  /** Lock name within the project (`project` = default of the `full` gates). */
  lock: string;
  waitedMs: number;
}

/** Settings read from `.aidev/gates.yaml` that the orchestrator needs. */
export interface GateLoopSettings {
  /** `loop.max_iterations`, if configured in the repo. */
  maxIterations?: number;
}

/** Per-task gate session; holds baselines captured at task start (integrity, `.aidev/**` checksum). */
export interface GateSession {
  readonly loop: GateLoopSettings;
  /**
   * Run every gate of a stage and return one result per gate.
   * Must not throw for gate failures — report them as `fail` / `env_error`.
   * The orchestrator re-runs the whole stage at most 2 times while any result is `env_error` (D-03).
   */
  run(stage: GateStage, input: GateStageInput): Promise<GateResult[]>;
  /** B-048: whether gates.yaml has `on: edit` gates. */
  hasEditGates?(): boolean;
  /**
   * B-048: run the `on: edit` gates whose `match` covers `file` (worktree-relative) with contract v2
   * (`changed_files` = [file], stage `edit`); each cut off after its timeout (≤ 5 s) as `timeout`. No lock,
   * a small concurrency limit. Never throws; a file outside the worktree or no matching gate → [].
   */
  runOnEdit?(file: string, signal: AbortSignal, info?: GateEditInfo): Promise<EditGateResult[]>;
  /** Serialized baselines (opaque string) to persist and later pass back as `GateInitInput.baseline` (B-018). */
  exportBaseline?(): string;
  /** Release resources (temp files, child processes). Called once when the task ends, in any terminal state. */
  dispose?(): void | Promise<void>;
}

/** Result of one `on: edit` gate (B-048). `timeout`: cut off at its time limit and skipped (never a failure). */
export interface EditGateResult {
  gate: string;
  status: GateResult['status'] | 'timeout';
  summary: string;
  findings: Finding[];
  durationMs: number;
}

/** Task data of an `on: edit` run (B-048); written to the gate context like a stage run. */
export interface GateEditInfo {
  iteration?: number;
  description?: string;
  /** With it, a gate declaring `cache_inputs` may replay a cached `pass` (D-125). Never takes a lock. */
  projectId?: string;
}

export interface GateRunner {
  /** Called once per task after the worktree exists and before PLANNING. Reads gates.yaml, captures baselines. */
  init(input: GateInitInput): Promise<GateSession>;
}
