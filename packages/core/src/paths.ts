import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** Data directory: `$AIDEV_HOME` if set, otherwise `~/.aidev` (D-10). */
export function aidevHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AIDEV_HOME?.trim();
  return override ? resolve(override) : join(homedir(), '.aidev');
}

export function defaultDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(aidevHome(env), 'aidev.db');
}
