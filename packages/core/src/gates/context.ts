/**
 * Gate contract v2 input (B-038, H2): a JSON context file whose path is passed in `AIDEV_CONTEXT`.
 * The file lives in a temp directory outside the worktree (so it never reaches a commit or the
 * integrity snapshot) and is removed when the gate session is disposed. Free text that came from
 * the user or an agent (description, plan, review, summaries) goes through `redactSecrets`.
 * Gates that ignore the variable (contract v1) behave exactly as before.
 */
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
  /** Same as `stage` until flows exist (B-051). */
  step: string;
  stage: string;
  iteration: number;
  /** Absolute path of the worktree (the gate's cwd). */
  worktree: string;
  /** The sha the task branch started from; `git diff <base_ref>` gives the task's changes. */
  base_ref: string | null;
  changed_files: FileStat[];
  plan: string | null;
  review: ReviewResult | null;
  /** Results of the stages already run in this iteration (latest attempt), in order. */
  previous_results: GateContextResult[];
}

export interface GateContextInput {
  taskId: string;
  description?: string | undefined;
  stage: string;
  iteration: number;
  worktree: string;
  baseRef?: string | undefined;
  changedFiles: FileStat[];
  plan?: string | undefined;
  review?: ReviewResult | undefined;
  previous: { stage: string; result: GateResult }[];
}

const redactOrNull = (s: string | undefined): string | null => (s === undefined ? null : redactSecrets(s));

export function buildGateContext(input: GateContextInput): GateContextV2 {
  return {
    version: GATE_CONTEXT_VERSION,
    task: { id: input.taskId, description: redactOrNull(input.description) },
    step: input.stage,
    stage: input.stage,
    iteration: input.iteration,
    worktree: input.worktree,
    base_ref: input.baseRef ?? null,
    changed_files: input.changedFiles.map((f) => ({ path: f.path, added: f.added, removed: f.removed })),
    plan: redactOrNull(input.plan),
    review: input.review
      ? { verdict: input.review.verdict, findings: input.review.findings.map((f) => ({ ...f, message: redactSecrets(f.message) })) }
      : null,
    previous_results: input.previous.map(({ stage, result: r }) => ({
      stage,
      gate: r.gate,
      status: r.status,
      summary: redactSecrets(r.summary),
      ...(r.metrics ? { metrics: r.metrics } : {}),
    })),
  };
}

/** A per-session temp directory holding the context file; `dispose()` removes it. */
export class GateContextFile {
  private dir: string | undefined;

  /** Write `context` (atomically: temp file + rename) and return its absolute path. */
  write(context: unknown): string {
    this.dir ??= mkdtempSync(join(tmpdir(), 'aidev-gate-ctx-'));
    const path = join(this.dir, 'context.json');
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(context, null, 2), { mode: 0o600 });
    renameSync(tmp, path);
    return path;
  }

  /** The directory, once something has been written (tests). */
  get directory(): string | undefined {
    return this.dir;
  }

  dispose(): void {
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
    this.dir = undefined;
  }
}
