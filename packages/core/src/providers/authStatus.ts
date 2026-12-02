/**
 * Login status for the Settings screen (SPEC §8, D-11, D-58).
 *
 * Only checks that spend no tokens: environment variables (presence only — values are never
 * read into the result), the files the CLIs keep their login in, and `codex login status`.
 * A token that exists may still be expired or revoked, so `ok` means "a login appears to exist".
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { copilotCommand } from './copilot.js';

export type AuthState = 'ok' | 'missing' | 'unknown';

export interface AuthStatus {
  provider: 'claude' | 'codex' | 'copilot';
  status: AuthState;
  /** Human-readable, never contains a secret. */
  detail: string;
  /** Which API-key variable is set, if any (name only). */
  apiKeyEnv?: string;
}

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface AuthCheckDeps {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  exists?: (p: string) => boolean;
  readFile?: (p: string) => string;
  /** Runs `codex login status`; undefined when the CLI cannot be run. */
  codexLoginStatus?: () => Promise<CommandResult | undefined>;
}

function present(env: NodeJS.ProcessEnv, name: string): boolean {
  return typeof env[name] === 'string' && env[name]!.trim() !== '';
}

export async function getClaudeAuthStatus(deps: AuthCheckDeps = {}): Promise<AuthStatus> {
  const env = deps.env ?? process.env;
  const home = deps.homeDir ?? homedir();
  const platform = deps.platform ?? process.platform;
  const exists = deps.exists ?? existsSync;
  const readFile = deps.readFile ?? ((p: string) => readFileSync(p, 'utf8'));

  for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN']) {
    if (present(env, name)) return { provider: 'claude', status: 'ok', apiKeyEnv: name, detail: `${name} is set (value not shown)` };
  }
  for (const name of ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
    if (present(env, name) && env[name] !== '0') {
      return { provider: 'claude', status: 'unknown', detail: `${name} is set: cloud-provider credentials cannot be checked here` };
    }
  }
  const configDir = env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
  if (exists(join(configDir, '.credentials.json'))) {
    return { provider: 'claude', status: 'ok', detail: 'Claude Code login found' };
  }
  // Credentials can also come from settings (apiKeyHelper, or a key/token in `env`): not checkable here.
  for (const f of [join(configDir, 'settings.json'), join(configDir, 'settings.local.json')]) {
    try {
      if (!exists(f)) continue;
      const st = JSON.parse(readFile(f)) as { apiKeyHelper?: unknown; env?: Record<string, unknown> };
      const envKeys = Object.keys(st.env ?? {});
      if (st.apiKeyHelper || envKeys.some((k) => /^(?:ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY))$/.test(k))) {
        return { provider: 'claude', status: 'unknown', detail: 'Claude Code settings provide credentials (apiKeyHelper or env); they cannot be checked here' };
      }
    } catch {
      // unreadable / not JSON: ignore
    }
  }
  let account = false;
  for (const f of [join(env.CLAUDE_CONFIG_DIR?.trim() || home, '.claude.json'), join(configDir, '.claude.json')]) {
    try {
      if (exists(f) && (JSON.parse(readFile(f)) as { oauthAccount?: unknown }).oauthAccount) account = true;
    } catch {
      // unreadable / not JSON: ignore
    }
  }
  if (account) {
    return platform === 'darwin'
      ? { provider: 'claude', status: 'ok', detail: 'Claude Code login found (credentials in the macOS Keychain)' }
      : { provider: 'claude', status: 'unknown', detail: 'Claude Code account info found, but no stored credentials could be checked' };
  }
  return {
    provider: 'claude',
    status: 'missing',
    detail: 'No Claude Code login found and ANTHROPIC_API_KEY is not set. Run `claude` and log in, or set ANTHROPIC_API_KEY.',
  };
}

export async function getCodexAuthStatus(deps: AuthCheckDeps = {}): Promise<AuthStatus> {
  const env = deps.env ?? process.env;
  const home = deps.homeDir ?? homedir();
  const exists = deps.exists ?? existsSync;

  for (const name of ['OPENAI_API_KEY', 'CODEX_API_KEY']) {
    if (present(env, name)) return { provider: 'codex', status: 'ok', apiKeyEnv: name, detail: `${name} is set (value not shown)` };
  }
  const codexHome = env.CODEX_HOME?.trim() || join(home, '.codex');
  if (exists(join(codexHome, 'auth.json'))) return { provider: 'codex', status: 'ok', detail: 'Codex CLI login found' };

  // Credentials may live in the OS keyring: ask the CLI (no tokens spent). Its output is not
  // forwarded because it can include a masked key.
  let r: CommandResult | undefined;
  try {
    r = await (deps.codexLoginStatus ?? runCodexLoginStatus)();
  } catch {
    r = undefined;
  }
  if (r) {
    const text = `${r.stdout}\n${r.stderr}`;
    if (r.code === 0 && /logged in/i.test(text) && !/not logged in/i.test(text)) {
      return { provider: 'codex', status: 'ok', detail: 'Codex CLI reports a login (`codex login status`)' };
    }
    if (/not logged in/i.test(text)) {
      return { provider: 'codex', status: 'missing', detail: 'Codex CLI is not logged in. Run `codex login`, or set OPENAI_API_KEY.' };
    }
    return { provider: 'codex', status: 'unknown', detail: '`codex login status` gave an unexpected answer' };
  }
  return {
    provider: 'codex',
    status: 'missing',
    detail: 'No Codex CLI login found and OPENAI_API_KEY is not set. Run `codex login`, or set OPENAI_API_KEY.',
  };
}

