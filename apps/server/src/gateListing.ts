import { statSync } from 'node:fs';
import { join } from 'node:path';
import { GATE_FIXTURES_DIR, hashGateCommand, loadGatesConfig, type GateDefinition } from '@aidev/core';

/** B-047b: one configured gate as listed by GET /api/projects/:id/gates (D-99 stats are separate). */
export interface GateListing {
  name: string;
  /** `g1` = a `quick` gate, `g2` = a `full` gate (the stages the orchestrator runs them in). */
  stage: 'g1' | 'g2';
  kind: 'builtin' | 'script';
  /** Built-in gate name, `builtin/<name>` (kind builtin). */
  use?: string;
  /** Command or script path (kind script). */
  run?: string;
  /** Script runtime (kind script); `shell` unless configured. */
  runtime?: 'shell' | 'python' | 'node' | 'binary';
  hasFixtures: { pass: boolean; fail: boolean };
  scriptHash: string;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function describe(def: GateDefinition, stage: GateListing['stage'], repo: string, fixturesRoot: string): GateListing {
  const base = {
    name: def.name,
    stage,
    hasFixtures: { pass: isDir(join(fixturesRoot, def.name, 'pass')), fail: isDir(join(fixturesRoot, def.name, 'fail')) },
    scriptHash: hashGateCommand(def, repo),
  };
  if (def.use !== undefined) return { ...base, kind: 'builtin', use: def.use };
  return { ...base, kind: 'script', run: def.run, runtime: def.runtime ?? 'shell' };
}

/**
 * The gates configured in `<repo>/.aidev/gates.yaml`, read from the working directory (as D-102 does).
 * `quick` then `full`; a name in both lists is listed once, under `quick`. Throws GatesConfigError on a bad file.
 */
export async function listConfiguredGates(repo: string): Promise<GateListing[]> {
  const config = await loadGatesConfig(repo);
  const fixturesRoot = join(repo, GATE_FIXTURES_DIR);
  const seen = new Set<string>();
  const out: GateListing[] = [];
  for (const [list, stage] of [
    [config.quick, 'g1'],
    [config.full, 'g2'],
  ] as const) {
    for (const def of list) {
      if (seen.has(def.name)) continue;
      seen.add(def.name);
      out.push(describe(def, stage, repo, fixturesRoot));
    }
  }
  return out;
}
