/**
 * Gate contract v2 input (B-038, H2): a JSON context file whose path is passed in `AIDEV_CONTEXT`.
 * The file lives in a temp directory outside the worktree (so it never reaches a commit or the
 * integrity snapshot) and is removed when the gate session is disposed. Free text that came from
 * the user or an agent (description, plan, review, summaries) goes through `redactSecrets`.
 * Gates that ignore the variable (contract v1) behave exactly as before.
 */
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactSecrets } from '../providers/errors.js';
import type { ReviewResult } from '../types.js';
import type { FileStat } from '../workspace/types.js';
import type { GateResult } from './types.js';

export const GATE_CONTEXT_VERSION = 2;
export const GATE_CONTEXT_ENV = 'AIDEV_CONTEXT';

export interface GateContextResult {
  stage: string;
  gate: string;
  status: GateResult['status'];
  summary: string;
  metrics?: Record<string, number>;
}

/** The JSON written to `AIDEV_CONTEXT` (snake_case, as read by gate scripts). */
export interface GateContextV2 {
  version: typeof GATE_CONTEXT_VERSION;
  task: { id: string; description: string | null };
  /** Name of the task's flow (B-051); absent when the caller gave none. */
  flow?: string;
  /** Id of the flow step being run (B-051); the stage when the caller gave none. */
  step: string;
  stage: string;
  iteration: number;
  /** Absolute path of the worktree (the gate's cwd). */
  worktree: string;
  /** The sha the task branch started from; `git diff <base_ref>` gives the task's changes. */
  base_ref: string | null;
  changed_files: FileStat[];
  /** Files the flow's `repro` steps wrote (B-053); absent when the flow has none. `{{changed_tests}}` of the expect gates. */
  repro_files?: string[];
  plan: string | null;
  review: ReviewResult | null;
  /** Results of the stages already run in this iteration (latest attempt), in order. */
  previous_results: GateContextResult[];
}

export interface GateContextInput {
  taskId: string;
  description?: string | undefined;
  flow?: string | undefined;
  step?: string | undefined;
  stage: string;
  iteration: number;
  worktree: string;
  baseRef?: string | undefined;
  changedFiles: FileStat[];
  reproFiles?: string[] | undefined;
  plan?: string | undefined;
  review?: ReviewResult | undefined;
  previous: { stage: string; result: GateResult }[];
}

const redactOrNull = (s: string | undefined): string | null => (s === undefined ? null : redactSecrets(s));

export function buildGateContext(input: GateContextInput): GateContextV2 {
  return {
    version: GATE_CONTEXT_VERSION,
    task: { id: input.taskId, description: redactOrNull(input.description) },
    ...(input.flow !== undefined ? { flow: input.flow } : {}),
    step: input.step ?? input.stage,
    stage: input.stage,
    iteration: input.iteration,
    worktree: input.worktree,
    base_ref: input.baseRef ?? null,
    changed_files: input.changedFiles.map((f) => ({ path: redactSecrets(f.path), added: f.added, removed: f.removed })),
    ...(input.reproFiles ? { repro_files: input.reproFiles.map((p) => redactSecrets(p)) } : {}),
    plan: redactOrNull(input.plan),
    review: input.review
      ? { verdict: input.review.verdict, findings: input.review.findings.map((f) => ({ ...f, message: redactSecrets(f.message) })) }
      : null,
    previous_results: input.previous.map(({ stage, result: r }) => ({
      stage,
      gate: r.gate,
      status: r.status,
      summary: redactSecrets(r.summary),
      ...(r.metrics ? { metrics: Object.fromEntries(Object.entries(r.metrics).map(([k, v]) => [redactSecrets(k), v])) } : {}),
    })),
  };
}

/** A per-session temp directory holding the context file; `dispose()` removes it. */
export class GateContextFile {
  private dir: string | undefined;
  private current: string | undefined;
  private seq = 0;

  /** `baseDir`: where the per-session temp dir is created (default `os.tmpdir()`). */
  constructor(private readonly baseDir?: string) {}

  /**
   * Write `context` to a new file (`context-<label>-<n>.json`, never overwriting one a gate may still
   * have open — renaming over an open file fails on Windows) and return its absolute path. The
   * previous file is removed best-effort.
   */
  write(context: unknown, label = 'ctx'): string {
    this.dir ??= mkdtempSync(join(this.baseDir ?? tmpdir(), 'aidev-gate-ctx-'));
    const path = join(this.dir, `context-${label.replace(/[^A-Za-z0-9_-]/g, '_')}-${++this.seq}.json`);
    writeFileSync(path, JSON.stringify(context, null, 2), { mode: 0o600, flag: 'wx' });
    const previous = this.current;
    this.current = path;
    if (previous) {
      try {
        unlinkSync(previous);
      } catch {
        /* still open (Windows) or gone: removed with the directory on dispose */
      }
    }
    return path;
  }

  /** The directory, once something has been written (tests). */
  get directory(): string | undefined {
    return this.dir;
  }

  dispose(): void {
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
    this.dir = undefined;
    this.current = undefined;
  }
}
