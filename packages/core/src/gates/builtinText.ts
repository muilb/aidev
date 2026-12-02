/**
 * Text-hygiene built-in gates (B-043): `secrets`, `md-links`, `todo-left`.
 * They look at the lines the task added (`git diff -U0 base_ref`) or at changed Markdown files.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { z } from 'zod';
import { SECRET_ASSIGNMENT_PATTERN, SECRET_TOKEN_PATTERNS } from '../providers/errors.js';
import type { Finding } from '../types.js';
import { changedPaths, defineBuiltin, type BuiltinOutcome } from './builtinCore.js';
import { addedLines } from './builtinGit.js';
import { matchesAny } from './glob.js';

const ignoreSchema = z.array(z.string().trim().min(1)).default([]);

const done = (what: string, scanned: number, findings: Finding[]): BuiltinOutcome => ({
  status: findings.length === 0 ? 'pass' : 'fail',
  summary: findings.length === 0 ? `${what}: nothing found in ${scanned} file(s)` : `${what}: ${findings.length} finding(s) in ${scanned} file(s)`,
  findings,
});

/** Shannon entropy in bits per character. */
export function shannonEntropy(s: string): number {
  if (s.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Is the value of a `key = value` assignment plausibly a literal secret (not code, not an env lookup)? */
function looksLikeSecretValue(value: string, minEntropy: number): boolean {
  const v = value.replace(/["'`]+$/, '');
  if (v.length < 8) return false;
  if (/[(){}<>$]/.test(v) || /^(?:process\.env|os\.environ|import\.meta|getenv|env\.)/i.test(v)) return false;
  if (!/[A-Za-z]/.test(v) || !/\d/.test(v)) return false;
  return shannonEntropy(v) >= minEntropy;
}

/** Labels of the secret shapes found in one line. Never returns the matched text. */
export function findSecretLabels(line: string, minEntropy: number): string[] {
  const labels: string[] = [];
  for (const { label, re } of SECRET_TOKEN_PATTERNS) {
    if (line.match(re) && !labels.includes(label)) labels.push(label);
  }
  for (const m of line.matchAll(SECRET_ASSIGNMENT_PATTERN)) {
    const key = m[1] ?? '';
    if (looksLikeSecretValue(m[0].slice(key.length), minEntropy)) {
      labels.push('credential assignment');
      break;
    }
  }
  return labels;
}

export const secretsGate = defineBuiltin(
  'secrets',
  1,
  z.strictObject({ ignore: ignoreSchema, min_entropy: z.number().positive().max(8).default(3) }),
  async (w, ctx) => {
    const files = changedPaths(ctx).filter((f) => !matchesAny(w.ignore, f));
    const findings: Finding[] = [];
    for (const file of files) {
      for (const { line, text } of await addedLines(ctx.context.worktree, ctx.context.base_ref, file, ctx.signal)) {
        for (const label of findSecretLabels(text, w.min_entropy)) {
          findings.push({
            file,
            line,
            severity: 'critical',
            message: `Possible secret (${label}) in an added line; the value is not shown. Remove it and read it from the environment or a secret store.`,
          });
        }
      }
    }
    return done('secrets', files.length, findings);
  },
);

const TODO_RE = /\b(TODO|FIXME)\b/g;
const ISSUE_REF = /^(?:\([^)]*|\[[^\]]*|:?\s*)(?:#\d+|\b[A-Z][A-Z0-9]*-\d+)/;

export const todoLeftGate = defineBuiltin(
  'todo-left',
  1,
  z.strictObject({ ignore: ignoreSchema, allow_with_issue: z.boolean().default(false) }),
  async (w, ctx) => {
    const files = changedPaths(ctx).filter((f) => !matchesAny(w.ignore, f));
    const findings: Finding[] = [];
    for (const file of files) {
      for (const { line, text } of await addedLines(ctx.context.worktree, ctx.context.base_ref, file, ctx.signal)) {
        for (const m of text.matchAll(TODO_RE)) {
          const rest = text.slice((m.index ?? 0) + m[0].length);
          if (w.allow_with_issue && ISSUE_REF.test(rest)) continue;
          findings.push({
            file,
            line,
            severity: 'major',
            message: `New ${m[1] ?? 'TODO'} left in the code${w.allow_with_issue ? ' without an issue reference (e.g. TODO(#123))' : ''}. Finish it or remove the marker.`,
          });
        }
      }
    }
    return done('todo-left', files.length, findings);
  },
);

const MD_FILE = /\.(?:md|markdown|mdx)$/i;
const MAX_MD_BYTES = 2 * 1024 * 1024;
const INLINE_LINK = /!?\[[^\]]*\]\(\s*(<[^>]*>|[^)\s]*)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const REF_DEF = /^\s{0,3}\[[^\]]+\]:\s*(<[^>]+>|\S+)/;

/** Link targets of a Markdown text with their 1-based lines (code fences and inline code are skipped). */
export function markdownLinkTargets(text: string): { line: number; target: string }[] {
  const out: { line: number; target: string }[] = [];
  let fence: string | undefined;
  text.split(/\r?\n/).forEach((raw, i) => {
    const f = /^\s{0,3}(```+|~~~+)/.exec(raw);
    if (f) {
      const marker = f[1]!.slice(0, 3);
      if (fence === undefined) fence = marker;
      else if (fence === marker) fence = undefined;
      return;
    }
    if (fence !== undefined) return;
    const line = raw.replace(/`[^`]*`/g, '');
    const def = REF_DEF.exec(line);
    if (def) out.push({ line: i + 1, target: def[1]! });
    for (const m of line.matchAll(INLINE_LINK)) out.push({ line: i + 1, target: m[1]! });
  });
  return out;
}

/** The repo-relative path a relative link points to, or undefined when it is not a relative file link. */
export function relativeLinkPath(fromFile: string, rawTarget: string): string | undefined {
  let t = rawTarget.trim();
  if (t.startsWith('<') && t.endsWith('>')) t = t.slice(1, -1).trim();
  if (!t || t.startsWith('#') || t.startsWith('/') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(t) || /\{\{|\$\{/.test(t)) return undefined;
  t = t.replace(/[?#].*$/, '');
  if (!t) return undefined;
  try {
    t = decodeURIComponent(t);
  } catch {
    /* keep the raw text */
  }
  return posix.normalize(posix.join(posix.dirname(fromFile), t.replace(/\\/g, '/')));
}

export const mdLinksGate = defineBuiltin('md-links', 1, z.strictObject({ ignore: ignoreSchema }), (w, ctx) => {
  const root = ctx.context.worktree;
  const files = changedPaths(ctx).filter((f) => MD_FILE.test(f) && !matchesAny(w.ignore, f));
  const findings: Finding[] = [];
  let scanned = 0;
  for (const file of files) {
    const abs = join(root, file);
    let text: string;
    try {
      if (!statSync(abs).isFile() || statSync(abs).size > MAX_MD_BYTES) continue;
      text = readFileSync(abs, 'utf8');
    } catch {
      continue; // deleted or unreadable
    }
    scanned += 1;
    for (const { line, target } of markdownLinkTargets(text)) {
      const rel = relativeLinkPath(file, target);
      if (rel === undefined) continue;
      if (rel === '..' || rel.startsWith('../')) {
        findings.push({ file, line, severity: 'major', message: `Link "${target}" points outside the repository.` });
      } else if (!existsSync(join(root, rel))) {
        findings.push({ file, line, severity: 'major', message: `Broken link "${target}": ${rel} does not exist.` });
      }
    }
  }
  return done('md-links', scanned, findings);
});
