/**
 * Gate result cache (B-044, D-121f). A gate that declares `cache_inputs: [glob]` gets a key computed
 * by the harness before it runs:
 *
 *   sha256("aidev-gate-cache\0v1", name, runtime, run, args, use, canonical `with`, scriptHash,
 *          the `cache_inputs` globs, the stage context's `base_ref` and `changed_files`
 *          (path + added + removed, sorted by path), then for every worktree file matching one of
 *          the globs — sorted by path — `path\0<content hash>`)
 *
 * The context part keeps a hit from crossing tasks / iterations whose diff differs even though the
 * input files are identical (built-ins such as `scope` or `secrets` read `changed_files`). Without
 * a context the gate is never cached. `plan` and `review` are NOT part of the key: a script gate that
 * reads them from `AIDEV_CONTEXT` must not declare `cache_inputs`.
 *
 * A stored `pass` with the same key in the same project is replayed (`cached: true`) instead of
 * running the gate. Only `pass` is stored: `fail` / `env_error` always run again. The `cache_key`
 * a gate prints on stdout (D-107) is recorded only, never used to skip. In-memory, per process,
 * bounded (LRU).
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { canonicalJson } from './builtinGates.js';
import { matchesAny } from './glob.js';
import { hashFile, listWorktreeFiles } from './snapshot.js';
import type { GateContextV2 } from './context.js';
import type { GateDefinition, GateResult } from './types.js';

/** Max entries kept by a {@link GateResultCache} (all projects together) unless configured. */
export const DEFAULT_GATE_CACHE_ENTRIES = 500;

/** Bounded LRU map `projectId + key → pass result`. */
export class GateResultCache {
  private readonly entries = new Map<string, GateResult>();

  constructor(readonly maxEntries = DEFAULT_GATE_CACHE_ENTRIES) {}

  get(projectId: string, key: string): GateResult | undefined {
    const k = `${projectId}\0${key}`;
    const hit = this.entries.get(k);
    if (hit) {
      this.entries.delete(k); // refresh recency
      this.entries.set(k, hit);
    }
    return hit;
  }

  /** Store `result` when it is a `pass`; anything else is ignored. */
  set(projectId: string, key: string, result: GateResult): void {
    if (result.status !== 'pass' || this.maxEntries <= 0) return;
    const k = `${projectId}\0${key}`;
    this.entries.delete(k);
    this.entries.set(k, result);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

/** Process-wide gate cache, shared by every ScriptGateRunner unless one is injected. */
export const gateCache = new GateResultCache();

/** The context fields that are part of the cache key. */
export type GateCacheContext = Pick<GateContextV2, 'base_ref' | 'changed_files'>;

/** Compute the cache key of a gate with `cache_inputs` in `cwd` for the stage `context`. Throws if aborted. */
export async function gateCacheKey(def: GateDefinition, scriptHash: string, cwd: string, context: GateCacheContext, signal?: AbortSignal): Promise<string> {
  const globs = def.cache_inputs ?? [];
  const files = (await listWorktreeFiles(cwd, signal ? { signal } : {})).filter((p) => matchesAny(globs, p));
  signal?.throwIfAborted();
  const h = createHash('sha256').update('aidev-gate-cache\0v1');
  const field = (name: string, value: string) => h.update(`\0${name}\0`).update(value);
  field('name', def.name);
  field('runtime', def.runtime ?? '');
  field('run', def.run ?? '');
  field('args', JSON.stringify(def.args ?? []));
  field('use', def.use ?? '');
  field('with', canonicalJson(def.with ?? null));
  field('script', scriptHash);
  field('inputs', JSON.stringify(globs));
  field('base_ref', context.base_ref ?? '');
  const changed = [...context.changed_files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  field('changed_files', JSON.stringify(changed.map((f) => [f.path, f.added, f.removed])));
  for (const path of files) {
    signal?.throwIfAborted();
    field('file', path);
    h.update('\0').update((await hashFile(join(cwd, path))) ?? 'missing');
  }
  return h.digest('hex');
}
