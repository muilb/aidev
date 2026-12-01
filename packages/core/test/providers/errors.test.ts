import { describe, expect, it } from 'vitest';
import { classifyAgentError, formatAgentError, OutputTail, redactSecrets } from '../../src/index.js';

describe('agent error classification', () => {
  it('detects quota and auth errors', () => {
    for (const m of ["You've hit your limit · resets 5pm", 'API Error: 429 rate_limit_error', 'HTTP 429', 'status: 429', '429 Too Many Requests', 'insufficient_quota', 'usage limit reached']) {
      expect(classifyAgentError(m), m).toBe('quota');
    }
    for (const m of ['Error: Not logged in', 'Invalid API key · Please run /login', 'status 401', '401 Unauthorized', 'authentication_failed']) {
      expect(classifyAgentError(m), m).toBe('auth');
    }
  });

  it('does not match bare numbers or loose words inside unrelated text', () => {
    for (const m of [
      'test failed at line 429',
      'expected 401 items, got 400',
      'build took 1429 ms',
      'module billing not found',
      'file src/limits.ts has a syntax error',
    ]) {
      expect(classifyAgentError(m), m).toBe('other');
    }
  });

  it('redacts keys and tokens', () => {
    const raw = 'key sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV token=abc123secret Authorization: Bearer eyJabc.def ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345 password: hunter22';
    const r = redactSecrets(raw);
    for (const secret of ['sk-ant-api03', 'abc123secret', 'eyJabc.def', 'ghp_ABCDEF', 'hunter22']) expect(r).not.toContain(secret);
    expect(formatAgentError(`claude: failed ${raw}`)).not.toContain('sk-ant');
    const t = new OutputTail();
    t.push('OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz\n');
    expect(t.value).not.toContain('sk-proj');
  });
});
