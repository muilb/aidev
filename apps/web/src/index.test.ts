import { describe as d, expect, it } from 'vitest';
import { describe } from './index.js';

d('web placeholder', () => {
  it('builds and runs', () => {
    expect(describe()).toContain('aidev-web');
  });
});
