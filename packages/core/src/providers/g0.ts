/**
 * G0 — the PreToolUse guard for the Claude implementer (SPEC §5, D-19, D-56, D-58, D-62…).
 *
 *  - File tools (Write / Edit / MultiEdit / NotebookEdit): definite check of the target path.
 *    The path is trimmed, `~` expanded, then resolved segment by segment with lstat/readlink
 *    (symlinks — also dangling ones — before `..`, as the OS does), and compared with the
 *    worktree: no writes outside it, none to protected files, none into the app's data dir.
 *  - Shell tools (Bash / PowerShell / Monitor): best effort. The command is lexed (shellLex.ts);
 *    deny rules look at command-position words, not raw text, so quoted strings, commit
 *    messages and heredoc bodies do not trigger them. Write targets (redirects, operands of
 *    file-writing commands, `-o`-style options) get the same path checks as file tools.
 *    `sh -c`, `eval`, `pwsh -Command`, `cmd /c` strings and `$(…)` substitutions are checked
 *    recursively. Scripts that write files themselves are invisible here; the integrity gate
 *    and the `.aidev/**` checksum are the backstop (D-19).
 *  - MCP tools (`mcp__*`) are denied.
 *  - Write scope (B-035, `writeScopes`): a write target that passed the checks above must also match a glob of
 *    every scope list (`write_scope`). It only narrows: protected paths stay blocked inside the scope. `bash: false`
 *    denies the shell tools outright.
 *
 * Everything except `createG0Hook` is pure (filesystem access only through the injectable
 * `fs`), so the rules are unit-testable without the SDK.
 */
import { lstatSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import * as nodePath from 'node:path';
import type { HookCallback, HookCallbackMatcher, HookJSONOutput, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import { matchesAny } from '../gates/glob.js';
import { aidevHome } from '../paths.js';
import { parseShell, SUB_MARK, type ShellSegment } from './shellLex.js';
import type { AgentEvent } from './types.js';

/** Longer commands are blocked outright (bounded work per check). */
export const MAX_COMMAND_LENGTH = 20_000;
/** User regexes from Settings only ever see this many characters of a command. */
export const MAX_CUSTOM_RULE_INPUT = 2_000;
const MAX_DEPTH = 4;

// ------------------------------------------------------------------ types

export type G0Rule = 'denylist' | 'outside_worktree' | 'protected_path' | 'write_scope';

export type G0Decision =
  | { allowed: true }
  | { allowed: false; rule: G0Rule; reason: string; ruleId?: string; path?: string };

export interface G0BlockedCall {
  toolName: string;
  toolInput: unknown;
  toolUseId?: string;
  rule: G0Rule;
  reason: string;
  ruleId?: string;
  path?: string;
}

/** One simple command after lexing, with env assignments, keywords and wrappers removed. */
export interface CommandView {
  /** Lower-cased basename of the program (`.exe` dropped). Contains SUB_MARK for `$(…)`. */
  name: string;
  args: string[];
  /** stdin is a pipe. */
  piped: boolean;
  /** Run through `xargs`. */
  viaXargs: boolean;
  /** The words joined by spaces (input for user regexes). */
  text: string;
}

export interface RuleContext {
  /** Does this word name an existing path (relative to the command's directory)? */
  exists(word: string): boolean;
  /** Is this word `/`, `~`, `$HOME`, a drive root, possibly followed by `/*`? */
  isRootOrHome(word: string): boolean;
}

export interface DenyRule {
  id: string;
  description: string;
  /** true or a specific reason string when the command must be blocked. */
  match: (cmd: CommandView, ctx: RuleContext) => boolean | string;
}

/** A string is a case-insensitive regex source (Settings). Matched against each command's text. */
export type DenyRuleInput = string | RegExp | { id?: string; pattern: string | RegExp; description?: string };

export interface G0Fs {
  /** 'symlink' | 'other' for an existing entry (not following a final symlink), undefined if missing. */
  lstat(p: string): 'symlink' | 'other' | undefined;
  readlink(p: string): string;
}

export interface G0Options {
  /** The task worktree (agent cwd). */
  worktree: string;
  /** Replaces the default deny rules. */
  denylist?: readonly (DenyRule | DenyRuleInput)[];
  /** Added to the deny rules (e.g. the user's list from Settings). */
  extraDenylist?: readonly DenyRuleInput[];
  /** Replaces DEFAULT_PROTECTED_PATHS. */
  protectedPaths?: readonly string[];
  extraProtectedPaths?: readonly string[];
  /** Paths that stay writable although a protected glob matches. Default DEFAULT_PROTECTED_EXCEPTIONS. */
  protectedExceptions?: readonly string[];
  /** Absolute paths outside the worktree that shell commands may write (default: null devices). */
  writableOutside?: readonly string[];
  /** The app's data dir; nothing may touch it except the task's own worktree. Default aidevHome(). */
  appHome?: string;
  /** Path semantics. Default `process.platform`. */
  platform?: NodeJS.Platform;
  /** Compare paths case-insensitively. Default: true on win32 and darwin. */
  caseInsensitive?: boolean;
  /** Default: node:fs lstatSync / readlinkSync. */
  fs?: G0Fs;
  /** Used to expand `~` / `$HOME`. Default `os.homedir()`. */
  homeDir?: string;
  /**
   * Write scope (B-035): every write target, as a worktree-relative `/` path, must match a glob (`gates/glob.ts`) of
   * each list; otherwise `write_scope`. Unset = no scope; `[[]]` = nothing writable. Applied after the
   * worktree / protected checks, so it never allows what they block.
   */
  writeScopes?: readonly (readonly string[])[];
  /** false: shell tools (Bash / PowerShell / Monitor) are denied (`denylist`, ruleId `shell-disabled`). */
  bash?: boolean;
}

// ------------------------------------------------------------------ defaults

/** Paths (relative to the worktree, `/`-separated globs) that the agent must not modify. */
export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  '.aidev/**',
  '.git/**',
  '.gitmodules',
  '**/.env*',
  // CI configuration
  '.github/**',
  '.gitlab-ci.yml',
  '.gitlab/**',
  '.circleci/**',
  'Jenkinsfile',
  '.jenkins/**',
  '.travis.yml',
  'azure-pipelines.yml',
  '.azure-pipelines/**',
  'bitbucket-pipelines.yml',
  '.buildkite/**',
  '.drone.yml',
  '.woodpecker.yml',
  '.woodpecker/**',
  'appveyor.yml',
  '.appveyor.yml',
  // Hooks and agent configuration that would run code or widen tools on later runs.
  '.husky/**',
  '.claude/**',
  '.mcp.json',
];

/** Example env files are documentation, not secrets. */
export const DEFAULT_PROTECTED_EXCEPTIONS: readonly string[] = ['**/.env.example', '**/.env.sample', '**/.env.template'];

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell']);
const INTERPRETERS = /^(?:python[\d.]*|node|nodejs|perl|ruby|php|deno|bun)$/;

function isFlag(w: string): boolean {
  return w.length > 1 && w.startsWith('-');
}

/** git: a reason when the command would change state shared with the main repository. */
function gitDeny(args: string[], ctx: RuleContext): string | undefined {
  let i = 0;
  while (i < args.length && isFlag(args[i]!)) {
    const f = args[i]!;
    if (f === '-c') {
      const key = (args[i + 1] ?? '').split('=')[0]!.toLowerCase();
      if (/^(?:core|alias|credential|include|includeif|filter|url|protocol|uploadpack|receivepack|sequence|diff|merge|gpg)\./.test(key)) {
        return `git -c ${key} can run arbitrary commands`;
      }
      i += 2;
    } else if (f === '-C') i += 2;
    else if (/^--(?:git-dir|work-tree|namespace|exec-path|config-env)\b/.test(f)) return `git ${f.split('=')[0]} is not allowed`;
    else i++;
  }
  const sub = args[i]?.toLowerCase();
  const rest = args.slice(i + 1);
  const flags = rest.filter(isFlag);
  const operands = rest.filter((a) => !isFlag(a));
  const shortHas = (chars: string) => flags.some((f) => /^-[a-zA-Z]+$/.test(f) && [...f.slice(1)].some((ch) => chars.includes(ch)));
  switch (sub) {
    case undefined:
      return undefined;
    case 'push':
      return 'git push is done by the app, not the agent';
    case 'pull':
      return 'git pull is not allowed (it merges/rebases remote history; use git fetch to inspect)';
    case 'update-ref':
    case 'symbolic-ref':
    case 'worktree':
    case 'filter-branch':
    case 'replace':
    case 'prune':
      return `git ${sub} changes the shared repository`;
    case 'config': {
      const write =
        flags.some((f) => /^--(?:unset|unset-all|add|replace-all|rename-section|remove-section|edit)$/.test(f) || f === '-e') ||
        ['set', 'unset', 'rename-section', 'remove-section', 'edit'].includes(operands[0] ?? '') ||
        (!['get', 'list'].includes(operands[0] ?? '') &&
          !flags.some((f) => /^--(?:get|get-all|get-regexp|get-urlmatch|get-color|get-colorbool|list)$/.test(f) || f === '-l') &&
          operands.length >= 2);
      return write ? 'git config writes are not allowed' : undefined;
    }
    case 'branch':
      if (shortHas('fDmMcCu') || flags.some((f) => /^--(?:force|move|copy|set-upstream-to|unset-upstream|edit-description)\b/.test(f))) {
        return 'git branch: moving, copying, force-deleting or re-pointing branches is not allowed';
      }
      return undefined;
    case 'remote':
      return ['add', 'set-url', 'remove', 'rm', 'rename', 'set-head', 'set-branches'].includes(operands[0] ?? '') ? 'git remote changes are not allowed' : undefined;
    case 'switch':
      return 'switching branches is not allowed (stay on aidev/<task>)';
    case 'checkout': {
      if (rest.includes('--')) return undefined; // file restore
      if (shortHas('bB') || flags.some((f) => f === '--orphan' || f === '--detach')) return 'creating/switching branches is not allowed';
      if (operands.every((o) => ctx.exists(o))) return undefined;
      return 'git checkout of another branch/commit is not allowed (use `git checkout -- <paths>` to restore files)';
    }
    case 'reflog':
      return ['expire', 'delete'].includes(operands[0] ?? '') ? 'git reflog expire/delete is not allowed' : undefined;
    case 'gc':
      return flags.some((f) => f.startsWith('--prune')) ? 'git gc --prune is not allowed' : undefined;
    case 'tag':
      return shortHas('df') || flags.some((f) => f === '--delete' || f === '--force') ? 'deleting/moving tags is not allowed' : undefined;
    // D-88: history rewrites / hidden state that break the per-iteration commits and baseRef ancestry.
    case 'stash':
      return ['list', 'show'].includes(operands[0] ?? '') ? undefined : 'git stash is not allowed (except list/show)';
    case 'reset': {
      const dd = rest.indexOf('--');
      const before = (dd >= 0 ? rest.slice(0, dd) : rest).filter((a) => !isFlag(a));
      if (before.length === 0 || before[0] === 'HEAD') return undefined;
      if (dd < 0 && before.every((o) => ctx.exists(o))) return undefined; // `git reset <paths>`
      return 'git reset to anything other than HEAD is not allowed';
    }
    case 'commit':
      return flags.some((f) => f === '--amend') ? 'git commit --amend is not allowed (history is managed by the app)' : undefined;
    case 'rebase':
    case 'cherry-pick':
    case 'merge':
      return `git ${sub} is not allowed (history is managed by the app)`;
    // B-059: hand-made objects/commits that a ref could then point at (a forged "new base"); history is the app's.
    case 'commit-tree':
    case 'mktree':
    case 'mktag':
    case 'fast-import':
      return `git ${sub} is not allowed (commits and objects are made by the app)`;
    case 'hash-object':
      return shortHas('w') || flags.includes('--stdin-paths') ? 'git hash-object -w is not allowed (objects are written by the app)' : undefined;
    case 'fetch':
      // A refspec with a destination (`<src>:<dst>`, also `+<src>:<dst>` and `--refmap`) writes a ref of the shared repo.
      // The first operand is the repository (a URL may contain `:`); the refspecs follow it.
      if (flags.some((f) => f.startsWith('--refmap')) || operands.slice(1).some((o) => o.includes(':'))) return 'git fetch into a ref (`<src>:<dst>`) is not allowed';
      return undefined;
    default:
      return undefined;
  }
}

/** Commands that are never allowed (matched on lexed command words). */
export const DEFAULT_DENYLIST: readonly DenyRule[] = [
  { id: 'privilege', description: 'privilege escalation (sudo, doas, su, runas, pkexec)', match: (c) => /^(?:sudo|doas|su|runas|pkexec)$/.test(c.name) },
  {
    id: 'rm-root',
    description: 'recursive delete of /, ~ or $HOME',
    match: (c, ctx) => c.name === 'rm' && (c.args.includes('--no-preserve-root') || c.args.some((a) => !isFlag(a) && ctx.isRootOrHome(a))),
  },
  {
    id: 'pipe-to-shell',
    description: 'piping into a shell / interpreter (curl | sh)',
    match: (c) => {
      if (!c.piped) return false;
      const operands = c.args.filter((a) => !isFlag(a));
      if (SHELLS.has(c.name)) {
        const inline = c.args.some((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a) || /^-(?:command|file|encodedcommand)$/i.test(a));
        return !inline && (operands.length === 0 || c.args.includes('-') || c.args.includes('-s'));
      }
      return INTERPRETERS.test(c.name) && (c.args.length === 0 || c.args.includes('-'));
    },
  },
  {
    id: 'exec-substitution',
    description: 'running the output of a command substitution',
    match: (c) => c.name.includes(SUB_MARK) || ((SHELLS.has(c.name) || c.name === 'source' || c.name === '.') && c.args.some((a) => a === SUB_MARK)),
  },
  { id: 'powershell-eval', description: 'PowerShell Invoke-Expression / encoded command', match: (c) => c.name === 'iex' || c.name === 'invoke-expression' || c.args.some((a) => /^-(?:e|ec|encodedcommand)$/i.test(a) && (c.name === 'pwsh' || c.name === 'powershell')) },
  { id: 'mkfs', description: 'formatting / partitioning disks', match: (c) => /^mkfs(?:\.\w+)?$/.test(c.name) || /^(?:fdisk|parted|diskpart|wipefs)$/.test(c.name) || (c.name === 'format' && c.args.some((a) => /^[a-z]:$/i.test(a))) },
  { id: 'shutdown', description: 'shutdown / reboot', match: (c) => /^(?:shutdown|reboot|halt|poweroff|stop-computer|restart-computer)$/.test(c.name) },
  { id: 'xargs-delete', description: 'deleting/moving files named on stdin (xargs rm)', match: (c) => c.viaXargs && /^(?:rm|rmdir|unlink|shred|mv|del|remove-item)$/.test(c.name) },
  { id: 'git-shared-state', description: 'git commands that change state shared with the main repository', match: (c, ctx) => (c.name === 'git' ? gitDeny(c.args, ctx) ?? false : false) },
];

const FORK_BOMB = /:\s?\(\s?\)\s?\{\s?:\s?\|\s?:\s?&\s?\}\s?;\s?:/;

/** Paths outside the worktree that shell commands may still write to. */
const DEFAULT_WRITABLE_OUTSIDE_POSIX = ['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty'];
const DEFAULT_WRITABLE_OUTSIDE_WIN = ['NUL', '\\\\.\\NUL', '$null', '/dev/null'];

// ------------------------------------------------------------------ tool tables

const FILE_WRITE_TOOLS: Record<string, readonly string[]> = {
  Write: ['file_path'],
  Edit: ['file_path'],
  MultiEdit: ['file_path'],
  NotebookEdit: ['notebook_path'],
};
const FILE_READ_TOOLS: Record<string, readonly string[]> = {
  Read: ['file_path'],
  Glob: ['path'],
  Grep: ['path'],
  LS: ['path'],
};
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor']);

function pathField(table: Record<string, readonly string[]>, toolName: string, input: unknown): string | undefined {
  const keys = table[toolName];
  if (!keys || typeof input !== 'object' || input === null) return undefined;
  for (const k of keys) {
    const v = (input as Record<string, unknown>)[k];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return undefined;
}

/** Target path of a file-writing tool call (Write / Edit / MultiEdit / NotebookEdit), if any. */
export function fileWriteToolPath(toolName: string, input: unknown): string | undefined {
  return pathField(FILE_WRITE_TOOLS, toolName, input);
}

const DELETE_COMMANDS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'rd', 'del', 'erase', 'remove-item', 'ri']);
/** Every operand is written. */
const ALL_OPERANDS = new Set([
  ...DELETE_COMMANDS,
  'touch', 'mkdir', 'md', 'truncate', 'tee', 'new-item', 'ni', 'set-content', 'sc', 'add-content', 'ac', 'out-file', 'clear-content',
]);
/** PowerShell cmdlets with named parameters whose values are not paths (`-Value`, `-Encoding`…). */
const PS_PATH_CMDLETS = new Set(['new-item', 'ni', 'set-content', 'sc', 'add-content', 'ac', 'out-file', 'clear-content']);
/** First operand is a mode/owner, the rest are written. */
const MODE_FIRST = new Set(['chmod', 'chown', 'chgrp']);
/** Only the destination is written. */
const DEST_ONLY = new Set(['cp', 'rsync', 'ln', 'install', 'copy', 'xcopy', 'robocopy', 'copy-item', 'cpi']);
/** Destination written, sources removed. */
const MOVES = new Set(['mv', 'move', 'move-item', 'mi', 'ren', 'rename', 'rename-item', 'rni']);
const GIT_PATH_SUBCOMMANDS = new Set(['rm', 'mv', 'checkout', 'restore', 'clean']);
const WRAPPERS = new Set(['command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'env', 'xargs', 'stdbuf', 'timeout', 'ionice', 'caffeinate']);
const WRAPPER_VALUE_FLAGS = new Set(['-n', '-I', '-P', '-L', '-d', '-E', '-s', '-u', '-k', '-S', '-c', '--signal', '--kill-after']);
const KEYWORDS = new Set(['if', 'then', 'do', 'else', 'elif', 'while', 'until', '!', '{', '}', 'time']);
const CD_COMMANDS = new Set(['cd', 'pushd', 'set-location', 'sl', 'chdir']);

/** Values of `-o X`, `--output X`, `--output=X` style options. */
function optionValues(args: string[], short: readonly string[], long: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (short.includes(a) || long.includes(a)) {
      if (i + 1 < args.length) out.push(args[++i]!);
    } else {
      const eq = a.indexOf('=');
      if (eq > 0 && long.includes(a.slice(0, eq))) out.push(a.slice(eq + 1));
    }
  }
  return out;
}

/** PowerShell parameters that take a value which is never a written path. */
const PS_NON_PATH_PARAMS = ['value', 'encoding', 'stream', 'itemtype', 'delimiter', 'width', 'filter', 'include', 'exclude', 'credential', 'inputobject'] as const;

function psNonPathParam(flag: string): boolean {
  const name = flag.replace(/^-+/, '').toLowerCase();
  if (!name) return false;
  // PowerShell accepts any unambiguous prefix (`-Val`); treat a prefix of exactly one known param as that param.
  const hits = PS_NON_PATH_PARAMS.filter((p) => p.startsWith(name));
  return hits.length === 1 && name.length >= 2;
}

/** Write targets of a PowerShell path cmdlet (`Set-Content`, `Out-File`, `New-Item`, …). */
export function psWriteTargets(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('-') || a === '-') {
      out.push(a);
      continue;
    }
    const colon = a.indexOf(':');
    const flag = colon > 0 ? a.slice(0, colon) : a;
    const inline = colon > 0 ? a.slice(colon + 1) : undefined;
    if (psNonPathParam(flag)) {
      if (inline === undefined) i++; // skip its value
      continue;
    }
    // Path params and unknown params: an inline value may be a path; a following value is checked as an operand.
    if (inline) out.push(inline);
  }
  return out;
}

