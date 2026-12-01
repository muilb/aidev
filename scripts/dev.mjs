// `pnpm dev`: API server (watch mode) + Vite dev server with a proxy to the API.
// Plain Node, no shell-specific syntax, so it behaves the same on Windows, macOS and Linux.
import { spawn, spawnSync } from 'node:child_process';

const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
// On Windows, .cmd files must be started through a shell.
const opts = { stdio: 'inherit', shell: process.platform === 'win32', env: process.env };

// The server imports @aidev/core from its build output.
console.log('[dev] building @aidev/core ...');
const built = spawnSync(pnpm, ['--filter', '@aidev/core', 'build'], opts);
if (built.status !== 0) {
  console.error('[dev] building @aidev/core failed');
  process.exit(built.status ?? 1);
}

const port = process.env.PORT ?? '4317';
const children = [
  spawn(pnpm, ['--filter', '@aidev/server', 'dev'], { ...opts, env: { ...process.env, PORT: port } }),
  spawn(pnpm, ['--filter', '@aidev/web', 'dev'], { ...opts, env: { ...process.env, PORT: port } }),
];
console.log(`[dev] API on http://127.0.0.1:${port}, web UI on http://localhost:5173 (open this one)`);

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const c of children) {
    try {
      c.kill();
    } catch {
      // already gone
    }
  }
  setTimeout(() => process.exit(code), 300);
}
for (const c of children) c.on('exit', (code) => stop(code ?? 0));
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
