import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { defaultDbPath } from '../paths.js';
import { migrate } from './schema.js';

export type Db = Database.Database;

export interface OpenDatabaseOptions {
  /** Explicit file path, or ':memory:'. Defaults to `<AIDEV_HOME>/aidev.db`. */
  path?: string;
  env?: NodeJS.ProcessEnv;
}

/** Open (and migrate) the aidev SQLite database. Creates the data directory if needed. */
export function openDatabase(options: OpenDatabaseOptions = {}): Db {
  const path = options.path ?? defaultDbPath(options.env);
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}