// ------------------------------------------------------------------ globs

/** `/`-separated glob → RegExp. `**` spans segments (also zero), `*` and `?` stay within one. */
export function globToRegExp(glob: string, caseInsensitive = false): RegExp {
  const g = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === '*' && g[i + 1] === '*') {
      if (g[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else if (re.endsWith('/') && i + 2 === g.length) {
        re = `${re.slice(0, -1)}(?:/.*)?`;
        i += 1;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, caseInsensitive ? 'i' : '');
}

/** Shell pathname-expansion glob → RegExp (a leading `*`/`?`/`[` does not match a leading dot). */
export function shellGlobToRegExp(glob: string, caseInsensitive = false): RegExp {
  const parts = glob.split('/').map((seg) => {
    let re = /^[*?[]/.test(seg) ? '(?!\\.)' : '';
    for (let i = 0; i < seg.length; i++) {
      const c = seg[i]!;
      if (c === '*') re += '[^/]*';
      else if (c === '?') re += '[^/]';
      else if (c === '[') {
        const end = seg.indexOf(']', i + 2);
        if (end < 0) re += '\\[';
        else {
          let body = seg.slice(i + 1, end);
          if (body.startsWith('!')) body = `^${body.slice(1)}`;
          re += `[${body.replace(/\\/g, '\\\\')}]`;
          i = end;
        }
      } else re += c.replace(/[.+^${}()|\]\\]/g, '\\$&');
    }
    return re;
  });
  return new RegExp(`^${parts.join('/')}$`, caseInsensitive ? 'i' : '');
}

/** Heuristic ReDoS guard for user regexes: a quantified group that itself contains a quantifier, or a backreference. */
export function isUnsafeRegex(source: string): boolean {
  return /\([^)]*[*+}][^)]*\)\s*[*+{]/.test(source) || /\\[1-9]/.test(source);
}

