import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KeyedMutex, ScriptGateRunner, gateLockKey, type GateDefinition, type GateRef } from '../../src/index.js';
import { tempDir } from '../helpers.js';
import { createFixtureRepo, type FixtureRepo } from './fixture.js';

/** B-051: a flow gate step runs exactly its own gate list (`GateStageInput.gates`) instead of the stage's set. */

/** Gate that appends `<label> <stage> <step> <flow>` (from AIDEV_CONTEXT) to argv[0] and exits with argv[2]. */
const LOG_GATE = `
import { appendFileSync, readFileSync } from 'node:fs';
const [log, label, code] = process.argv.slice(2);
const ctx = JSON.parse(readFileSync(process.env.AIDEV_CONTEXT, 'utf8'));
appendFileSync(log, label + ' ' + ctx.stage + ' ' + ctx.step + ' ' + (ctx.flow ?? '-') + '\\n');
process.exit(Number(code ?? 0));
`;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function setup(e2eExit = 0) {
  const dir = tempDir();
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'log.txt');
  const gate = (name: string, code = 0) => `{ name: ${name}, run: .aidev/gates/log.mjs, runtime: node, args: [${JSON.stringify(log)}, ${name}, "${code}"] }`;
  const r: FixtureRepo = createFixtureRepo({
    '.aidev/gates/log.mjs': LOG_GATE,
    '.aidev/gates.yaml': `gates:\n  quick:\n    - ${gate('lint')}\n    - ${gate('types')}\n  full:\n    - ${gate('e2e', e2eExit)}\n`,
    'src/a.ts': 'export const a = 1;\n',
  });
  cleanups.push(r.cleanup);
  const lines = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
  const skillGate: GateDefinition = { name: 'skill-check', run: '.aidev/gates/log.mjs', runtime: 'node', args: [log, 'skill-check'] };
  return { r, lines, skillGate };
}

interface RunOpts {
  extraGates?: GateDefinition[];
  locks?: KeyedMutex;
  more?: Record<string, unknown>;
}
async function run(r: FixtureRepo, stage: 'g1' | 'g2', gates: GateRef[] | undefined, opts: RunOpts = {}) {
  const s = await new ScriptGateRunner(opts.locks ? { locks: opts.locks } : {}).init({ taskId: 't1', workspace: r.handle, extraGates: opts.extraGates ?? [] });
  try {
    return await s.run(stage, { taskId: 't1', iteration: 1, workspace: r.handle, ...(gates ? { gates } : {}), ...opts.more });
  } finally {
    await s.dispose?.();
  }
}

describe('gate step with its own gate list (B-051)', () => {
  it('without `gates` the stage runs its default set, as before', async () => {
    const { r, skillGate } = setup();
    expect((await run(r, 'g1', undefined, { extraGates: [skillGate] })).map((x) => x.gate)).toEqual(['integrity', 'lint', 'types', 'skill-check']);
    expect((await run(r, 'g2', undefined)).map((x) => x.gate)).toEqual(['e2e']);
  });

  it('runs the listed gates only, in list order: single names, integrity, an inline built-in, a full gate', async () => {
    const { r, lines, skillGate } = setup();
    const res = await run(r, 'g1', ['types', 'integrity', { name: 'scope', use: 'builtin/scope', with: { allow_write: ['src/**'] } }, 'e2e'], { extraGates: [skillGate] });
    expect(res.map((x) => [x.gate, x.status])).toEqual([
      ['types', 'pass'],
      ['integrity', 'pass'],
      ['scope', 'pass'],
      ['e2e', 'pass'],
    ]);
    expect(lines().map((l) => l.split(' ')[0])).toEqual(['types', 'e2e']); // lint and the skill gate did not run
  });

  it('`quick` = the quick group + the skill extraGates, `full` = the full group; a gate named twice runs once', async () => {
    const { r, lines, skillGate } = setup();
    const res = await run(r, 'g2', ['full', 'quick', 'lint', 'skill-check'], { extraGates: [skillGate] });
    expect(res.map((x) => x.gate)).toEqual(['e2e', 'lint', 'types', 'skill-check']);
    expect(lines().map((l) => l.split(' ')[0])).toEqual(['e2e', 'lint', 'types', 'skill-check']);
  });

  it('an unknown name is an env_error in its slot; the other gates still run', async () => {
    const { r } = setup();
    const res = await run(r, 'g1', ['lint', 'nope']);
    expect(res.map((x) => [x.gate, x.status])).toEqual([
      ['lint', 'pass'],
      ['nope', 'env_error'],
    ]);
    expect(res[1]!.summary).toMatch(/not defined/);
  });

  it('a failing listed gate fails; gates see the stage plus the flow name and step id in their context', async () => {
    const { r, lines } = setup(1);
    const res = await run(r, 'g1', ['lint', 'e2e'], { more: { flow: 'docs', step: 'checks' } });
    expect(res.map((x) => x.status)).toEqual(['pass', 'fail']);
    expect(lines()).toEqual(['lint g1 checks docs', 'e2e g1 checks docs']);
  });

  it('context: `step` defaults to the stage and `flow` is absent when the caller gives none', async () => {
    const { r, lines } = setup();
    await run(r, 'g2', undefined);
    expect(lines()).toEqual(['e2e g2 g2 -']);
  });

  it('locks: a listed `full` gate keeps its default project lock, a quick gate takes none (D-125)', async () => {
    const { r } = setup();
    const locks = new KeyedMutex();
    const release = await locks.acquire(gateLockKey('p1')); // the project lock is busy
    expect((await run(r, 'g1', ['lint', 'integrity'], { locks, more: { projectId: 'p1' } })).map((x) => x.status)).toEqual(['pass', 'pass']);
    const waits: unknown[] = [];
    let done = false;
    const pending = run(r, 'g1', ['lint', 'e2e'], { locks, more: { projectId: 'p1', onLockWait: (w: unknown) => waits.push(w) } }).finally(() => (done = true));
    await new Promise((res) => setTimeout(res, 300));
    expect(done).toBe(false); // queued behind the project lock
    release();
    expect((await pending).map((x) => x.status)).toEqual(['pass', 'pass']);
    expect(waits).toEqual([{ lock: 'project', waitedMs: expect.any(Number) }]);
  });
});
