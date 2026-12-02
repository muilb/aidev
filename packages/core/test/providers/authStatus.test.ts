import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { codexCliScript, findOnPath, getAuthStatuses, getClaudeAuthStatus, getCodexAuthStatus, getCopilotAuthStatus } from '../../src/index.js';

const home = '/home/u';
const files = (map: Record<string, string>) => ({
  exists: (p: string) => p in map,
  readFile: (p: string) => {
    if (!(p in map)) throw new Error('ENOENT');
    return map[p]!;
  },
});

describe('Claude auth status', () => {
  it('API key from env: presence only, never the value', async () => {
    const s = await getClaudeAuthStatus({ env: { ANTHROPIC_API_KEY: 'sk-ant-secret' }, homeDir: home, ...files({}) });
    expect(s).toMatchObject({ provider: 'claude', status: 'ok', apiKeyEnv: 'ANTHROPIC_API_KEY' });
    expect(JSON.stringify(s)).not.toContain('sk-ant-secret');
  });

  it('Claude Code login (credentials file)', async () => {
    const s = await getClaudeAuthStatus({ env: {}, homeDir: home, platform: 'linux', ...files({ [join(home, '.claude', '.credentials.json')]: '{}' }) });
    expect(s.status).toBe('ok');
  });

  it('honours CLAUDE_CONFIG_DIR', async () => {
    const s = await getClaudeAuthStatus({ env: { CLAUDE_CONFIG_DIR: '/cfg' }, homeDir: home, ...files({ [join('/cfg', '.credentials.json')]: '{}' }) });
    expect(s.status).toBe('ok');
  });

  it('macOS keychain login: account info is enough', async () => {
    const f = files({ [join(home, '.claude.json')]: JSON.stringify({ oauthAccount: { emailAddress: 'x' } }) });
    expect((await getClaudeAuthStatus({ env: {}, homeDir: home, platform: 'darwin', ...f })).status).toBe('ok');
    expect((await getClaudeAuthStatus({ env: {}, homeDir: home, platform: 'linux', ...f })).status).toBe('unknown');
  });

  it('credentials from settings (apiKeyHelper / env) are unknown, not missing', async () => {
    const helper = files({ [join(home, '.claude', 'settings.json')]: JSON.stringify({ apiKeyHelper: '/bin/get-key' }) });
    expect((await getClaudeAuthStatus({ env: {}, homeDir: home, platform: 'linux', ...helper })).status).toBe('unknown');
    const envKey = files({ [join(home, '.claude', 'settings.json')]: JSON.stringify({ env: { ANTHROPIC_API_KEY: 'sk-x' } }) });
    const s = await getClaudeAuthStatus({ env: {}, homeDir: home, platform: 'linux', ...envKey });
    expect(s.status).toBe('unknown');
    expect(JSON.stringify(s)).not.toContain('sk-x');
  });

  it('cloud providers are unknown', async () => {
    expect((await getClaudeAuthStatus({ env: { CLAUDE_CODE_USE_BEDROCK: '1' }, homeDir: home, ...files({}) })).status).toBe('unknown');
  });

  it('missing', async () => {
    const s = await getClaudeAuthStatus({ env: {}, homeDir: home, ...files({ [join(home, '.claude.json')]: '{"userID":"x"}' }) });
    expect(s.status).toBe('missing');
    expect(s.detail).toMatch(/ANTHROPIC_API_KEY/);
  });
});

