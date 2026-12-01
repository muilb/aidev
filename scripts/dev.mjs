// `pnpm dev`: API server (watch mode) + Vite dev server with a proxy to the API.
// Plain Node, no shell-specific syntax, so it behaves the same on Windows, macOS and Linux.
import { spawn, spawnSync } from 'node:child_process';

const win = process.platform === 'win32';
const pnpm = win ? 'pnpm.cmd' : 'pnpm';
// On Windows, .cmd files must be started through a shell.
const base = { stdio: 'inherit', shell: win };

// The server imports @aidev/core from its build output.
console.log('[dev] building @aidev/core ...');
const built = spawnSync(pnpm, ['--filter', '@aidev/core', 'build'], { ...base, env: process.env });
if (built.status !== 0) {
  console.error('[dev] building @aidev/core failed');
  process.exit(built.status ?? 1);
}

const port = process.env.PORT ?? '4317';
const webPort = process.env.AIDEV_DEV_PORT ?? '5173';
const env = { ...process.env, PORT: port, AIDEV_DEV_PORT: webPort };

// POSIX: each child leads its own process group so the whole tree can be signalled with kill(-pid).
const children = [
  spawn(pnpm, ['--filter', '@aidev/server', 'dev'], { ...base, env, detached: !win }),
  spawn(pnpm, ['--filter', '@aidev/web', 'dev'], { ...base, env, detached: !win }),
];
console.log(`[dev] API on http://127.0.0.1:${port}, web UI on http://localhost:${webPort} (open this one)`);

function killTree(child) {
  if (child.exitCode !== null || child.pid === undefined) return;
  try {
    if (win) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGTERM');
  } catch {
    // already gone
  }
}

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const c of children) killTree(c);
  // Escalate for anything that ignores SIGTERM.
  setTimeout(() => {
    for (const c of children) {
      if (c.exitCode === null && !win && c.pid !== undefined) {
        try {
          process.kill(-c.pid, 'SIGKILL');
        } catch {
          // gone
        }
      }
    }
    process.exit(code);
  }, 1500).unref();
  Promise.all(children.map((c) => (c.exitCode !== null ? Promise.resolve() : new Promise((r) => c.once('exit', r))))).then(() => process.exit(code));
}
for (const c of children) c.on('exit', (code) => stop(code ?? 1));
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => stop(0));
process.on('exit', () => {
  for (const c of children) killTree(c);
});