/** Whether `command` resolves to a file: a path as given, otherwise on PATH (with PATHEXT on Windows). */
export function findOnPath(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, exists: (p: string) => boolean): boolean {
  if (isAbsolute(command) || /[\\/]/.test(command)) return exists(command);
  const exts = platform === 'win32' ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)] : [''];
  const dirs = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : delimiter).filter(Boolean);
  return dirs.some((d) => exts.some((e) => exists(join(d, command + e))));
}

/**
 * Copilot CLI (B-069). @github/copilot 1.0.118 has no login-status command: `copilot login` keeps its
 * token in the system credential store, and the CLI otherwise reads COPILOT_GITHUB_TOKEN, GH_TOKEN,
 * GITHUB_TOKEN (in that order) or a GitHub CLI login. Classic PATs (`ghp_`) are rejected by the CLI.
 * So: CLI missing → missing; a token variable → ok (classic PAT → missing); else unknown.
 */
export async function getCopilotAuthStatus(deps: AuthCheckDeps = {}): Promise<AuthStatus> {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const exists = deps.exists ?? existsSync;
  const { command } = copilotCommand(env);
  if (!findOnPath(command, env, platform, exists)) {
    return { provider: 'copilot', status: 'missing', detail: `Copilot CLI not found ("${command}"). Install @github/copilot or set AIDEV_COPILOT_BIN.` };
  }
  for (const name of ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']) {
    if (!present(env, name)) continue;
    if (env[name]!.trim().startsWith('ghp_')) {
      return { provider: 'copilot', status: 'missing', apiKeyEnv: name, detail: `${name} holds a classic personal access token, which Copilot CLI does not accept (value not shown). Use a fine-grained token with "Copilot Requests" or run \`copilot login\`.` };
    }
    return { provider: 'copilot', status: 'ok', apiKeyEnv: name, detail: `${name} is set (value not shown)` };
  }
  return {
    provider: 'copilot',
    status: 'unknown',
    detail: 'Copilot CLI found; a `copilot login` / `gh auth login` session cannot be checked without running a prompt. Run `copilot login` if Copilot turns fail with auth:.',
  };
}

export async function getAuthStatuses(deps: AuthCheckDeps = {}): Promise<{ claude: AuthStatus; codex: AuthStatus; copilot: AuthStatus }> {
  const [claude, codex, copilot] = await Promise.all([getClaudeAuthStatus(deps), getCodexAuthStatus(deps), getCopilotAuthStatus(deps)]);
  return { claude, codex, copilot };
}

/**
 * Path of the `codex` launcher installed with @openai/codex-sdk, if resolvable. Uses
 * `require.resolve.paths` + createRequire (works on every Node 20; `import.meta.resolve` is
 * only synchronous from 20.6, and the SDK's `exports` has no `require` condition).
 */
export function codexCliScript(): string | undefined {
  try {
    const req = createRequire(import.meta.url);
    for (const dir of req.resolve.paths('@openai/codex-sdk') ?? []) {
      const sdkPkg = join(dir, '@openai', 'codex-sdk', 'package.json');
      if (!existsSync(sdkPkg)) continue;
      const pkg = createRequire(sdkPkg).resolve('@openai/codex/package.json');
      const script = join(dirname(pkg), 'bin', 'codex.js');
      if (existsSync(script)) return script;
    }
  } catch {
    // not installed
  }
  return undefined;
}

/** `node <codex.js> login status` with a 10 s timeout. */
export function runCodexLoginStatus(timeoutMs = 10_000): Promise<CommandResult | undefined> {
  const script = codexCliScript();
  if (!script) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(process.execPath, [script, 'login', 'status'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, windowsHide: true });
    } catch {
      resolve(undefined);
      return;
    }
    child.stdout?.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.once('error', () => resolve(undefined));
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}
