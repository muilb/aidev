import { describe, expect, it } from 'vitest';
import { isBoardAction, isTypingTarget, nextSessionId, shortcutFor } from './shortcuts';

const body = { tagName: 'BODY', isContentEditable: false };

describe('shortcutFor', () => {
  it('maps n, j, k, a outside text fields', () => {
    expect(shortcutFor({ key: 'n', target: body })).toBe('new-session');
    expect(shortcutFor({ key: 'j', target: body })).toBe('next-session');
    expect(shortcutFor({ key: 'k', target: body })).toBe('prev-session');
    expect(shortcutFor({ key: 'a', target: body })).toBe('approve');
  });

  it('o opens the selected session; on the Live board every action but "new session" belongs to the board (B-105)', () => {
    expect(shortcutFor({ key: 'o', target: body })).toBe('open');
    expect((['new-session', 'next-session', 'prev-session', 'approve', 'open'] as const).map(isBoardAction)).toEqual([false, true, true, true, true]);
  });

  it('accepts upper case (Shift or Caps Lock)', () => {
    expect(shortcutFor({ key: 'N', target: body })).toBe('new-session');
    expect(shortcutFor({ key: 'A', target: null })).toBe('approve');
  });

  it('ignores keys typed into input, textarea, select and contentEditable', () => {
    for (const tagName of ['INPUT', 'textarea', 'SELECT']) {
      expect(shortcutFor({ key: 'n', target: { tagName } })).toBeNull();
    }
    expect(shortcutFor({ key: 'a', target: { tagName: 'DIV', isContentEditable: true } })).toBeNull();
  });

  it('ignores keys with Ctrl, Meta or Alt', () => {
    expect(shortcutFor({ key: 'n', ctrlKey: true, target: body })).toBeNull();
    expect(shortcutFor({ key: 'j', metaKey: true, target: body })).toBeNull();
    expect(shortcutFor({ key: 'k', altKey: true, target: body })).toBeNull();
  });

  it('returns null for other keys and multi-character keys', () => {
    expect(shortcutFor({ key: 'x', target: body })).toBeNull();
    expect(shortcutFor({ key: 'Enter', target: body })).toBeNull();
    expect(shortcutFor({ key: 'ArrowDown', target: body })).toBeNull();
  });
});

describe('isTypingTarget', () => {
  it('is false for no target and for ordinary elements', () => {
    expect(isTypingTarget(null)).toBe(false);
    expect(isTypingTarget({ tagName: 'BUTTON' })).toBe(false);
  });
});

describe('nextSessionId', () => {
  const ids = ['a', 'b', 'c'];

  it('steps forward and backward', () => {
    expect(nextSessionId(ids, 'a', 1)).toBe('b');
    expect(nextSessionId(ids, 'b', -1)).toBe('a');
  });

  it('wraps around at both ends', () => {
    expect(nextSessionId(ids, 'c', 1)).toBe('a');
    expect(nextSessionId(ids, 'a', -1)).toBe('c');
  });

  it('starts from the first or last id when the current one is not in the list', () => {
    expect(nextSessionId(ids, 'zzz', 1)).toBe('a');
    expect(nextSessionId(ids, undefined, -1)).toBe('c');
  });

  it('returns null for an empty list and works with one session', () => {
    expect(nextSessionId([], 'a', 1)).toBeNull();
    expect(nextSessionId(['only'], 'only', 1)).toBe('only');
  });
});