describe('Codex auth status', () => {
  const noCli = async () => undefined;

  it('API key from env', async () => {
    const s = await getCodexAuthStatus({ env: { OPENAI_API_KEY: 'sk-secret' }, homeDir: home, ...files({}), codexLoginStatus: noCli });
    expect(s).toMatchObject({ status: 'ok', apiKeyEnv: 'OPENAI_API_KEY' });
    expect(JSON.stringify(s)).not.toContain('sk-secret');
  });

  it('auth.json in CODEX_HOME / ~/.codex', async () => {
    expect((await getCodexAuthStatus({ env: {}, homeDir: home, ...files({ [join(home, '.codex', 'auth.json')]: '{}' }), codexLoginStatus: noCli })).status).toBe('ok');
    expect((await getCodexAuthStatus({ env: { CODEX_HOME: '/ch' }, homeDir: home, ...files({ [join('/ch', 'auth.json')]: '{}' }), codexLoginStatus: noCli })).status).toBe(
      'ok',
    );
  });

  it('falls back to `codex login status` and does not forward its output', async () => {
    const ok = await getCodexAuthStatus({
      env: {},
      homeDir: home,
      ...files({}),
      codexLoginStatus: async () => ({ code: 0, stdout: 'Logged in using an API key - sk-proj-***ABCD\n', stderr: '' }),
    });
    expect(ok.status).toBe('ok');
    expect(ok.detail).not.toContain('sk-proj');
    const missing = await getCodexAuthStatus({ env: {}, homeDir: home, ...files({}), codexLoginStatus: async () => ({ code: 1, stdout: 'Not logged in\n', stderr: '' }) });
    expect(missing.status).toBe('missing');
    const weird = await getCodexAuthStatus({ env: {}, homeDir: home, ...files({}), codexLoginStatus: async () => ({ code: 2, stdout: '', stderr: 'boom' }) });
    expect(weird.status).toBe('unknown');
  });

  it('missing when nothing can be found and the CLI is unavailable', async () => {
    const s = await getCodexAuthStatus({ env: {}, homeDir: home, ...files({}), codexLoginStatus: noCli });
    expect(s.status).toBe('missing');
    expect(s.detail).toMatch(/codex login/);
  });

  it('both at once', async () => {
    const r = await getAuthStatuses({ env: { ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'b' }, homeDir: home, ...files({}), codexLoginStatus: noCli });
    expect(r.claude.status).toBe('ok');
    expect(r.codex.status).toBe('ok');
  });

  it('locates the installed Codex CLI launcher', () => {
    expect(codexCliScript()).toMatch(/codex[\\/]bin[\\/]codex\.js$/);
  });
});

describe('Copilot auth status (B-069)', () => {
  const onPath = files({ [join('/usr/bin', 'copilot')]: '' });
  const env = (extra: Record<string, string> = {}) => ({ PATH: '/usr/bin', ...extra });

  it('CLI not found → missing', async () => {
    const s = await getCopilotAuthStatus({ env: { PATH: '/nowhere' }, platform: 'linux', ...onPath });
    expect(s).toMatchObject({ provider: 'copilot', status: 'missing' });
    expect(s.detail).toMatch(/AIDEV_COPILOT_BIN/);
  });

  it('AIDEV_COPILOT_BIN path is checked as given', async () => {
    const f = files({ '/opt/copilot': '' });
    expect((await getCopilotAuthStatus({ env: { AIDEV_COPILOT_BIN: '/opt/copilot' }, platform: 'linux', ...f })).status).toBe('unknown');
  });

  it('token variable in CLI precedence order: presence only, never the value', async () => {
    const s = await getCopilotAuthStatus({ env: env({ GITHUB_TOKEN: 'github_pat_secretvalue', COPILOT_GITHUB_TOKEN: 'gho_secretvalue' }), platform: 'linux', ...onPath });
    expect(s).toMatchObject({ status: 'ok', apiKeyEnv: 'COPILOT_GITHUB_TOKEN' });
    expect(JSON.stringify(s)).not.toContain('secretvalue');
  });

  it('classic PAT (ghp_) is not accepted by the CLI → missing', async () => {
    const s = await getCopilotAuthStatus({ env: env({ GH_TOKEN: 'ghp_classicsecret' }), platform: 'linux', ...onPath });
    expect(s).toMatchObject({ status: 'missing', apiKeyEnv: 'GH_TOKEN' });
    expect(JSON.stringify(s)).not.toContain('classicsecret');
  });

  it('CLI found, no token: unknown (stored logins cannot be checked without a prompt)', async () => {
    const s = await getCopilotAuthStatus({ env: env(), platform: 'linux', ...onPath });
    expect(s.status).toBe('unknown');
    expect(s.detail).toMatch(/copilot login/);
  });

  it('PATHEXT on Windows', () => {
    expect(findOnPath('copilot', { Path: 'C:\\bin', PATHEXT: '.EXE;.CMD' }, 'win32', (p) => p === join('C:\\bin', 'copilot.CMD'))).toBe(true);
  });

  it('getAuthStatuses includes copilot', async () => {
    const r = await getAuthStatuses({ env: { PATH: '/nowhere' }, homeDir: home, ...files({}), codexLoginStatus: async () => undefined });
    expect(r.copilot.provider).toBe('copilot');
  });
});
