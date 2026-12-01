import { describe as d, expect, it } from 'vitest';
import { describe } from './index.js';

d('server placeholder', () => {
  it('builds and runs', () => {
    expect(describe()).toContain('aidev-server');
  });
});
