import { describe, expect, it } from 'vitest';
import {
  canTransition,
  findingSetKey,
  normalizeMessage,
  parsePhaseMarker,
  parseReview,
  phaseMarker,
  reviewJson,
} from '../src/index.js';

describe('review parsing', () => {
  it('accepts plain, fenced and prose-wrapped JSON', () => {
    const json = reviewJson('fail', [{ file: 'a.ts', line: 3, severity: 'major', message: 'bad' }]);
    for (const text of [json, '```json\n' + json + '\n```', `Here you go:\n${json}\nThanks`]) {
      const r = parseReview(text);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.review.findings[0]).toMatchObject({ id: 'F1', file: 'a.ts', line: 3, severity: 'major', source: 'review' });
    }
  });

  it('fills defaults for missing file/line/id', () => {
    const r = parseReview('{"verdict":"pass","findings":[{"severity":"minor","message":"nit"}]}');
    expect(r).toEqual({ ok: true, review: { verdict: 'pass', findings: [{ id: 'F1', file: '', line: 0, severity: 'minor', message: 'nit', source: 'review' }] } });
  });

  it('rejects non-JSON and schema mismatches', () => {
    expect(parseReview('looks good to me').ok).toBe(false);
    expect(parseReview('{"verdict":"maybe","findings":[]}').ok).toBe(false);
    expect(parseReview('{"verdict":"fail","findings":[{"severity":"blocker","message":"x"}]}').ok).toBe(false);
  });
});

describe('finding normalisation (D-09)', () => {
  it('ignores case, digits, whitespace and order', () => {
    expect(normalizeMessage('  Expected 3   got 4\nIN Test ')).toBe('expected got in test');
    const a = [
      { file: 'src/a.ts', message: 'Expected 3 got 4' },
      { file: 'src/b.ts', message: 'Missing   return' },
    ];
    const b = [
      { file: './src/b.ts', message: 'missing return' },
      { file: 'src/a.ts', message: 'expected 10 got 11' },
    ];
    expect(findingSetKey(a)).toBe(findingSetKey(b));
    expect(findingSetKey(a)).not.toBe(findingSetKey([a[0]!]));
  });
});

describe('state machine', () => {
  it('allows the SPEC §4 edges and forbids others', () => {
    expect(canTransition('CREATED', 'PLANNING')).toBe(true);
    expect(canTransition('G2', 'REVIEWING')).toBe(true);
    expect(canTransition('G3', 'IMPLEMENTING')).toBe(true);
    expect(canTransition('IMPLEMENTING', 'STOPPED')).toBe(true);
    expect(canTransition('CREATED', 'REVIEWING')).toBe(false);
    expect(canTransition('PR_CREATED', 'FAILED')).toBe(false);
  });
});

describe('phase marker', () => {
  it('round-trips', () => {
    expect(parsePhaseMarker(`${phaseMarker('implement', 3)}\nrest`)).toEqual({ phase: 'implement', iteration: 3 });
    expect(parsePhaseMarker('no marker')).toBeUndefined();
  });
});
