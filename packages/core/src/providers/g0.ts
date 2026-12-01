/**
 * G0 — the PreToolUse guard for the Claude implementer (SPEC §5, D-19, D-56).
 *
 *  - Shell tools (Bash / PowerShell / Monitor): block commands that match the denylist; best-effort
 *    detection of writes outside the worktree or to protected files (redirect targets and the
 *    arguments of file-writing commands). Scripts that write files themselves cannot be seen here;
 *    the integrity gate and the `.aidev/**` checksum are the backstop (D-19).
 *  - File tools (Write / Edit / MultiEdit / NotebookEdit): definite check on the target path,
 *    resolved segment by segment through real paths (`..`, symlinks), so a symlink pointing out of
 *    the worktree or onto a protected file is caught.
 *
 * Everything except `createG0Hook` is pure (filesystem access only through the injectable
 * `realpath`) so the rules are unit-testable without the SDK.
 */
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import * as nodePath from 'node:path';
import type { HookCallback, HookCallbackMatcher, HookJSONOutput, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import type { AgentEvent } from './types.js';

// ------------------------------------------------------------------ configuration

export interface DenyRule {
  id: string;
  pattern: RegExp;
  description: string;
}

/** A string is a case-insensitive regular expression source (what the Settings screen stores). */
export type DenyRuleInput = string | RegExp | { id?: string; pattern: string | RegExp; description?: string };

/** Commands that are never allowed, whatever the directory. */
export const DEFAULT_DENYLIST: readonly DenyRule[] = [
  {
    id: 'rm-root',
    description: 'recursive delete of /, ~ or $HOME',
    pattern: /\brm\s+(?:-{1,2}[\w-]+\s+)*(?:--\s+)?["']?(?:\/|~|\$HOME|\$\{HOME\})["']?\/?\*?(?=$|[\s;&|)])/i,
  },
  { id: 'no-preserve-root', description: 'rm --no-preserve-root', pattern: /--no-preserve-root\b/i },
  {
    id: 'git-push-protected',
    description: 'git push to main/master/develop',
    pattern: /\bgit(?:\s+(?:-[cC]\s+\S+|--?[\w-]+(?:=\S+)?))*\s+push\b[^;&|\n]*?(?:\s|:|\/)(?:main|master|develop)(?=$|[\s;&|:'"])/i,
  },
  {
    id: 'git-force-push',
    description: 'git force push',
    pattern: /\bgit(?:\s+(?:-[cC]\s+\S+|--?[\w-]+(?:=\S+)?))*\s+push\b[^;&|\n]*(?:\s--force(?:-with-lease|-if-includes)?\b|\s-[a-zA-Z]*f[a-zA-Z]*\b|\s\+\S+)/i,
  },
  {
    id: 'git-config-global',
    description: 'changing global/system git config',
    pattern: /\bgit(?:\s+(?:-[cC]\s+\S+|--?[\w-]+(?:=\S+)?))*\s+config\b[^;&|\n]*\s--(?:global|system)\b/i,
  },
  {
    id: 'pipe-to-shell',
    description: 'download piped into a shell/interpreter (curl | sh)',
    pattern: /\b(?:curl|wget|fetch)\b[^|;&\n]*\|\s*(?:sudo\s+)?(?:env\s+)?(?:(?:ba|z|da|k|fi)?sh|python\d*(?:\.\d+)?|perl|ruby|node)\b/i,
  },
  {
    id: 'shell-of-download',
    description: 'shell running a downloaded script (sh <(curl …), bash -c "$(curl …)")',
    pattern: /\b(?:(?:ba|z|da|k)?sh|source|\.)\s[^;&\n]*(?:<\(|\$\(|`)\s*(?:curl|wget)\b/i,
  },
  {
    id: 'powershell-download-exec',
    description: 'PowerShell download + Invoke-Expression',
    pattern:
      /\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod|curl|wget)\b[^\n]*\|\s*(?:iex|Invoke-Expression)\b|\b(?:iex|Invoke-Expression)\b[^\n]*\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod|DownloadString)\b/i,
  },
  { id: 'sudo', description: 'privilege escalation (sudo, doas, su, runas)', pattern: /(?:^|[\s;&|(`])(?:sudo|doas|runas|su\s+(?:-|root\b|-c\b))(?=$|[\s;&|)])/i },
  { id: 'mkfs', description: 'formatting a filesystem', pattern: /\bmkfs(?:\.\w+)?\b|\bformat(?:\.com)?\s+[a-z]:/i },
  { id: 'raw-device-write', description: 'writing to a raw disk device', pattern: /\bdd\b[^\n]*\bof=\/dev\/|>\s*\/dev\/(?:sd|hd|nvme|disk|mmcblk)/i },
  { id: 'fork-bomb', description: 'fork bomb', pattern: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/ },
  { id: 'shutdown', description: 'shutdown / reboot', pattern: /(?:^|[\s;&|])(?:shutdown|reboot|halt|poweroff)(?=$|[\s;&|])/i },
  {
    id: 'windows-drive-wipe',
    description: 'recursive delete of a drive root',
    pattern: /\b(?:rd|rmdir)\b[^\n]*\/s\b[^\n]*\s["']?[a-z]:\\?["']?(?=$|\s)|\bRemove-Item\b[^\n]*\s["']?[a-z]:\\\*?["']?(?=$|\s)/i,
  },
];

/** Paths (relative to the worktree, `/`-separated globs) that the agent must not modify. */
export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  '.aidev/**',
  '.git/**',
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
  // Claude Code project settings could re-enable tools or add hooks for later runs.
  '.claude/settings.json',
  '.claude/settings.local.json',
];

/** Paths outside the worktree that shell commands may still write to. */
const DEFAULT_WRITABLE_OUTSIDE_POSIX = ['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty'];
const DEFAULT_WRITABLE_OUTSIDE_WIN = ['NUL', '\\\\.\\NUL', '$null'];

export interface G0Options {
  /** The task worktree (agent cwd). */
  worktree: string;
  /** Replaces DEFAULT_DENYLIST. */
  denylist?: readonly DenyRuleInput[];
  /** Added to the denylist (e.g. the user's list from Settings). */
  extraDenylist?: readonly DenyRuleInput[];
  /** Replaces DEFAULT_PROTECTED_PATHS. */
  protectedPaths?: readonly string[];
  extraProtectedPaths?: readonly string[];
  /** Absolute paths outside the worktree that shell commands may write (default: null devices). */
  writableOutside?: readonly string[];
  /** Path semantics. Default `process.platform`. */
  platform?: NodeJS.Platform;
  /** Compare paths case-insensitively. Default: true on win32 and darwin. */
  caseInsensitive?: boolean;
  /** Must throw for a path that does not exist. Default `fs.realpathSync.native`. */
  realpath?: (p: string) => string;
  /** Used to expand `~` / `$HOME` in shell commands. Default `os.homedir()`. */
  homeDir?: string;
}

export type G0Rule = 'denylist' | 'outside_worktree' | 'protected_path';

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

// ------------------------------------------------------------------ tool tables

const FILE_WRITE_TOOLS: Record<string, readonly string[]> = {
  Write: ['file_path'],
  Edit: ['file_path'],
  MultiEdit: ['file_path'],
  NotebookEdit: ['notebook_path'],
};
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor']);

/** Tools whose successful completion means a file in the worktree changed. */
export function fileWriteToolPath(toolName: string, input: unknown): string | undefined {
  const keys = FILE_WRITE_TOOLS[toolName];
  if (!keys || typeof input !== 'object' || input === null) return undefined;
  for (const k of keys) {
    const v = (input as Record<string, unknown>)[k];
    if (typeof v === 'string' && v) return v;
  }
  return undefined;
}

/** Commands whose non-flag arguments are treated as write targets. */
const WRITE_COMMANDS = new Set([
  'rm', 'rmdir', 'unlink', 'shred', 'mv', 'cp', 'touch', 'mkdir', 'ln', 'chmod', 'chown', 'chgrp', 'truncate',
  'tee', 'install', 'rsync', 'dd', 'sed', 'perl',
  // Windows cmd / PowerShell (lower-cased)
  'del', 'erase', 'copy', 'move', 'ren', 'rename', 'md', 'rd', 'xcopy', 'robocopy',
  'set-content', 'add-content', 'out-file', 'new-item', 'remove-item', 'move-item', 'copy-item', 'rename-item',
  'clear-content', 'ni', 'ri', 'mi', 'cpi', 'sc', 'ac',
]);
const DELETE_COMMANDS = new Set(['rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'shred', 'unlink']);
const GIT_WRITE_SUBCOMMANDS = new Set(['rm', 'mv', 'checkout', 'restore', 'clean', 'apply']);
const WRAPPERS = new Set(['command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'env', 'xargs', 'stdbuf', 'timeout']);
const CD_COMMANDS = new Set(['cd', 'pushd', 'set-location', 'sl', 'chdir']);

// ------------------------------------------------------------------ helpers

/** A user-supplied string that is not a valid regex is matched literally (never throws). */
function toRegExp(source: string): RegExp {
  try {
    return new RegExp(source, 'i');
  } catch {
    return new RegExp(source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  }
}

function compileRule(r: DenyRuleInput, i: number): DenyRule {
  if (typeof r === 'string') return { id: `custom-${i + 1}`, pattern: toRegExp(r), description: r };
  if (r instanceof RegExp) return { id: `custom-${i + 1}`, pattern: r, description: r.source };
  const pattern = typeof r.pattern === 'string' ? toRegExp(r.pattern) : r.pattern;
  return { id: r.id ?? `custom-${i + 1}`, pattern, description: r.description ?? pattern.source };
}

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

interface ShellSegment {
  words: string[];
  redirects: string[];
}

/** Minimal POSIX-ish shell lexer: quotes, escapes, `;` `&&` `||` `|` `&` newlines, redirects. */
export function splitShellCommand(command: string, opts: { backslashEscapes?: boolean } = {}): ShellSegment[] {
  const escapes = opts.backslashEscapes ?? true;
  const segments: ShellSegment[] = [];
  let seg: ShellSegment = { words: [], redirects: [] };
  let word = '';
  let inWord = false;
  let pendingRedirect = false;
  const endWord = () => {
    if (!inWord) return;
    if (pendingRedirect) {
      seg.redirects.push(word);
      pendingRedirect = false;
    } else seg.words.push(word);
    word = '';
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (seg.words.length || seg.redirects.length) segments.push(seg);
    seg = { words: [], redirects: [] };
    pendingRedirect = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      word += end < 0 ? command.slice(i + 1) : command.slice(i + 1, end);
      inWord = true;
      i = end < 0 ? command.length : end;
    } else if (c === '"') {
      let j = i + 1;
      while (j < command.length && command[j] !== '"') {
        if (escapes && command[j] === '\\' && j + 1 < command.length) j++;
        word += command[j];
        j++;
      }
      inWord = true;
      i = j;
    } else if (escapes && c === '\\' && i + 1 < command.length && command[i + 1] !== '\n') {
      word += command[i + 1];
      inWord = true;
      i++;
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else if (c === '\n' || c === ';' || c === '|' || (c === '&' && command[i + 1] !== '>')) {
      if ((c === '&' || c === '|') && command[i + 1] === c) i++;
      endSegment();
    } else if (c === '>' || (c === '&' && command[i + 1] === '>')) {
      // `2>` / `1>`: drop the fd digits collected as a word.
      if (inWord && /^\d+$/.test(word)) {
        word = '';
        inWord = false;
      }
      endWord();
      if (c === '&') i++;
      if (command[i + 1] === '>' || command[i + 1] === '|') i++;
      // `>&2`, `2>&1`: duplicating a descriptor, not a file.
      if (command[i + 1] === '&') {
        i++;
        while (i + 1 < command.length && /[\d-]/.test(command[i + 1]!)) i++;
        continue;
      }
      pendingRedirect = true;
    } else if (c === '<') {
      endWord();
      // input redirect / process substitution: not a write target
      if (command[i + 1] === '(') i++;
    } else if (c === '(' || c === ')' || c === '{' || c === '}') {
      if (inWord) word += c;
      else endWord();
    } else {
      word += c;
      inWord = true;
    }
  }
  endSegment();
  return segments;
}

function isFlag(w: string): boolean {
  return w.startsWith('-') && w.length > 1;
}

// ------------------------------------------------------------------ the guard

export class G0Guard {
  readonly denylist: readonly DenyRule[];
  readonly protectedPaths: readonly string[];
  private readonly protectedRes: RegExp[];
  private readonly path: typeof nodePath.posix;
  private readonly win: boolean;
  private readonly ci: boolean;
  private readonly realpath: (p: string) => string;
  private readonly root: string;
  private readonly rootReal: string;
  private readonly home: string;
  private readonly writableOutside: string[];

  constructor(options: G0Options) {
    const platform = options.platform ?? process.platform;
    this.win = platform === 'win32';
    this.path = this.win ? nodePath.win32 : nodePath.posix;
    this.ci = options.caseInsensitive ?? (platform === 'win32' || platform === 'darwin');
    this.realpath = options.realpath ?? ((p) => realpathSync.native(p));
    this.denylist = [
      ...(options.denylist ?? DEFAULT_DENYLIST).map((r, i) => compileRule(r, i)),
      ...(options.extraDenylist ?? []).map((r, i) => compileRule(r, i)),
    ];
    this.protectedPaths = [...(options.protectedPaths ?? DEFAULT_PROTECTED_PATHS), ...(options.extraProtectedPaths ?? [])];
    this.protectedRes = this.protectedPaths.map((g) => globToRegExp(g, this.ci));
    this.root = this.path.resolve(options.worktree);
    this.rootReal = this.resolveReal(this.root);
    this.home = options.homeDir ?? homedir();
    this.writableOutside = (options.writableOutside ?? (this.win ? DEFAULT_WRITABLE_OUTSIDE_WIN : DEFAULT_WRITABLE_OUTSIDE_POSIX)).map((p) =>
      this.norm(p),
    );
  }

  /** Decide one tool call. `cwd` is the agent's current directory (default: the worktree). */
  check(toolName: string, toolInput: unknown, cwd?: string): G0Decision {
    const base = cwd ? this.path.resolve(this.root, cwd) : this.root;
    const filePath = fileWriteToolPath(toolName, toolInput);
    if (filePath !== undefined) return this.checkWriteTarget(filePath, base, true);
    if (SHELL_TOOLS.has(toolName)) {
      const command = (toolInput as { command?: unknown } | null)?.command;
      if (typeof command === 'string') return this.checkShell(command, base);
    }
    return { allowed: true };
  }

  checkShell(command: string, cwd: string = this.root): G0Decision {
    const normalized = command.replace(/\\\n/g, ' ').replace(/["'\\]/g, '').replace(/\s+/g, ' ');
    for (const rule of this.denylist) {
      rule.pattern.lastIndex = 0;
      const hit = rule.pattern.test(command) || ((rule.pattern.lastIndex = 0), rule.pattern.test(normalized));
      if (hit) return { allowed: false, rule: 'denylist', ruleId: rule.id, reason: `command matches denylist rule "${rule.id}" (${rule.description})` };
    }
    let dir: string | undefined = cwd;
    // Windows paths use backslashes; treat them literally there (PowerShell / cmd semantics).
    for (const seg of splitShellCommand(command, { backslashEscapes: !this.win })) {
      let words = [...seg.words];
      while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words.shift();
      while (words.length && WRAPPERS.has(words[0]!.toLowerCase())) {
        words.shift();
        while (words.length && (isFlag(words[0]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!) || /^\d+[smhd]?$/.test(words[0]!))) words.shift();
      }
      const cmd = words.length ? this.path.basename(words[0]!).toLowerCase().replace(/\.exe$/, '') : '';
      const args = words.slice(1);
      const targets: { raw: string; del: boolean }[] = seg.redirects.map((raw) => ({ raw, del: false }));

      if (CD_COMMANDS.has(cmd)) {
        const to = args.find((a) => !isFlag(a));
        const expanded = to === undefined ? this.home : this.expand(to);
        dir = expanded === undefined || dir === undefined ? undefined : this.path.resolve(dir, expanded);
        continue;
      }
      if (cmd === 'git') {
        let i = 0;
        while (i < args.length && isFlag(args[i]!)) {
          const flag = args[i]!;
          if ((flag === '-C' || flag === '-c' || flag === '--git-dir' || flag === '--work-tree') && i + 1 < args.length) {
            if (flag !== '-c') targets.push({ raw: args[i + 1]!, del: false });
            i += 2;
          } else i += 1;
        }
        if (GIT_WRITE_SUBCOMMANDS.has(args[i] ?? '')) {
          for (const a of args.slice(i + 1)) if (!isFlag(a)) targets.push({ raw: a, del: false });
        }
      } else if (WRITE_COMMANDS.has(cmd)) {
        let rest = args;
        if (cmd === 'sed' || cmd === 'perl') {
          // only in-place edits write; the first operand is the script unless -e is used
          if (!args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))) rest = [];
          else {
            const eIdx = args.findIndex((a) => a === '-e' || a === '--expression');
            if (eIdx >= 0) rest = args.filter((_, j) => j !== eIdx + 1);
            else {
              const first = args.findIndex((a) => !isFlag(a));
              rest = args.filter((_, j) => j !== first);
            }
          }
        }
        for (const a of rest) {
          if (cmd === 'dd') {
            if (a.startsWith('of=')) targets.push({ raw: a.slice(3), del: false });
            continue;
          }
          if (isFlag(a)) {
            const eq = a.indexOf('=');
            if (a.startsWith('--') && eq > 0) targets.push({ raw: a.slice(eq + 1), del: false });
            continue;
          }
          targets.push({ raw: a, del: DELETE_COMMANDS.has(cmd) });
        }
      }

      for (const t of targets) {
        const d = this.checkShellTarget(t.raw, dir, t.del);
        if (!d.allowed) return d;
      }
    }
    return { allowed: true };
  }

  /** Path check for a write. `definite`: from a file tool (always resolved) vs. a shell guess. */
  checkWriteTarget(target: string, cwd: string = this.root, definite = true): G0Decision {
    const abs = this.joinRaw(cwd, target);
    const real = this.resolveReal(abs);
    const rel = this.relativeInside(this.rootReal, real);
    if (rel === undefined) {
      if (!definite && (this.writableOutside.includes(this.norm(real)) || this.writableOutside.includes(this.norm(this.path.resolve(abs))))) {
        return { allowed: true };
      }
      return { allowed: false, rule: 'outside_worktree', path: target, reason: `write outside the worktree: ${target} (resolves to ${real})` };
    }
    // Check both the real location and the path as written (inside the worktree).
    const lexical = this.relativeInside(this.root, this.path.resolve(abs));
    for (const r of [rel, lexical]) {
      if (r === undefined || r === '') continue;
      const posix = r.split(this.path.sep).join('/');
      const hit = this.protectedRes.findIndex((re) => re.test(posix));
      if (hit >= 0) {
        return {
          allowed: false,
          rule: 'protected_path',
          path: target,
          reason: `protected file: ${posix} (matches "${this.protectedPaths[hit]}")`,
        };
      }
    }
    return { allowed: true };
  }

  private checkShellTarget(raw: string, dir: string | undefined, isDelete: boolean): G0Decision {
    if (!raw || this.writableOutside.includes(this.norm(raw))) return { allowed: true };
    const expanded = this.expand(raw);
    if (expanded === undefined) return { allowed: true }; // unknown variable: best effort (D-19)
    const absolute = this.path.isAbsolute(expanded);
    if (!absolute && dir === undefined) return { allowed: true }; // cwd unknown after `cd $VAR`
    const d = this.checkWriteTarget(expanded, dir ?? this.root, false);
    if (!d.allowed) return d;
    if (isDelete) {
      const real = this.resolveReal(this.joinRaw(dir ?? this.root, expanded));
      if (this.relativeInside(this.rootReal, real) === '') {
        return { allowed: false, rule: 'protected_path', path: raw, reason: 'deleting the worktree root would remove protected files' };
      }
    }
    return { allowed: true };
  }

  /** Expand `~` and $HOME-style variables; undefined if another variable is involved. */
  private expand(word: string): string | undefined {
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

  /** `cwd` + `target` without lexical normalisation (so `..` is applied after symlinks). */
  private joinRaw(cwd: string, target: string): string {
    if (this.path.isAbsolute(target)) {
      // win32: `\foo` is rooted on the current drive
      if (this.win && /^[\\/](?![\\/])/.test(target)) return this.path.parse(cwd).root.replace(/[\\/]$/, '') + target;
      return target;
    }
    return `${cwd}${this.path.sep}${target}`;
  }

  /** Resolve symlinks and `..` segment by segment, the way the OS walks the path. */
  private resolveReal(abs: string): string {
    const p = this.path;
    const root = p.parse(p.resolve(abs)).root;
    const rest = abs.slice(p.parse(abs).root.length);
    let cur = this.safeReal(root) ?? root;
    let exists = true;
    for (const seg of rest.split(this.win ? /[\\/]+/ : /\/+/)) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        cur = p.dirname(cur);
        continue;
      }
      const next = p.join(cur, seg);
      if (exists) {
        const r = this.safeReal(next);
        if (r !== undefined) {
          cur = r;
          continue;
        }
        exists = false;
      }
      cur = next;
    }
    return cur;
  }

  private safeReal(p: string): string | undefined {
    try {
      return this.realpath(p);
    } catch {
      return undefined;
    }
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

export function isBlockedToolCall(e: AgentEvent): boolean {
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
