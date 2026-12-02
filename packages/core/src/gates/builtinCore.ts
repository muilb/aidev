/**
 * Shared types for the built-in `use: builtin/<name>` gates (B-041, Q10, D-110).
 * Built-in gates are TypeScript functions run in-process. They receive the same input as a script
 * gate gets in `AIDEV_CONTEXT` (contract v2, D-107): the context object built by `buildGateContext`.
 */
import type { z } from 'zod';
import type { GateContextV2 } from './context.js';
import type { PythonResolver } from './runtime.js';
import type { GateResult } from './types.js';

/** What a built-in gate returns; the runner adds `gate`, `scriptHash` and `durationMs`. */
export type BuiltinOutcome = Pick<GateResult, 'status' | 'summary' | 'findings'> & Partial<Pick<GateResult, 'metrics'>>;

export interface BuiltinRunContext {
  /** The contract v2 context of this stage run (`changed_files`, `base_ref`, `worktree`, `plan`…). */
  context: GateContextV2;
  /** Environment for any process a built-in gate starts (`expect-*`). */
  env: NodeJS.ProcessEnv;
  /** The gate's own `timeout` (seconds), when configured. */
  timeoutSec?: number | undefined;
  /** Timeout used when neither the gate nor `with` sets one (seconds). */
  defaultTimeoutSec: number;
  signal?: AbortSignal | undefined;
  resolvePython?: PythonResolver | undefined;
}

/** A registered built-in gate. `parse` validates (and normalizes, applying defaults) the `with` object. */
export interface BuiltinGate {
  readonly name: string;
  /** Bump when the behaviour changes: it is part of `scriptHash`. */
  readonly version: number;
  parse(raw: unknown): { ok: true; value: unknown } | { ok: false; error: string };
  run(value: unknown, ctx: BuiltinRunContext): Promise<BuiltinOutcome> | BuiltinOutcome;
}

/** Build a BuiltinGate from a zod schema for `with` and a typed run function. */
export function defineBuiltin<S extends z.ZodType>(
  name: string,
  version: number,
  schema: S,
  run: (value: z.output<S>, ctx: BuiltinRunContext) => Promise<BuiltinOutcome> | BuiltinOutcome,
): BuiltinGate {
  return {
    name,
    version,
    parse(raw) {
      const r = schema.safeParse(raw ?? {});
      return r.success ? { ok: true, value: r.data } : { ok: false, error: r.error.issues.map((i) => `${i.path.join('.') || 'with'}: ${i.message}`).join('; ') };
    },
    run: (value, ctx) => run(value as z.output<S>, ctx),
  };
}

/** Paths of `changed_files` in `/` form. */
export function changedPaths(ctx: BuiltinRunContext): string[] {
  return ctx.context.changed_files.map((f) => f.path.replace(/\\/g, '/'));
}
