import { execFile } from 'node:child_process';

export interface ExecResult {
  stdout: string;
  stderr: string;
  /** Exit code; 127 when the binary could not be started, 124 on timeout/abort. */
  code: number;
}

export interface ExecOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Written to stdin. */
  input?: string;
}

export const LOCAL_TIMEOUT_MS = 120_000;
export const NETWORK_TIMEOUT_MS = 300_000;

const STRIPPED_ENV = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
]);

/** Environment for git/gh children: repo-redirecting variables removed, prompts disabled. */
export function cleanEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (STRIPPED_ENV.has(k) || /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k)) continue;
    env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GH_PROMPT_DISABLED = '1';
  if (!base.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
  return env;
}

/** Run `file args` in `cwd` without a shell. Never rejects; failures are reported via `code`. */
export function exec(file: string, args: string[], cwd: string, opts: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { cwd, env: cleanEnv(), maxBuffer: 256 * 1024 * 1024, windowsHide: true, timeout: opts.timeoutMs ?? LOCAL_TIMEOUT_MS, signal: opts.signal },
      (err, stdout, stderr) => {
        if (!err) return resolve({ stdout, stderr, code: 0 });
        const e = err as { code?: unknown; killed?: boolean; name?: string };
        const code = typeof e.code === 'number' ? e.code : e.killed || e.name === 'AbortError' || e.code === 'ABORT_ERR' ? 124 : 127;
        resolve({ stdout: stdout ?? '', stderr: stderr || err.message, code });
      },
    );
    if (opts.input !== undefined) {
      child.stdin?.on('error', () => {});
      child.stdin?.end(opts.input);
    }
  });
}

/** A workspace invariant was violated (HEAD drift, baseRef no longer an ancestor, …). */
export class WorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

export class GitError extends Error {
  constructor(
    readonly args: string[],
    readonly result: ExecResult,
  ) {
    super(`git ${args[0] === '-c' ? '…' : args.join(' ')} failed (exit ${result.code}): ${result.stderr.trim()}`);
    this.name = 'GitError';
  }
}

/** Run git and throw {@link GitError} on a non-zero exit. Returns stdout. */
export async function git(cwd: string, args: string[], opts: ExecOptions = {}): Promise<string> {
  const r = await exec('git', args, cwd, opts);
  if (r.code !== 0) {
    opts.signal?.throwIfAborted();
    throw new GitError(args, r);
  }
  return r.stdout;
}

/**
 * Retry policy for git commands that fail because another git process holds a lock file
 * (`index.lock`, a ref `.lock`, `config.lock`) — B-027. Delay n = min(maxDelayMs, baseDelayMs·2^(n-1)),
 * scaled by a random factor in [0.5, 1) so concurrent callers spread out.
 */
export interface GitLockRetryPolicy {
  /** Total attempts including the first (≥ 1). */
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** No retry starts once this much time (ms) has passed since the first attempt. */
  totalMs: number;
}

export const DEFAULT_GIT_LOCK_RETRY: GitLockRetryPolicy = { attempts: 6, baseDelayMs: 50, maxDelayMs: 1_000, totalMs: 5_000 };

const LOCK_ERROR = /Unable to create '[^'\n]*\.lock'|\.lock': File exists|could not lock config file|index\.lock/i;

/** True for a {@link GitError} caused by a lock file held by another git process (transient). */
export function isGitLockError(e: unknown): boolean {
  return e instanceof GitError && e.result.code !== 124 && LOCK_ERROR.test(e.result.stderr);
}

export interface GitLockRetryOptions {
  policy?: GitLockRetryPolicy;
  signal?: AbortSignal;
  /** Called before each retry (tests, logging). */
  onRetry?: (info: { attempt: number; delayMs: number; error: GitError }) => void;
}

/** Run `fn(attempt)` and retry it with backoff while it throws a lock error ({@link isGitLockError}); any other error is thrown at once. */
export async function retryOnGitLock<T>(fn: (attempt: number) => Promise<T>, opts: GitLockRetryOptions = {}): Promise<T> {
  const policy = opts.policy ?? DEFAULT_GIT_LOCK_RETRY;
  const started = Date.now();
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (e) {
      if (!isGitLockError(e) || attempt >= policy.attempts) throw e;
      const delayMs = Math.round(Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1)) * (0.5 + Math.random() / 2));
      if (Date.now() - started + delayMs > policy.totalMs) throw e;
      opts.onRetry?.({ attempt, delayMs, error: e as GitError });
      await sleep(delayMs, opts.signal);
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Abstraction over the GitHub CLI so tests need neither `gh` nor network. */
export interface GhClient {
  /** True when `gh` is installed (and usable). */
  available(cwd: string, signal?: AbortSignal): Promise<boolean>;
  /** Create a PR for `branch` and return its URL. Throws on failure. */
  createPullRequest(input: { cwd: string; branch: string; title: string; body: string; base?: string; signal?: AbortSignal }): Promise<string>;
}

export const defaultGhClient: GhClient = {
  async available(cwd, signal) {
    return (await exec('gh', ['--version'], cwd, { signal, timeoutMs: 30_000 })).code === 0;
  },
  async createPullRequest({ cwd, branch, title, body, base, signal }) {
    const args = ['pr', 'create', '--head', branch, ...(base ? ['--base', base] : []), '--title', title, '--body-file', '-'];
    const r = await exec('gh', args, cwd, {
      signal,
      timeoutMs: NETWORK_TIMEOUT_MS,
      input: body,
    });
    if (r.code !== 0) {
      signal?.throwIfAborted();
      throw new Error(`gh pr create failed: ${r.stderr.trim()}`);
    }
    const url = r.stdout.trim().split(/\s+/).filter((s) => /^https?:\/\//.test(s)).pop();
    if (!url) throw new Error(`gh pr create returned no URL: ${r.stdout.trim()}`);
    return url;
  },
};

/**
 * Build a GitHub-style compare link from an https/ssh/git remote URL (or scp-style `user@host:path`).
 * Userinfo (user, password, token) is always dropped. Returns null if the remote cannot be parsed.
 */
export function compareUrlFromRemote(remote: string, branch: string, base?: string): string | null {
  const raw = remote.trim();
  let host: string | undefined;
  let path: string | undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return null;
    }
    if (!['http:', 'https:', 'ssh:', 'git:'].includes(u.protocol)) return null;
    // Keep a port only for web protocols; an ssh port is not the web port.
    host = u.protocol === 'http:' || u.protocol === 'https:' ? u.host : u.hostname;
    path = decodeURIComponent(u.pathname).replace(/^\/+/, '');
  } else {
    const m = /^(?:[^/]*@)?(\[[^\]]+\]|[^/:@]+):(.+)$/.exec(raw);
    if (!m) return null;
    host = m[1];
    path = m[2];
  }
  if (!host || !path) return null;
  path = path.replace(/\/+$/, '').replace(/\.git$/, '');
  if (!/^[^/]+\/.+$/.test(path)) return null;
  const enc = (r: string) => r.split('/').map(encodeURIComponent).join('/');
  const ref = base ? `${enc(base)}...${enc(branch)}` : enc(branch);
  const repo = path.split('/').map(encodeURIComponent).join('/');
  return `https://${host}/${repo}/compare/${ref}?expand=1`;
}
