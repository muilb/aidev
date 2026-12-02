import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { createDecider, FallbackDecider, JevDecider, selectDiff, shuffle, type FetchLike } from '../../src/decider/index.js';

const options = [
  { name: 'implement-feature', description: 'new feature' },
  { name: 'fix-bug', description: 'bug fix' },
];
const DIFF = 'diff --git a/a.ts b/a.ts\n+x\n';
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
    expect(await d.isFindingResolved({ taskDescription: 't', finding, diff: DIFF })).toEqual({ resolved: true, source: 'fallback' });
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
    expect(await new JevDecider({ apiKey: 'k', url: 'https://h/p', fetch: yes.fn }).isFindingResolved({ taskDescription: 't', finding, diff: DIFF })).toEqual({ resolved: true, confidence: 0.9, source: 'jev' });
    expect((await new JevDecider({ apiKey: 'k', url: 'https://h/p', fetch: no.fn }).isFindingResolved({ taskDescription: 't', finding, diff: DIFF })).resolved).toBe(false);
    expect(yes.calls[0]!.body.type).toBe('yes_no');
    expect(yes.calls[0]!.body.question).toContain('null deref');
  });

  it('below threshold -> fallback', async () => {
    const m = mockFetch({ answer: 'no', confidence: 0.5 });
    const d = new JevDecider({ apiKey: 'k', url: 'https://h/p', fetch: m.fn });
    expect(await d.isFindingResolved({ taskDescription: 't', finding, diff: DIFF })).toEqual({ resolved: true, source: 'fallback' });
    const c = mockFetch({ answer: 'opt1', confidence: 0.79 });
    expect((await new JevDecider({ apiKey: 'k', url: 'https://h/p', fetch: c.fn }).chooseSkill({ taskDescription: 'fix bug', options })).source).toBe('fallback');
  });

  it('custom threshold', async () => {
    const m = mockFetch({ answer: 'no', confidence: 0.5 });
    const d = new JevDecider({ apiKey: 'k', url: 'https://h/p', fetch: m.fn, threshold: 0.4 });
    expect((await d.isFindingResolved({ taskDescription: 't', finding, diff: DIFF })).source).toBe('jev');
  });

  it('HTTP error, network error, malformed or unknown answer -> fallback', async () => {
    const cases = [
      mockFetch({}, { ok: false }),
      mockFetch({}, { throws: true }),
      mockFetch({ nope: 1 }),
      mockFetch({ answer: 'opt9', confidence: 1 }),
    ];
    for (const m of cases) {
      const d = new JevDecider({ apiKey: 'k', url: 'https://h/p', fetch: m.fn });
      const r = await d.chooseSkill({ taskDescription: 'fix a bug', options });
      expect(r).toEqual({ skill: 'fix-bug', source: 'fallback' });
      expect((await d.isFindingResolved({ taskDescription: 't', finding, diff: DIFF })).source).toBe('fallback');
    }
  });

  it('timeout -> fallback', async () => {
    const hang: FetchLike = (_u, init) => new Promise((_, rej) => init.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
    const d = new JevDecider({ apiKey: 'k', url: 'https://h/p', fetch: hang, timeoutMs: 20 });
    expect((await d.isFindingResolved({ taskDescription: 't', finding, diff: DIFF })).source).toBe('fallback');
  });
});

describe('createDecider', () => {
  it('fallback without key or without url', () => {
    expect(createDecider({}).id).toBe('fallback');
    expect(createDecider({ TYPESAFE_API_KEY: '  ', TYPESAFE_API_URL: 'https://h/p' }).id).toBe('fallback');
    expect(createDecider({ TYPESAFE_API_KEY: 'k' }).id).toBe('fallback');
  });
  it('refuses non-https unless loopback', () => {
    expect(createDecider({ TYPESAFE_API_KEY: 'k', TYPESAFE_API_URL: 'http://evil.example/p' }).id).toBe('fallback');
    expect(createDecider({ TYPESAFE_API_KEY: 'k', TYPESAFE_API_URL: 'not a url' }).id).toBe('fallback');
    expect(createDecider({ TYPESAFE_API_KEY: 'k', TYPESAFE_API_URL: 'http://localhost:9/p' }).id).toBe('jev');
    expect(createDecider({ TYPESAFE_API_KEY: 'k', TYPESAFE_API_URL: 'http://127.0.0.1:9/p' }).id).toBe('jev');
  });
  it('jev with key and url', async () => {
    const m = mockFetch({ answer: 'yes', confidence: 0.99 });
    const d = createDecider({ TYPESAFE_API_KEY: 'k', TYPESAFE_API_URL: 'https://h/p' }, { fetch: m.fn });
    expect(d.id).toBe('jev');
    await d.isFindingResolved({ taskDescription: 't', finding, diff: DIFF });
    expect(m.calls[0]!.url).toBe('https://h/p');
  });
});

