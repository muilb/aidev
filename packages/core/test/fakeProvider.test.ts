import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { FakeProvider, fakeScenario, phaseMarker, type AgentEvent } from '../src/index.js';
import { tempDir } from './helpers.js';

let dir: string;
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

async function collect(p: FakeProvider, prompt: string, cwd = dir, signal = new AbortController().signal): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of p.run({ cwd, prompt, signal })) out.push(e);
  return out;
}

describe('FakeProvider', () => {
  it('records model / effort of each call (B-001)', async () => {
    dir = tempDir();
    const p = new FakeProvider();
    for await (const _ of p.run({ cwd: dir, prompt: 'x', signal: new AbortController().signal, model: 'm1', effort: 'high' })) void _;
    for await (const _ of p.run({ cwd: dir, prompt: 'x', signal: new AbortController().signal })) void _;
    expect(p.calls.map((c) => [c.model, c.effort])).toEqual([
      ['m1', 'high'],
      [undefined, undefined],
    ]);
  });

  it('plays phase scripts in order and repeats the last turn', async () => {
    dir = tempDir();
    const p = new FakeProvider({ phases: { implement: [{ finalText: 'one' }, { finalText: 'two' }], review: { finalText: 'r' } } });
    const texts = [];
    for (let i = 1; i <= 3; i++) {
      const ev = await collect(p, `${phaseMarker('implement', i)}\nwork`);
      texts.push((ev.at(-1) as { finalText: string }).finalText);
    }
    expect(texts).toEqual(['one', 'two', 'two']);
    expect((await collect(p, phaseMarker('review', 1))).at(-1)).toMatchObject({ type: 'done', finalText: 'r' });
    expect(p.calls.map((c) => [c.phase, c.phaseIndex])).toEqual([
      ['implement', 0],
      ['implement', 1],
      ['implement', 2],
      ['review', 0],
    ]);
  });

  it('writes files in cwd and emits events in a fixed order', async () => {
    dir = tempDir();
    const p = new FakeProvider({
      script: [{ events: [{ type: 'message', text: 'hi' }], files: { 'a/b.txt': 'x' }, usage: { inputTokens: 1, outputTokens: 2 }, finalText: 'f' }],
    });
    const ev = await collect(p, 'no marker');
    expect(ev.map((e) => e.type)).toEqual(['message', 'file_change', 'usage', 'done']);
    expect(readFileSync(join(dir, 'a/b.txt'), 'utf8')).toBe('x');
  });

  it('refuses to write outside cwd, validating all paths before writing any', async () => {
    dir = tempDir();
    for (const bad of ['../evil.txt', '..', join(dir, '..', 'abs.txt')]) {
      const p = new FakeProvider({ script: [{ files: { 'ok.txt': 'x', [bad]: 'y' } }] });
      await expect(collect(p, 'x')).rejects.toThrow(/escapes cwd/);
      expect(existsSync(join(dir, 'ok.txt'))).toBe(false);
    }
    // A name that merely starts with ".." is fine.
    const p = new FakeProvider({ script: [{ files: { '..notes.txt': 'x' } }] });
    await collect(p, 'x');
    expect(existsSync(join(dir, '..notes.txt'))).toBe(true);
  });

  it('supports error turns, function scripts and session ids', async () => {
    dir = tempDir();
    const p = new FakeProvider({ script: (call) => (call.index === 0 ? { error: 'quota exceeded' } : { finalText: `call ${call.index}` }) });
    expect(await collect(p, 'x')).toEqual([{ type: 'error', message: 'quota exceeded' }]);
    const done = (await collect(p, 'y')).at(-1);
    expect(done).toMatchObject({ type: 'done', finalText: 'call 1', sessionId: 'fake-session-1' });
  });

  it('honours delays and abort (hang)', async () => {
    dir = tempDir();
    const p = new FakeProvider({ script: [{ hang: true }], delayMs: 5 });
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(new Error('stop')), 30);
    const started = Date.now();
    const ev = await collect(p, 'x', dir, ctl.signal);
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    expect(ev.at(-1)).toEqual({ type: 'error', message: 'aborted' });
  });

  it('provides ready-made scenarios', async () => {
    dir = tempDir();
    const p = new FakeProvider(fakeScenario('fix-then-pass'));
    await collect(p, phaseMarker('plan', 0));
    await collect(p, phaseMarker('implement', 1));
    expect(readFileSync(join(dir, 'src/hello.txt'), 'utf8')).toBe('helo\n');
    const review = (await collect(p, phaseMarker('review', 1))).at(-1) as { finalText: string };
    expect(JSON.parse(review.finalText).verdict).toBe('fail');
  });
});

describe('FakeProvider unavailableModels (B-009)', () => {
  const run = async (p: FakeProvider, model?: string): Promise<AgentEvent[]> => {
    const out: AgentEvent[] = [];
    for await (const e of p.run({ cwd: dir, prompt: phaseMarker('review', 1), signal: new AbortController().signal, model })) out.push(e);
    return out;
  };

  it('a turn for an unavailable model emits only an error, classified `model:` (D-97)', async () => {
    dir = tempDir();
    const p = new FakeProvider({ phases: { review: { finalText: 'r' } }, unavailableModels: ['gpt-5.4'] });
    const ev = await run(p, 'gpt-5.4');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: 'error' });
    const message = (ev[0] as { message: string }).message;
    expect(message.startsWith('model:')).toBe(true);
    expect(message).toContain('does not have access to model `gpt-5.4`');
    expect(p.calls.at(-1)!.model).toBe('gpt-5.4');
  });

  it('other models, and runs without a model, are unaffected', async () => {
    dir = tempDir();
    const p = new FakeProvider({ phases: { review: { finalText: 'r' } }, unavailableModels: ['gpt-5.4'] });
    expect((await run(p, 'o3')).at(-1)).toEqual({ type: 'done', sessionId: 'fake-session-1', finalText: 'r' });
    expect((await run(p, undefined)).at(-1)).toMatchObject({ type: 'done', finalText: 'r' });
  });
});
