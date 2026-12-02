/**
 * Registry and runner of the `use: builtin/<name>` gates (B-041, Q10, D-110).
 *
 * `scriptHash` of a built-in gate = sha256 over (name, version, canonical JSON of the normalized
 * `with`), so changing `with` or bumping a built-in's version changes the hash (SPEC §9 audit).
 */
import { createHash } from 'node:crypto';
import type { BuiltinGate, BuiltinRunContext } from './builtinCore.js';
import { depsChangedGate, expectFailGate, expectPassGate } from './builtinExpect.js';
import { scopeGate } from './builtinScope.js';
import { mdLinksGate, secretsGate, todoLeftGate } from './builtinText.js';
import type { GateDefinition, GateResult } from './types.js';

const ALL: BuiltinGate[] = [scopeGate, secretsGate, mdLinksGate, todoLeftGate, expectFailGate, expectPassGate, depsChangedGate];
const REGISTRY = new Map<string, BuiltinGate>(ALL.map((g) => [g.name, g]));

export const BUILTIN_PREFIX = 'builtin/';

/** Names of the available built-in gates, sorted. */
export function builtinGateNames(): string[] {
  return [...REGISTRY.keys()].sort();
}

/** `builtin/<name>` → the gate, or undefined. */
export function findBuiltinGate(use: string): BuiltinGate | undefined {
  return use.startsWith(BUILTIN_PREFIX) ? REGISTRY.get(use.slice(BUILTIN_PREFIX.length)) : undefined;
}

/**
 * Validate a `use` + `with` pair. Returns an error message (for `GatesConfigError`) or undefined.
 * Unknown `use` and invalid `with` are both configuration errors.
 */
export function validateBuiltinUse(use: string, withOptions: unknown): string | undefined {
  const gate = findBuiltinGate(use);
  if (!gate) return `unknown built-in gate "${use}" (available: ${builtinGateNames().map((n) => BUILTIN_PREFIX + n).join(', ')})`;
  const r = gate.parse(withOptions);
  return r.ok ? undefined : `invalid \`with\` for ${use}: ${r.error}`;
}

/** JSON with object keys sorted, so equal values hash equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** `scriptHash` of a built-in gate definition. Throws when `use`/`with` is invalid. */
export function hashBuiltinGate(def: Pick<GateDefinition, 'use' | 'with'>): string {
  const gate = def.use === undefined ? undefined : findBuiltinGate(def.use);
  if (!gate) throw new Error(`unknown built-in gate "${def.use ?? ''}"`);
  const parsed = gate.parse(def.with);
  if (!parsed.ok) throw new Error(parsed.error);
  return createHash('sha256').update(`builtin\0${gate.name}\0${gate.version}\0${canonicalJson(parsed.value)}`).digest('hex');
}

/** Run one built-in gate definition. Never throws for a bad definition: that is an `env_error`. */
export async function runBuiltinGate(def: GateDefinition, ctx: BuiltinRunContext): Promise<GateResult> {
  const started = Date.now();
  const gate = def.use === undefined ? undefined : findBuiltinGate(def.use);
  if (!gate) return { gate: def.name, status: 'env_error', summary: `unknown built-in gate "${def.use ?? ''}"`, findings: [] };
  const parsed = gate.parse(def.with);
  if (!parsed.ok) return { gate: def.name, status: 'env_error', summary: `invalid \`with\` for ${def.use ?? ''}: ${parsed.error}`, findings: [] };
  if (ctx.signal?.aborted) return { gate: def.name, status: 'env_error', summary: 'aborted', findings: [] };
  const scriptHash = hashBuiltinGate(def);
  const out = await gate.run(parsed.value, { ...ctx, timeoutSec: ctx.timeoutSec ?? def.timeout });
  return { gate: def.name, ...out, scriptHash, durationMs: Date.now() - started };
}
