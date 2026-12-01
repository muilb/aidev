import { describe, expect, it } from 'vitest';
import { createDecider, FallbackDecider, JevDecider, shuffle, type FetchLike } from '../../src/decider/index.js';

const options = [
  { name: 'implement-feature', description: 'new feature' },
  { name: 'fix-bug', description: 'bug fix' },
];
const finding = { file: 'a.ts', line: 1, severity: 'major' as const, message: 'null deref' };

function mockFetch(reply: unknown, opts: { ok?: boolean; throws?: boolean } = {}) {
  const calls: Array<{ url: string; body: any; headers: Record<string, string> }> = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
    if (opts.throws) throw new Error('network down');
    return { ok: opts.ok ?? true, status: opts.ok === false ? 500 : 200, json: async () => reply };
  };
  return { fn, calls };
}

describe('FallbackDecider', () => {
  const d = new FallbackDecider();
  it('keyword rule', async () => {
    expect((await d.chooseSkill({ taskDescription: 'Fix the login error', options })).skill).toBe('fix-bug');
    expect((await d.chooseSkill({ taskDescription: 'Add dark mode', options })).skill).toBe('implement-feature');
    const r = await d.chooseSkill({ taskDescription: 'whatever', options: [{ name: 'x', description: '' }] });
    expect(r).toEqual({ skill: 'x', source: 'fallback' });
  });
  it('findings resolved by default', async () => {
    expect(await d.isFindingResolved({ taskDescription: 't', finding, diff: '' })).toEqual({ resolved: true, source: 'fallback' });
  });
});

describe('JevDecider', () => {
  const reverse = () => 0; // j=0 each step -> deterministic permutation
  it('choice: maps the shuffled option id back to the skill', async () => {
    const m = mockFetch(null);
    const rng = reverse;
    const expected = shuffle(options, rng);
    // answer the option that is "opt2" in the shuffled order
    const fetchFn: FetchLike = async (u, i) => {
      await m.fn(u, i);
      return { ok: true, status: 200, json: async () => ({ answer: 'opt2', confidence: 0.95 }) };
    };
    const d = new JevDecider({ apiKey: 'k', fetch: fetchFn, random: rng, url: 'http://x/y' });
    const r = await d.chooseSkill({ taskDescription: 'Add feature in English', options });
    expect(r).toEqual({ skill: expected[1]!.name, confidence: 0.95, source: 'jev' });
    expect(m.calls[0]!.url).toBe('http://x/y');
    expect(m.calls[0]!.headers.authorization).toBe('Bearer k');
    expect(m.calls[0]!.body.type).toBe('choice');
    expect(m.calls[0]!.body.options.map((o: any) => o.text.split(':')[0])).toEqual(expected.map((o) => o.name));
  });

  it('shuffle permutes and does not mutate', () => {
    const src = [1, 2, 3, 4];
    expect(shuffle(src, () => 0)).not.toEqual(src);
    expect(src).toEqual([1, 2, 3, 4]);
    expect([...shuffle(src, Math.random)].sort()).toEqual(src);
  });

  it('yes/no: resolved true and false', async () => {
    const yes = mockFetch({ answer: 'yes', confidence: 0.9 });
    const no = mockFetch({ answer: 'No', confidence: 0.85 });
    expect(await new JevDecider({ apiKey: 'k', fetch: yes.fn }).isFindingResolved({ taskDescription: 't', finding, diff: 'd' })).toEqual({ resolved: true, confidence: 0.9, source: 'jev' });
    expect((await new JevDecider({ apiKey: 'k', fetch: no.fn }).isFindingResolved({ taskDescription: 't', finding, diff: 'd' })).resolved).toBe(false);
    expect(yes.calls[0]!.body.type).toBe('yes_no');
    expect(yes.calls[0]!.body.question).toContain('null deref');
  });

  it('below threshold -> fallback', async () => {
    const m = mockFetch({ answer: 'no', confidence: 0.5 });
    const d = new JevDecider({ apiKey: 'k', fetch: m.fn });
    expect(await d.isFindingResolved({ taskDescription: 't', finding, diff: '' })).toEqual({ resolved: true, source: 'fallback' });
    const c = mockFetch({ answer: 'opt1', confidence: 0.79 });
    expect((await new JevDecider({ apiKey: 'k', fetch: c.fn }).chooseSkill({ taskDescription: 'fix bug', options })).source).toBe('fallback');
  });

  it('custom threshold', async () => {
    const m = mockFetch({ answer: 'no', confidence: 0.5 });
    const d = new JevDecider({ apiKey: 'k', fetch: m.fn, threshold: 0.4 });
    expect((await d.isFindingResolved({ taskDescription: 't', finding, diff: '' })).source).toBe('jev');
  });

  it('HTTP error, network error, malformed or unknown answer -> fallback', async () => {
    const cases = [
      mockFetch({}, { ok: false }),
      mockFetch({}, { throws: true }),
      mockFetch({ nope: 1 }),
      mockFetch({ answer: 'opt9', confidence: 1 }),
    ];
    for (const m of cases) {
      const d = new JevDecider({ apiKey: 'k', fetch: m.fn });
      const r = await d.chooseSkill({ taskDescription: 'fix a bug', options });
      expect(r).toEqual({ skill: 'fix-bug', source: 'fallback' });
      expect((await d.isFindingResolved({ taskDescription: 't', finding, diff: '' })).source).toBe('fallback');
    }
  });

  it('timeout -> fallback', async () => {
    const hang: FetchLike = (_u, init) => new Promise((_, rej) => init.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
    const d = new JevDecider({ apiKey: 'k', fetch: hang, timeoutMs: 20 });
    expect((await d.isFindingResolved({ taskDescription: 't', finding, diff: '' })).source).toBe('fallback');
  });
});

describe('createDecider', () => {
  it('fallback without key', () => {
    expect(createDecider({}).id).toBe('fallback');
    expect(createDecider({ TYPESAFE_API_KEY: '  ' }).id).toBe('fallback');
  });
  it('jev with key, using TYPESAFE_API_URL', async () => {
    const m = mockFetch({ answer: 'yes', confidence: 0.99 });
    const d = createDecider({ TYPESAFE_API_KEY: 'k', TYPESAFE_API_URL: 'http://h/p' }, { fetch: m.fn });
    expect(d.id).toBe('jev');
    await d.isFindingResolved({ taskDescription: 't', finding, diff: '' });
    expect(m.calls[0]!.url).toBe('http://h/p');
  });
});
