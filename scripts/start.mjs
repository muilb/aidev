// Starts the built server. Fails with a clear message when the project has not been built yet.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const required = [
  join(root, 'packages', 'core', 'dist', 'index.js'),
  join(root, 'apps', 'server', 'dist', 'index.js'),
  join(root, 'apps', 'web', 'dist', 'index.html'),
];
const missing = required.filter((p) => !existsSync(p));
if (missing.length) {
  console.error('aidev is not built yet. Run `pnpm build` first, then `pnpm start` again.');
  console.error('Missing:\n' + missing.map((p) => '  ' + p).join('\n'));
  process.exit(1);
}
await import(pathToFileURL(required[1]).href);