describe('JevDecider hardening', () => {
  const mk = (reply: unknown, extra: object = {}) => {
    const m = mockFetch(reply);
    return { m, d: new JevDecider({ apiKey: 'SECRET-KEY', url: 'https://h/p', fetch: m.fn, ...extra }) };
  };
  const patch = (f: string, body: string) => `diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n@@ -1 +1 @@\n${body}\n`;

  it('exactly 0.8 accepted; confidence outside [0,1] is malformed -> fallback', async () => {
    expect((await mk({ answer: 'no', confidence: 0.8 }).d.isFindingResolved({ taskDescription: 't', finding, diff: DIFF })).source).toBe('jev');
    for (const c of [1.5, -0.1]) {
      expect((await mk({ answer: 'no', confidence: c }).d.isFindingResolved({ taskDescription: 't', finding, diff: DIFF })).source).toBe('fallback');
    }
  });

  it('api key is not visible via JSON/inspect', () => {
    const { d } = mk({});
    expect(JSON.stringify(d)).not.toContain('SECRET-KEY');
    expect(inspect(d, { showHidden: true, depth: 5 })).not.toContain('SECRET-KEY');
  });

  it('puts the finding file first and skips Jev when the file is not in the diff', async () => {
    const big = patch('big.ts', 'x'.repeat(9000));
    const { m, d } = mk({ answer: 'yes', confidence: 1 });
    await d.isFindingResolved({ taskDescription: 't', finding: { ...finding, file: 'a.ts' }, diff: big + patch('a.ts', '+needle') });
    expect(m.calls[0]!.body.question).toContain('+needle');
    const none = mk({ answer: 'yes', confidence: 1 });
    const r = await none.d.isFindingResolved({ taskDescription: 't', finding: { ...finding, file: 'zzz.ts' }, diff: big });
    expect(none.m.calls).toHaveLength(0);
    expect(r.source).toBe('fallback');
    expect(selectDiff('', '')).toBe('');
  });

  it('timeout wins over a fetch that ignores its signal', async () => {
    const hang: FetchLike = () => new Promise(() => undefined);
    const d = new JevDecider({ apiKey: 'k', url: 'https://h/p', fetch: hang, timeoutMs: 20 });
    expect((await d.chooseSkill({ taskDescription: 'x', options })).source).toBe('fallback');
  });

  it('caller abort stops the Jev call', async () => {
    const hang: FetchLike = () => new Promise(() => undefined);
    const d = new JevDecider({ apiKey: 'k', url: 'https://h/p', fetch: hang, timeoutMs: 60_000 });
    const ac = new AbortController();
    const p = d.isFindingResolved({ taskDescription: 't', finding, diff: DIFF, signal: ac.signal } as never);
    ac.abort();
    expect((await p).source).toBe('fallback');
    const pre = new AbortController();
    pre.abort();
    expect((await d.chooseSkill({ taskDescription: 'x', options, signal: pre.signal } as never)).source).toBe('fallback');
  });
});

describe('FallbackDecider stems', () => {
  it('matches stems, not bare error', async () => {
    const d = new FallbackDecider();
    for (const t of ['fixing login', 'debugging the parser', 'a crash on start', 'tests failing', 'regression in x']) {
      expect((await d.chooseSkill({ taskDescription: t, options })).skill).toBe('fix-bug');
    }
    expect((await d.chooseSkill({ taskDescription: 'improve error messages', options })).skill).toBe('implement-feature');
  });
});

