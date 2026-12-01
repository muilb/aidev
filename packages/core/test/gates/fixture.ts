import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { WorkspaceHandle } from '../../src/workspace/types.js';

export interface FixtureRepo {
  dir: string;
  handle: WorkspaceHandle;
  write(path: string, content: string): void;
  remove(path: string): void;
  cleanup(): void;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

/** A temp git repo with the given files committed. */
export function createFixtureRepo(files: Record<string, string>): FixtureRepo {
  const dir = mkdtempSync(join(tmpdir(), 'aidev-gates-'));
  const write = (path: string, content: string) => {
    const abs = join(dir, path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  };
  for (const [p, c] of Object.entries(files)) write(p, c);
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init');
  return {
    dir,
    handle: { taskId: 't1', repoPath: dir, cwd: dir, branch: 'aidev/t1', baseRef: 'HEAD' },
    write,
    remove: (p) => unlinkSync(join(dir, p)),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Node gate script that passes iff `file` contains `expected`, reporting via the JSON contract. */
export const CHECK_FILE_GATE = `
import { readFileSync } from 'node:fs';
const [file, expected] = process.argv.slice(2);
const text = readFileSync(file, 'utf8');
if (text.includes(expected)) {
  console.log(JSON.stringify({ gate: 'check', status: 'pass', summary: 'ok', findings: [] }));
  process.exit(0);
}
console.log(JSON.stringify({ gate: 'check', status: 'fail', summary: 'value wrong',
  findings: [{ file, line: 1, severity: 'major', message: 'expected ' + expected }] }));
process.exit(1);
`;

export const NOISY_FAIL_GATE = `
for (let i = 1; i <= 300; i++) console.log('line ' + i);
process.exit(1);
`;

export const EXIT_GATE = `process.exit(Number(process.argv[2]));`;

/** Spawns a grandchild that records its pid and hangs; the gate itself hangs too. */
export const HANG_GATE = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(process.argv[2], String(child.pid));
console.log('started');
setInterval(() => {}, 1000);
`;

/** Fails until it has been run `failures` times (counter kept in a file outside the repo). */
export const FLAKY_GATE = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const [counter, failures] = process.argv.slice(2);
const n = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
writeFileSync(counter, String(n + 1));
if (n < Number(failures)) { console.log('flaky failure ' + (n + 1)); process.exit(1); }
console.log(JSON.stringify({ gate: 'flaky', status: 'pass', summary: 'passed', findings: [] }));
`;

export const SAMPLE_TEST = `import { describe, it, expect } from 'vitest';
describe('math', () => {
  it('adds', () => expect(1 + 1).toBe(2));
  it('subtracts', () => expect(2 - 1).toBe(1));
  test('multiplies', () => expect(/a/.test('a')).toBe(true));
});
`;

export const OTHER_TEST = `import { it } from 'vitest';
it('other', () => {});
`;