function compileUserRule(r: DenyRuleInput, i: number): DenyRule {
  const id = typeof r === 'object' && !(r instanceof RegExp) && r.id ? r.id : `custom-${i + 1}`;
  const src = typeof r === 'string' ? r : r instanceof RegExp ? r.source : typeof r.pattern === 'string' ? r.pattern : r.pattern.source;
  const description = (typeof r === 'object' && !(r instanceof RegExp) && r.description) || src;
  let re: RegExp;
  if (r instanceof RegExp || (typeof r === 'object' && r.pattern instanceof RegExp)) {
    re = r instanceof RegExp ? r : (r.pattern as RegExp);
  } else {
    // Invalid or potentially catastrophic patterns are matched literally (D-63).
    const literal = () => new RegExp(src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    try {
      re = isUnsafeRegex(src) ? literal() : new RegExp(src, 'i');
    } catch {
      re = literal();
    }
  }
  const flags = re.flags.replace(/[gy]/g, '');
  const safe = new RegExp(re.source, flags);
  return { id, description, match: (c) => safe.test(c.text.slice(0, MAX_CUSTOM_RULE_INPUT)) };
}

function isDenyRule(r: DenyRule | DenyRuleInput): r is DenyRule {
  return typeof r === 'object' && !(r instanceof RegExp) && typeof (r as DenyRule).match === 'function';
}

// ------------------------------------------------------------------ the guard

const defaultFs: G0Fs = {
  lstat(p) {
    try {
      return lstatSync(p).isSymbolicLink() ? 'symlink' : 'other';
    } catch {
      return undefined;
    }
  },
  readlink: (p) => readlinkSync(p),
};

const ALLOWED: G0Decision = { allowed: true };

export class G0Guard {
  readonly denylist: readonly DenyRule[];
  readonly protectedPaths: readonly string[];
  private readonly protectedRes: RegExp[];
  private readonly exceptionRes: RegExp[];
  /** Concrete names derived from the protected globs (for glob / find checks). */
  private readonly protectedExamples: string[];
  private readonly path: typeof nodePath.posix;
  private readonly win: boolean;
  private readonly ci: boolean;
  private readonly fs: G0Fs;
  private readonly root: string;
  private readonly rootReal: string;
  private readonly appReal: string | undefined;
  private readonly home: string;
  private readonly writableOutside: string[];
  private readonly writeScopes: readonly (readonly string[])[] | undefined;
  private readonly shellAllowed: boolean;

  constructor(options: G0Options) {
    const platform = options.platform ?? process.platform;
    this.win = platform === 'win32';
    this.path = this.win ? nodePath.win32 : nodePath.posix;
    this.ci = options.caseInsensitive ?? (platform === 'win32' || platform === 'darwin');
    this.fs = options.fs ?? defaultFs;
    this.denylist = [
      ...(options.denylist ?? DEFAULT_DENYLIST).map((r, i) => (isDenyRule(r) ? r : compileUserRule(r, i))),
      ...(options.extraDenylist ?? []).map((r, i) => compileUserRule(r, i)),
    ];
    this.protectedPaths = [...(options.protectedPaths ?? DEFAULT_PROTECTED_PATHS), ...(options.extraProtectedPaths ?? [])];
    this.protectedRes = this.protectedPaths.map((g) => globToRegExp(g, this.ci));
    this.exceptionRes = (options.protectedExceptions ?? DEFAULT_PROTECTED_EXCEPTIONS).map((g) => globToRegExp(g, this.ci));
    this.protectedExamples = this.protectedPaths.map((g) => g.replace(/^\*\*\//, '').replace(/\/\*\*$/, '').replace(/\*/g, ''));
    this.root = this.path.resolve(options.worktree);
    this.rootReal = this.resolveReal(this.root) ?? this.root;
    const app = options.appHome ?? aidevHome();
    this.appReal = this.resolveReal(this.path.resolve(app));
    this.home = options.homeDir ?? homedir();
    this.writeScopes = options.writeScopes?.map((l) => (this.ci ? l.map((g) => g.toLowerCase()) : [...l]));
    this.shellAllowed = options.bash !== false;
    this.writableOutside = (options.writableOutside ?? (this.win ? DEFAULT_WRITABLE_OUTSIDE_WIN : DEFAULT_WRITABLE_OUTSIDE_POSIX)).map((p) => this.norm(p));
  }

  /** Decide one tool call. `cwd` is the agent's current directory (default: the worktree). */
  check(toolName: string, toolInput: unknown, cwd?: string): G0Decision {
    if (toolName.startsWith('mcp__')) {
      return { allowed: false, rule: 'denylist', ruleId: 'mcp-tool', reason: `MCP tool ${toolName} is not allowed for the implementer` };
    }
    const base = cwd ? this.path.resolve(this.root, cwd) : this.root;
    const writePath = fileWriteToolPath(toolName, toolInput);
    if (writePath !== undefined) return this.checkWriteTarget(this.expandFileToolPath(writePath), base, true);
    const readPath = pathField(FILE_READ_TOOLS, toolName, toolInput);
    if (readPath !== undefined) return this.checkAppHome(this.expandFileToolPath(readPath), base) ?? ALLOWED;
    if (SHELL_TOOLS.has(toolName)) {
      if (!this.shellAllowed) return { allowed: false, rule: 'denylist', ruleId: 'shell-disabled', reason: `${toolName} is disabled for this run (skill tools.bash: false)` };
      const command = (toolInput as { command?: unknown } | null)?.command;
      if (typeof command === 'string') return this.checkShell(command, base, { backslashEscapes: toolName !== 'PowerShell' });
    }
    return ALLOWED;
  }

  checkShell(command: string, cwd: string = this.root, opts: { backslashEscapes?: boolean } = {}, depth = 0): G0Decision {
    if (command.length > MAX_COMMAND_LENGTH) {
      return { allowed: false, rule: 'denylist', ruleId: 'command-too-long', reason: `command longer than ${MAX_COMMAND_LENGTH} characters cannot be checked` };
    }
    if (depth > MAX_DEPTH) return { allowed: false, rule: 'denylist', ruleId: 'nesting', reason: 'command nesting too deep to check' };
    if (FORK_BOMB.test(command)) return { allowed: false, rule: 'denylist', ruleId: 'fork-bomb', reason: 'command matches denylist rule "fork-bomb"' };

    const parsed = parseShell(command, opts);
    let dir: string | undefined = cwd;
    for (const seg of parsed.segments) {
      const view = this.commandView(seg);
      const here = dir;
      const ctx: RuleContext = {
        exists: (w) => {
          const e = this.expand(w);
          const abs = e === undefined || here === undefined ? undefined : this.joinRaw(here, e);
          return abs !== undefined && this.fs.lstat(this.path.resolve(abs)) !== undefined;
        },
        isRootOrHome: (w) => {
          const e = this.expand(w);
          if (e === undefined) return false;
          const t = e.replace(/[\\/]+\*?$/, '');
          return t === '' || /^[a-z]:$/i.test(t) || this.norm(t) === this.norm(this.home.replace(/[\\/]+$/, ''));
        },
      };
      for (const rule of this.denylist) {
        const hit = rule.match(view, ctx);
        if (hit) {
          return {
            allowed: false,
            rule: 'denylist',
            ruleId: rule.id,
            reason: typeof hit === 'string' ? `${hit} (rule "${rule.id}")` : `command matches denylist rule "${rule.id}" (${rule.description})`,
          };
        }
      }

      // Inline scripts: sh -c '…', eval …, pwsh -Command …, cmd /c …
      const inline = this.inlineScript(view);
      if (inline !== undefined) {
        const d = this.checkShell(inline.script, dir ?? cwd, { backslashEscapes: inline.escapes }, depth + 1);
        if (!d.allowed) return d;
      }

      // The app's data dir (DB, other worktrees) is off limits, for reads too.
      for (const w of [...seg.words, ...seg.redirects]) {
        if (!/[\\/~]|^\.\.$|aidev/i.test(w)) continue;
        const e = this.expand(w);
        if (e === undefined || (dir === undefined && !this.path.isAbsolute(e))) continue;
        const d = this.checkAppHome(e, dir ?? this.root);
        if (d) return d;
      }

      if (CD_COMMANDS.has(view.name)) {
        const to = view.args.find((a) => !isFlag(a));
        const expanded = to === undefined ? this.home : this.expand(to);
        const next: string | undefined = expanded === undefined || dir === undefined ? undefined : this.joinRaw(dir, expanded);
        dir = next === undefined ? undefined : this.path.resolve(next);
        continue;
      }

      const find = this.checkFind(view, dir);
      if (!find.allowed) return find;

      for (const t of [...seg.redirects.map((raw) => ({ raw, del: false })), ...this.writeTargets(view)]) {
        const d = this.checkShellTarget(t.raw, dir, t.del);
        if (!d.allowed) return d;
      }
    }
    for (const sub of parsed.substitutions) {
      const d = this.checkShell(sub, cwd, opts, depth + 1);
      if (!d.allowed) return d;
    }
    return ALLOWED;
  }

  /** Path check for a write. `definite`: from a file tool (always resolved) vs. a shell guess. */
  checkWriteTarget(target: string, cwd: string = this.root, definite = true): G0Decision {
    const abs = this.joinRaw(cwd, target);
    if (abs === undefined) {
      return { allowed: false, rule: 'outside_worktree', path: target, reason: `ambiguous drive-relative path: ${target}` };
    }
    if (!definite && this.isWritableOutside(abs)) return ALLOWED;
    const real = this.resolveReal(abs);
    const app = this.checkAppHome(target, cwd);
    if (app) return app;
    const rel = real === undefined ? undefined : this.relativeInside(this.rootReal, real);
    if (rel === undefined) {
      return { allowed: false, rule: 'outside_worktree', path: target, reason: `write outside the worktree: ${target}${real ? ` (resolves to ${real})` : ''}` };
    }
    // Check both the real location and the path as written (inside the worktree).
    const lexical = this.resolveLexical(abs);
    const rels = [rel, lexical === undefined ? undefined : this.relativeInside(this.root, lexical)];
    for (const r of rels) {
      if (r === undefined || r === '') continue;
      const hit = this.protectedMatch(r);
      if (hit) return { allowed: false, rule: 'protected_path', path: target, reason: `protected file: ${hit.rel} (matches "${hit.pattern}")` };
    }
    return this.checkWriteScope(rels, target);
  }

  /** B-035: both the real and the lexical relative path must match a glob of every scope list. */
  private checkWriteScope(rels: (string | undefined)[], target: string): G0Decision {
    if (!this.writeScopes) return ALLOWED;
    for (const r of rels) {
      if (r === undefined) continue;
      const posix = r.split(this.path.sep).join('/');
      const p = this.ci ? posix.toLowerCase() : posix;
      const miss = this.writeScopes.find((list) => p === '' || !matchesAny(list, p));
      if (miss) {
        const shown = miss.length ? miss.join(', ') : '(nothing)';
        return { allowed: false, rule: 'write_scope', path: target, reason: `write outside the allowed paths of this run: ${posix || '.'} (allowed: ${shown})` };
      }
    }
    return ALLOWED;
  }

  // ---------------------------------------------------------------- shell helpers

  private commandView(seg: ShellSegment): CommandView {
    const w = [...seg.words];
    let viaXargs = false;
    for (;;) {
      const h = w[0];
      if (h === undefined) break;
      const lower = h.toLowerCase();
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(h) || KEYWORDS.has(lower)) {
        w.shift();
        continue;
      }
      if (WRAPPERS.has(lower)) {
        if (lower === 'xargs') viaXargs = true;
        w.shift();
        while (w.length && (isFlag(w[0]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]!) || /^\d+(?:\.\d+)?[smhd]?$/.test(w[0]!))) {
          const f = w.shift()!;
          if (WRAPPER_VALUE_FLAGS.has(f) && w.length) w.shift();
        }
        continue;
      }
      break;
    }
    const name = w.length ? this.path.basename(w[0]!).toLowerCase().replace(/\.exe$/, '') : '';
    return { name, args: w.slice(1), piped: seg.piped, viaXargs, text: seg.words.join(' ') };
  }

  private inlineScript(c: CommandView): { script: string; escapes: boolean } | undefined {
    if (c.name === 'eval') return { script: c.args.join(' '), escapes: true };
    if (c.name === 'pwsh' || c.name === 'powershell') {
      const i = c.args.findIndex((a) => /^-(?:c|command)$/i.test(a));
      return i >= 0 ? { script: c.args.slice(i + 1).join(' '), escapes: false } : undefined;
    }
    if (c.name === 'cmd') {
      const i = c.args.findIndex((a) => /^\/[ck]$/i.test(a));
      return i >= 0 ? { script: c.args.slice(i + 1).join(' '), escapes: false } : undefined;
    }
    if (SHELLS.has(c.name)) {
      const i = c.args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
      if (i >= 0 && i + 1 < c.args.length) return { script: c.args[i + 1]!, escapes: true };
    }
    return undefined;
  }

  private writeTargets(c: CommandView): { raw: string; del: boolean }[] {
    const out: { raw: string; del: boolean }[] = [];
    const operands = c.args.filter((a) => !isFlag(a));
    const longEq = c.args.filter((a) => a.startsWith('--') && a.includes('=') && !/^--(?:target-directory|destination)=/.test(a));
    if (c.name === 'git') {
      const ops = c.args.slice();
      let i = 0;
      while (i < ops.length && isFlag(ops[i]!)) {
        if (ops[i] === '-C' && i + 1 < ops.length) out.push({ raw: ops[i + 1]!, del: false });
        i += ops[i] === '-C' || ops[i] === '-c' ? 2 : 1;
      }
      const sub = ops[i];
      if (sub && GIT_PATH_SUBCOMMANDS.has(sub)) {
        const rest = ops.slice(i + 1);
        const dd = rest.indexOf('--');
        const paths = sub === 'checkout' && dd >= 0 ? rest.slice(dd + 1) : rest;
        for (const a of paths) if (!isFlag(a)) out.push({ raw: a, del: sub === 'rm' || sub === 'clean' });
      }
      return out;
    }
    if (PS_PATH_CMDLETS.has(c.name)) {
      // Every argument is a possible target except the values of parameters known not to be paths
      // (`-Value`, `-Encoding`, …; any case, any unambiguous prefix, `-X:val`). Over-blocking is the safe side.
      for (const a of psWriteTargets(c.args)) out.push({ raw: a, del: false });
    } else if (ALL_OPERANDS.has(c.name)) {
      for (const a of operands) out.push({ raw: a, del: DELETE_COMMANDS.has(c.name) });
      for (const a of longEq) out.push({ raw: a.slice(a.indexOf('=') + 1), del: false });
    } else if (MODE_FIRST.has(c.name)) {
      for (const a of operands.slice(1)) out.push({ raw: a, del: false });
    } else if (DEST_ONLY.has(c.name) || MOVES.has(c.name)) {
      const explicit = optionValues(c.args, ['-t', '-Destination', '-destination'], ['--target-directory', '--destination']);
      const dest = explicit.length ? explicit : operands.length >= 2 || MOVES.has(c.name) ? operands.slice(-1) : [];
      for (const d of dest) out.push({ raw: d, del: false });
      if (MOVES.has(c.name)) {
        const sources = explicit.length ? operands : operands.slice(0, -1);
        for (const s of sources) out.push({ raw: s, del: true });
      }
    } else if (c.name === 'dd') {
      for (const a of c.args) if (a.startsWith('of=')) out.push({ raw: a.slice(3), del: false });
    } else if (c.name === 'sed' || c.name === 'perl') {
      if (c.args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))) {
        const eIdx = c.args.findIndex((a) => a === '-e' || a === '--expression');
        const scriptIdx = eIdx >= 0 ? eIdx + 1 : c.args.findIndex((a) => !isFlag(a));
        c.args.forEach((a, j) => {
          if (j !== scriptIdx && !isFlag(a)) out.push({ raw: a, del: false });
        });
      }
    } else if (c.name === 'curl') {
      for (const v of optionValues(c.args, ['-o'], ['--output'])) out.push({ raw: v, del: false });
    } else if (c.name === 'wget') {
      for (const v of optionValues(c.args, ['-O', '-P'], ['--output-document', '--directory-prefix'])) out.push({ raw: v, del: false });
    } else if (c.name === 'tar') {
      for (const v of optionValues(c.args, ['-C'], ['--directory'])) out.push({ raw: v, del: false });
      if (c.args.some((a) => /^-?[a-zA-Z]*c[a-zA-Z]*f?$/.test(a) && !a.startsWith('--'))) {
        for (const v of optionValues(c.args, ['-f', '-cf', '-czf', '-cjf', '-cJf', 'cf', 'czf'], ['--file'])) out.push({ raw: v, del: false });
      }
    } else if (c.name === 'unzip') {
      for (const v of optionValues(c.args, ['-d'], [])) out.push({ raw: v, del: false });
    } else if (c.name === 'sort') {
      for (const v of optionValues(c.args, ['-o'], ['--output'])) out.push({ raw: v, del: false });
    }
    return out;
  }

  /** `find … -delete` / `-exec rm …`: blocked when a search root covers protected files or lies outside (D-63). */
  private checkFind(c: CommandView, dir: string | undefined): G0Decision {
    if (c.name !== 'find') return ALLOWED;
    const execIdx = c.args.findIndex((a) => /^-(?:exec|execdir|ok|okdir)$/.test(a));
    const execCmd = execIdx >= 0 ? this.path.basename(c.args[execIdx + 1] ?? '').toLowerCase() : '';
    const destructive = c.args.includes('-delete') || DELETE_COMMANDS.has(execCmd) || MOVES.has(execCmd) || ALL_OPERANDS.has(execCmd) || execCmd === 'sed' || execCmd === 'perl';
    if (!destructive) return ALLOWED;
    const roots: string[] = [];
    for (const a of c.args) {
      if (a.startsWith('-') || a === '(' || a === '!') break;
      roots.push(a);
    }
    if (!roots.length) roots.push('.');
    for (const r of roots) {
      const e = this.expand(r);
      if (e === undefined || dir === undefined) return { allowed: false, rule: 'protected_path', path: r, reason: 'destructive find with an unknown search root' };
      const abs = this.joinRaw(dir, e);
      const real = abs === undefined ? undefined : this.resolveReal(abs);
      const rel = real === undefined ? undefined : this.relativeInside(this.rootReal, real);
      if (rel === undefined) return { allowed: false, rule: 'outside_worktree', path: r, reason: `destructive find outside the worktree: ${r}` };
      const relPosix = rel.split(this.path.sep).join('/');
      const lower = (s: string) => (this.ci ? s.toLowerCase() : s);
      if (rel === '' || this.protectedMatch(rel) || this.protectedExamples.some((ex) => lower(ex).startsWith(`${lower(relPosix)}/`))) {
        return { allowed: false, rule: 'protected_path', path: r, reason: `destructive find over ${r || '.'} could reach protected files; narrow the search root` };
      }
    }
    return ALLOWED;
  }

  private checkShellTarget(raw: string, dir: string | undefined, isDelete: boolean): G0Decision {
    if (!raw || this.writableOutside.includes(this.norm(raw))) return ALLOWED;
    const expanded = this.expand(raw);
    if (expanded === undefined) return ALLOWED; // unknown variable: best effort (D-19)
    if (!this.path.isAbsolute(expanded) && dir === undefined) return ALLOWED; // cwd unknown after `cd $VAR`
    const base = dir ?? this.root;
    const d = this.checkWriteTarget(expanded, base, false);
    if (!d.allowed) return d;
    if (/[*?[]/.test(expanded)) {
      const g = this.globHitsProtected(expanded, base);
      if (g) return { allowed: false, rule: 'protected_path', path: raw, reason: `glob ${raw} could match protected path ${g}` };
    }
    if (isDelete) {
      const abs = this.joinRaw(base, expanded);
      const real = abs === undefined ? undefined : this.resolveReal(abs);
      if (real !== undefined && this.relativeInside(this.rootReal, real) === '') {
        return { allowed: false, rule: 'protected_path', path: raw, reason: 'deleting the worktree root would remove protected files' };
      }
    }
    return ALLOWED;
  }

  private globHitsProtected(pattern: string, dir: string): string | undefined {
    const abs = this.joinRaw(dir, pattern);
    if (abs === undefined) return undefined;
    const rel = this.relativeInside(this.root, this.resolveLexical(abs) ?? abs);
    if (rel === undefined || rel === '') return undefined;
    const relPosix = rel.split(this.path.sep).join('/');
    const re = shellGlobToRegExp(relPosix, this.ci);
    const slash = relPosix.lastIndexOf('/');
    const globDir = slash >= 0 ? relPosix.slice(0, slash) : '';
    for (let i = 0; i < this.protectedExamples.length; i++) {
      const ex = this.protectedExamples[i]!;
      const nested = this.protectedPaths[i]!.startsWith('**/') && globDir ? `${globDir}/${ex}` : undefined;
      for (const cand of [ex, nested]) {
        if (!cand) continue;
        // the glob may match the protected path itself or one of its parent directories
        const parts = cand.split('/');
        for (let k = 1; k <= parts.length; k++) {
          const prefix = parts.slice(0, k).join('/');
          // pathname expansion only matches entries that exist
          if (re.test(prefix) && !this.exceptionRes.some((x) => x.test(prefix)) && this.fs.lstat(this.path.join(this.root, prefix)) !== undefined) {
            return prefix;
          }
        }
      }
    }
    return undefined;
  }

  // ---------------------------------------------------------------- path helpers

  /** The CLI trims file tool paths and expands `~`. */
  private expandFileToolPath(p: string): string {
    const t = p.trim();
    if (t === '~' || t.startsWith('~/') || t.startsWith('~\\')) return this.home + t.slice(1);
    return t;
  }

  /** Expand `~` and $HOME-style variables; undefined if another variable / substitution is involved. */
  private expand(word: string): string | undefined {
    if (word.includes(SUB_MARK)) return undefined;
    let w = word;
    if (w === '~' || w.startsWith('~/') || w.startsWith('~\\')) w = this.home + w.slice(1);
    w = w.replace(/^(?:\$HOME|\$\{HOME\}|\$env:USERPROFILE|%USERPROFILE%|\$env:HOME)(?=$|[\\/])/i, this.home);
    w = w.replace(/^(?:\$PWD|\$\{PWD\})(?=$|[\\/])/, '.');
    if (/\$|%[A-Za-z_]+%|`/.test(w)) return undefined;
    return w;
  }

  private norm(p: string): string {
    const n = this.win ? p.replace(/\//g, '\\') : p;
    return this.ci ? n.toLowerCase() : n;
  }

  private isWritableOutside(abs: string): boolean {
    const lex = this.resolveLexical(abs);
    return this.writableOutside.includes(this.norm(abs)) || (lex !== undefined && this.writableOutside.includes(this.norm(lex)));
  }

  private checkAppHome(target: string, cwd: string): G0Decision | undefined {
    if (!this.appReal) return undefined;
    const abs = this.joinRaw(cwd, target);
    const real = abs === undefined ? undefined : this.resolveReal(abs);
    if (real === undefined) return undefined;
    if (this.relativeInside(this.appReal, real) !== undefined && this.relativeInside(this.rootReal, real) === undefined) {
      return { allowed: false, rule: 'protected_path', ruleId: 'app-data', path: target, reason: `the aidev data directory is off limits: ${target}` };
    }
    return undefined;
  }

  private protectedMatch(rel: string): { rel: string; pattern: string } | undefined {
    const posix = rel.split(this.path.sep).join('/');
    if (this.exceptionRes.some((re) => re.test(posix))) return undefined;
    const i = this.protectedRes.findIndex((re) => re.test(posix));
    return i >= 0 ? { rel: posix, pattern: this.protectedPaths[i]! } : undefined;
  }

  /** `cwd` + `target` without normalisation; undefined for an ambiguous Windows drive-relative path. */
  private joinRaw(cwd: string, target: string): string | undefined {
    let t = target;
    if (this.win) {
      if (/^[a-zA-Z]:(?![\\/])/.test(t)) return undefined; // `C:x` — relative to C:'s own cwd
      const gitBash = /^\/([a-zA-Z])(?=\/|$)/.exec(t);
      if (gitBash) t = `${gitBash[1]}:\\${t.slice(3)}`;
      if (/^[\\/](?![\\/])/.test(t)) return this.path.parse(cwd).root.replace(/[\\/]$/, '') + t;
    }
    if (this.path.isAbsolute(t)) return t;
    return `${cwd}${this.path.sep}${t}`;
  }

  /** Root + normalised segments; undefined when the path form is not supported (fail closed). */
  private split(abs: string): { root: string; segs: string[] } | undefined {
    if (!this.win) return { root: '/', segs: abs.split('/') };
    let s = abs.replace(/\//g, '\\');
    if (/^\\\\[?.]\\/.test(s)) {
      const rest = s.slice(4);
      if (/^[a-zA-Z]:\\/.test(rest)) s = rest;
      else if (/^UNC\\/i.test(rest)) s = `\\\\${rest.slice(4)}`;
      else return undefined;
    }
    const root = this.path.parse(s).root;
    if (!root) return undefined;
    // Windows ignores trailing dots/spaces and `:stream` suffixes (`gates.yaml::$DATA`).
    const segs = s
      .slice(root.length)
      .split(/\\+/)
      .map((seg) => {
        if (seg === '.' || seg === '..') return seg;
        const colon = seg.indexOf(':');
        const t = (colon >= 0 ? seg.slice(0, colon) : seg).replace(/[. ]+$/, '');
        return t === '' ? '.' : t;
      });
    return { root, segs };
  }

  private resolveLexical(abs: string): string | undefined {
    const parts = this.split(abs);
    if (!parts) return undefined;
    let cur = parts.root;
    for (const seg of parts.segs) {
      if (!seg || seg === '.') continue;
      cur = seg === '..' ? this.path.dirname(cur) : this.path.join(cur, seg);
    }
    return cur;
  }

  /**
   * Resolve symlinks and `..` segment by segment, the way the OS walks the path. Symlinks are
   * followed through their link text even when the target does not exist (dangling links).
   * undefined = cannot be resolved (loop / unsupported form) → treated as outside.
   */
  private resolveReal(abs: string): string | undefined {
    const p = this.path;
    const parts = this.split(abs);
    if (!parts) return undefined;
    let cur = parts.root;
    const queue = [...parts.segs];
    let hops = 0;
    while (queue.length) {
      const seg = queue.shift()!;
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        cur = p.dirname(cur);
        continue;
      }
      const next = p.join(cur, seg);
      if (this.fs.lstat(next) === 'symlink') {
        if (++hops > 40) return undefined;
        let link: string;
        try {
          link = this.fs.readlink(next);
        } catch {
          cur = next;
          continue;
        }
        const target = this.win && /^[a-zA-Z]:(?![\\/])/.test(link) ? undefined : p.isAbsolute(link) ? link : undefined;
        if (target !== undefined) {
          const lp = this.split(target);
          if (!lp) return undefined;
          cur = lp.root;
          queue.unshift(...lp.segs);
        } else {
          if (this.win && /^[a-zA-Z]:(?![\\/])/.test(link)) return undefined;
          queue.unshift(...link.split(this.win ? /[\\/]+/ : /\/+/));
        }
        continue;
      }
      cur = next;
    }
    return cur;
  }

  /** Relative path of `target` inside `root` ('' = root itself), or undefined when outside. */
  private relativeInside(root: string, target: string): string | undefined {
    const p = this.path;
    const a = this.ci ? root.toLowerCase() : root;
    const b = this.ci ? target.toLowerCase() : target;
    const rel = p.relative(a, b);
    if (rel === '') return '';
    if (rel === '..' || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel)) return undefined;
    return rel;
  }
}

export function createG0Guard(options: G0Options): G0Guard {
  return new G0Guard(options);
}

// ------------------------------------------------------------------ audit + SDK hook

/**
 * The AgentEvent union is fixed (SPEC §3), so a blocked call is reported as a `tool_call`
 * whose input carries `blocked: true` and the reason (D-56). The original input is nested.
 */
export function blockedToolCallEvent(b: G0BlockedCall): Extract<AgentEvent, { type: 'tool_call' }> {
  return {
    type: 'tool_call',
    name: b.toolName,
    input: {
      blocked: true,
      gate: 'G0',
      rule: b.rule,
      ...(b.ruleId ? { ruleId: b.ruleId } : {}),
      ...(b.path ? { path: b.path } : {}),
      reason: b.reason,
      ...(b.toolUseId ? { toolUseId: b.toolUseId } : {}),
      input: b.toolInput,
    },
  };
}

export function isBlockedToolCall(e: AgentEvent): e is Extract<AgentEvent, { type: 'tool_call' }> {
  return e.type === 'tool_call' && typeof e.input === 'object' && e.input !== null && (e.input as { blocked?: unknown }).blocked === true;
}

/** A PreToolUse hook for the Claude Agent SDK that denies what the guard blocks. */
export function createG0Hook(guard: G0Guard, onBlocked?: (b: G0BlockedCall) => void): HookCallback {
  return async (input, toolUseID): Promise<HookJSONOutput> => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const pre = input as PreToolUseHookInput;
    const decision = guard.check(pre.tool_name, pre.tool_input, pre.cwd);
    if (decision.allowed) return {};
    onBlocked?.({
      toolName: pre.tool_name,
      toolInput: pre.tool_input,
      toolUseId: pre.tool_use_id ?? toolUseID,
      rule: decision.rule,
      reason: decision.reason,
      ruleId: decision.ruleId,
      path: decision.path,
    });
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `Blocked by aidev G0: ${decision.reason}`,
      },
    };
  };
}

/** `options.hooks.PreToolUse` entry: every tool, and a hook failure blocks the call (fail closed). */
export function g0HookMatchers(guard: G0Guard, onBlocked?: (b: G0BlockedCall) => void): HookCallbackMatcher[] {
  return [{ hooks: [createG0Hook(guard, onBlocked)], onFailure: 'block' }];
}