describe('chooseFlow (B-054)', () => {
  const flows = [
    { name: 'standard', description: 'full' },
    { name: 'quick', description: 'no plan' },
  ];
  it('FallbackDecider: the skill default, else standard', async () => {
    const d = new FallbackDecider();
    expect(await d.chooseFlow({ taskDescription: 't', options: flows })).toEqual({ flow: 'standard', source: 'fallback' });
    expect(await d.chooseFlow({ taskDescription: 't', options: flows, defaultFlow: 'quick' })).toEqual({ flow: 'quick', source: 'fallback' });
  });

  const jev = (reply: unknown, opts: { ok?: boolean } = {}) => {
    const m = mockFetch(reply, opts);
    return { m, d: new JevDecider({ apiKey: 'k', url: 'https://h/p', fetch: m.fn, random: () => 0 }) };
  };
  it('JevDecider: a confident answer maps back to the flow (choice, like skills)', async () => {
    const expected = shuffle(flows, () => 0);
    const { m, d } = jev({ answer: 'opt2', confidence: 0.9 });
    expect(await d.chooseFlow({ taskDescription: 'tiny typo', options: flows })).toEqual({ flow: expected[1]!.name, confidence: 0.9, source: 'jev' });
    expect(m.calls[0]!.body.type).toBe('choice');
    expect(m.calls[0]!.body.options.map((o: any) => o.text.split(':')[0])).toEqual(expected.map((o) => o.name));
  });
  it('JevDecider: below 0.8, an error or an unknown answer gives the default', async () => {
    expect(await jev({ answer: 'opt1', confidence: 0.79 }).d.chooseFlow({ taskDescription: 't', options: flows, defaultFlow: 'quick' })).toEqual({ flow: 'quick', source: 'fallback' });
    expect(await jev({ answer: 'opt1', confidence: 0.99 }, { ok: false }).d.chooseFlow({ taskDescription: 't', options: flows })).toEqual({ flow: 'standard', source: 'fallback' });
    expect((await jev({ answer: 'zzz', confidence: 0.99 }).d.chooseFlow({ taskDescription: 't', options: flows })).source).toBe('fallback');
  });
  it('JevDecider: fewer than two flows is not worth a call', async () => {
    const { m, d } = jev({ answer: 'opt1', confidence: 0.99 });
    expect(await d.chooseFlow({ taskDescription: 't', options: [flows[0]!] })).toEqual({ flow: 'standard', source: 'fallback' });
    expect(m.calls).toHaveLength(0);
  });
});

describe('isSameFinding (B-068)', () => {
  const a = { file: 'a.ts', line: 3, severity: 'major' as const, message: 'possible null dereference of user', source: 'rev-a' };
  const b = { file: 'a.ts', line: 4, severity: 'critical' as const, message: 'user may be undefined here', source: 'rev-b' };

  it('FallbackDecider keeps both', async () => {
    expect(await new FallbackDecider().isSameFinding({ taskDescription: 't', a, b })).toEqual({ same: false, source: 'fallback' });
  });

  it('Jev yes/no with confidence; both findings in the question', async () => {
    const yes = mockFetch({ answer: 'yes', confidence: 0.9 });
    expect(await new JevDecider({ apiKey: 'k', url: 'https://h/p', fetch: yes.fn }).isSameFinding({ taskDescription: 't', a, b })).toEqual({ same: true, confidence: 0.9, source: 'jev' });
    expect(yes.calls[0]!.body.type).toBe('yes_no');
    expect(yes.calls[0]!.body.question).toContain('possible null dereference of user');
    expect(yes.calls[0]!.body.question).toContain('user may be undefined here');
    const no = mockFetch({ answer: 'no', confidence: 0.95 });
    expect(await new JevDecider({ apiKey: 'k', url: 'https://h/p', fetch: no.fn }).isSameFinding({ taskDescription: 't', a, b })).toEqual({ same: false, confidence: 0.95, source: 'jev' });
  });

  it('Jev below 0.8, an error or a malformed answer -> fallback (keep both)', async () => {
    for (const [reply, opts] of [[{ answer: 'yes', confidence: 0.79 }, {}], [{ answer: 'yes', confidence: 0.9 }, { ok: false }], [{}, {}], [{ answer: 'yes', confidence: 0.9 }, { throws: true }]] as const) {
      const m = mockFetch(reply, opts);
      expect(await new JevDecider({ apiKey: 'k', url: 'https://h/p', fetch: m.fn }).isSameFinding({ taskDescription: 't', a, b })).toEqual({ same: false, source: 'fallback' });
    }
  });
});
