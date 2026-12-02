import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FlowsConfigError, loadFlow } from '../../src/flows/index.js';

/** B-051: the flow a task runs, by name. */
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aidev-loadflow-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const MINI = (name: string, extra = '') => `name: ${name}
description: test
${extra}steps:
  - { id: implement, kind: implement }
  - { id: checks, kind: gate, gates: [quick], on_fail: implement }
  - { id: review, kind: review, on_fail: implement }
  - { id: verdict, kind: gate, gates: [verdict], on_fail: implement }
  - { id: approve-pr, kind: approval, point: pr }
  - { id: pr, kind: pr }
`;

describe('loadFlow (B-051)', () => {
  it('null / undefined = the built-in standard flow', async () => {
    const env = { AIDEV_HOME: join(dir, 'home') };
    expect(await loadFlow(null, { env })).toMatchObject({ name: 'standard', source: 'builtin' });
    expect((await loadFlow(undefined, { env })).steps.map((s) => s.id)).toEqual(['plan', 'plan-gate', 'approve-plan', 'implement', 'g1', 'g2', 'review', 'verdict', 'diff-size', 'approve-pr', 'pr']);
  });

  it('finds a global flow and lets the worktree’s .aidev/flows win', async () => {
    const env = { AIDEV_HOME: join(dir, 'home') };
    await mkdir(join(dir, 'home', 'flows'), { recursive: true });
    await writeFile(join(dir, 'home', 'flows', 'mini.yaml'), MINI('mini'));
    expect(await loadFlow('mini', { env })).toMatchObject({ name: 'mini', source: 'global' });
    await mkdir(join(dir, 'wt', '.aidev', 'flows'), { recursive: true });
    await writeFile(join(dir, 'wt', '.aidev', 'flows', 'mini.yaml'), MINI('mini', 'max_iterations: 2\n'));
    expect(await loadFlow('mini', { env, repoPath: join(dir, 'wt') })).toMatchObject({ source: 'project', max_iterations: 2 });
  });

  it('unknown name and a broken winning file throw FlowsConfigError (no fallback to the built-in)', async () => {
    const env = { AIDEV_HOME: join(dir, 'home') };
    await expect(loadFlow('nope', { env })).rejects.toThrow(/unknown flow "nope"/);
    await mkdir(join(dir, 'wt', '.aidev', 'flows'), { recursive: true });
    await writeFile(join(dir, 'wt', '.aidev', 'flows', 'standard.yaml'), 'name: standard\ndescription: broken\nsteps: []\n');
    await expect(loadFlow(null, { env, repoPath: join(dir, 'wt') })).rejects.toBeInstanceOf(FlowsConfigError);
  });
});
