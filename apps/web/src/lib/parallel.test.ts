import { describe, expect, it } from 'vitest';
import { MAX_SLOTS, parseSlots, perProjectNote } from './parallel';

describe('parseSlots', () => {
  it('accepts whole numbers from 1 to MAX_SLOTS', () => {
    expect(parseSlots('Max parallel', '1')).toBe(1);
    expect(parseSlots('Max parallel', ' 3 ')).toBe(3);
    expect(parseSlots('Max parallel', String(MAX_SLOTS))).toBe(MAX_SLOTS);
  });
  it('rejects empty, zero, fractions and too large values with the field name', () => {
    for (const v of ['', '0', '1.5', 'abc', String(MAX_SLOTS + 1)]) expect(() => parseSlots('Max per project', v)).toThrow(/^Max per project must be/);
  });
});

describe('perProjectNote', () => {
  it('only notes a per-project limit above the app-wide one', () => {
    expect(perProjectNote(2, 2)).toBeNull();
    expect(perProjectNote(3, 1)).toBeNull();
    expect(perProjectNote(2, 4)).toMatch(/never gets more than 2/);
  });
});
