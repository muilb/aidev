/**
 * Vitest setup file: give each test file a private TMPDIR so that every `mkdtemp(os.tmpdir() ...)`
 * (in tests and in the code under test, e.g. gate context dirs) lands in one directory that is
 * deleted when the file finishes. Child processes inherit TMPDIR, so they are covered too.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'aidev-vitest-')));
process.env.TMPDIR = root;
process.env.TEMP = root;
process.env.TMP = root;

function cleanup(): void {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* best effort: a still-open handle (Windows) must not fail the run */
  }
}

afterAll(cleanup);
process.on('exit', cleanup);
