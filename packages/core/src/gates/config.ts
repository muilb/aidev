/**
 * `.aidev/gates.yaml` loading and validation (SPEC §5).
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { GateDefinition } from './types.js';

/** Path of the gate config, relative to the repository root. */
export const GATES_CONFIG_PATH = '.aidev/gates.yaml';

/** Timeout used when a gate does not set `timeout` (seconds). */
export const DEFAULT_GATE_TIMEOUT_SEC = 600;

const gateDefinitionSchema = z
  .strictObject({
    name: z.string().trim().min(1),
    run: z.string().trim().min(1),
    runtime: z.enum(['shell', 'python', 'node', 'binary']).optional(),
    args: z.array(z.string()).optional(),
    timeout: z.number().positive().optional(),
    retry_on_flaky: z.number().int().nonnegative().optional(),
  })
  .refine((g) => !(g.args !== undefined && (g.runtime ?? 'shell') === 'shell'), {
    message: '`args` requires runtime python, node or binary (a shell gate takes its arguments inside `run`)',
    path: ['args'],
  });

const gatesConfigSchema = z.strictObject({
  gates: z
    .strictObject({
      quick: z.array(gateDefinitionSchema).optional(),
      full: z.array(gateDefinitionSchema).optional(),
      verdict: z
        .strictObject({
          max_critical: z.number().int().nonnegative().optional(),
          max_major: z.number().int().nonnegative().optional(),
        })
        .optional(),
      pre_pr: z.strictObject({ max_diff_lines: z.number().int().nonnegative().optional() }).optional(),
    })
    .optional(),
  loop: z.strictObject({ max_iterations: z.number().int().positive().optional() }).optional(),
});

/** Normalized gate configuration. */
export interface GatesConfig {
  /** Whether `.aidev/gates.yaml` existed. */
  fromFile: boolean;
  quick: GateDefinition[];
  full: GateDefinition[];
  verdict: { maxCritical: number; maxMajor: number };
  /** `pre_pr.max_diff_lines`; undefined = no limit. */
  maxDiffLines?: number;
  maxIterations?: number;
}

/** Used when the repository has no gates.yaml: only the built-in gates (integrity, G3 with 0/0, no diff limit). */
export function defaultGatesConfig(): GatesConfig {
  return { fromFile: false, quick: [], full: [], verdict: { maxCritical: 0, maxMajor: 0 } };
}

export class GatesConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GatesConfigError';
  }
}

/** Parse and validate gates.yaml text. Throws GatesConfigError on invalid YAML or schema. */
export function parseGatesConfig(text: string, source = GATES_CONFIG_PATH): GatesConfig {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    throw new GatesConfigError(`${source}: invalid YAML: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (raw === null || raw === undefined) return { ...defaultGatesConfig(), fromFile: true };
  const parsed = gatesConfigSchema.safeParse(raw);
  if (!parsed.success) throw new GatesConfigError(`${source}: invalid config:\n${z.prettifyError(parsed.error)}`);
  const c = parsed.data;
  const result: GatesConfig = {
    fromFile: true,
    quick: c.gates?.quick ?? [],
    full: c.gates?.full ?? [],
    verdict: { maxCritical: c.gates?.verdict?.max_critical ?? 0, maxMajor: c.gates?.verdict?.max_major ?? 0 },
  };
  if (c.gates?.pre_pr?.max_diff_lines !== undefined) result.maxDiffLines = c.gates.pre_pr.max_diff_lines;
  if (c.loop?.max_iterations !== undefined) result.maxIterations = c.loop.max_iterations;
  return result;
}

/** Read `<cwd>/.aidev/gates.yaml`; returns the default config when the file does not exist. */
export async function loadGatesConfig(cwd: string): Promise<GatesConfig> {
  let text: string;
  try {
    text = await readFile(join(cwd, GATES_CONFIG_PATH), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return defaultGatesConfig();
    throw e;
  }
  return parseGatesConfig(text);
}
