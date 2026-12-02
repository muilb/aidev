#!/usr/bin/env node
// pnpm gate:test -- <repo> <gate-name>
// Runs one gate from <repo>/.aidev/gates.yaml on its fixtures in
// <repo>/.aidev/gates/fixtures/<gate-name>/{pass,fail}/ (a copy of each is used; the repo is not written)
// and checks the gate passes on `pass` and fails on `fail`. Needs `pnpm -r build` first.
// Exit code: 0 ok / no_fixtures, 1 a fixture misbehaved, 2 usage or config error.
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2).filter((a) => a !== '--');
if (argv.length !== 2) {
  console.error('Usage: pnpm gate:test -- <repo> <gate-name>');
  process.exit(2);
}
const entry = join(root, 'packages/core/dist/index.js');
if (!existsSync(entry)) {
  console.error('gate:test: packages/core is not built. Run `pnpm -r build` first.');
  process.exit(2);
}
const { selfTestGate, GateSelfTestError, GatesConfigError } = await import(pathToFileURL(entry).href);
let r;
try {
  r = await selfTestGate(resolve(argv[0]), argv[1]);
} catch (e) {
  if (e instanceof GateSelfTestError || e instanceof GatesConfigError) {
    console.error(`gate:test: ${e.message}`);
    process.exit(2);
  }
  throw e;
}
if (r.status === 'no_fixtures') {
  console.log(`gate ${r.gate}: no_fixtures (add ${r.fixturesDir}/pass and/or /fail)`);
  process.exit(0);
}
for (const c of r.cases) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.kind}: ${c.summary} (${c.durationMs} ms)`);
if (r.missing.length) console.log(`  note: no fixture for: ${r.missing.join(', ')}`);
console.log(`gate ${r.gate}: ${r.status}`);
process.exit(r.status === 'ok' ? 0 : 1);
