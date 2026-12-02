import { describe, expect, it } from 'vitest';
import { classifyAgentError, extractModelName, formatAgentError, OutputTail, redactSecrets } from '../../src/index.js';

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

  it('detects model-unavailable errors, including behind a vendor prefix (B-003)', () => {
    const real = 'codex: Project `proj_TEST` does not have access to model `gpt-5.4`';
    expect(classifyAgentError(real)).toBe('model');
    expect(formatAgentError(real)).toBe(`model: ${real}`);
    for (const m of [
      'API Error: 404 {"error":{"type":"model_not_found"}}',
      'The model `foo-9` does not exist or you do not have access to it',
      'This feature is not supported with the selected model',
      'Invalid model: gpt-nope',
    ]) {
      expect(classifyAgentError(m), m).toBe('model');
    }
  });

  it('keeps quota/auth first and does not over-match model errors (B-003)', () => {
    expect(classifyAgentError('rate limit exceeded for model `gpt-5.4`')).toBe('quota');
    expect(classifyAgentError('Invalid API key for model `x`')).toBe('auth');
    expect(classifyAgentError('quota: already prefixed', 'model')).toBe('model'); // explicit hint wins, as before
    expect(formatAgentError('quota: x does not have access to model `m`')).toBe('quota: x does not have access to model `m`');
    expect(formatAgentError('model: already')).toBe('model: already');
    for (const m of ['file model.ts does not exist', 'the model layer is fine', 'tests are not supported on this platform']) {
      expect(classifyAgentError(m), m).toBe('other');
    }
  });

  it('extracts the model name from backticks', () => {
    expect(extractModelName('codex: Project `proj_TEST` does not have access to model `gpt-5.4`')).toBe('gpt-5.4');
    expect(extractModelName('no name here')).toBeUndefined();
  });
});
