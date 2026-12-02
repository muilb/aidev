/** Skills: YAML mode, Duplicate and the New session skill card (B-037). Pure functions; the client never parses YAML (the server does). */
import type { SkillInfo, SkillIssueWire } from './types';

const BARE_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const yamlKey = (k: string) => (BARE_KEY.test(k) ? k : JSON.stringify(k));

/** A string as a YAML block literal, or null when only a quoted scalar is safe (CR, control chars, leading space/newline, extra trailing newlines). */
function blockLines(s: string): { header: string; lines: string[] } | null {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029]/.test(s) || s.startsWith(' ') || s.startsWith('\n')) return null;
  if (s.endsWith('\n\n')) return null;
  const keep = s.endsWith('\n');
  return { header: keep ? '|' : '|-', lines: (keep ? s.slice(0, -1) : s).split('\n') };
}

function emitScalar(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v);
  if (v === null || v === undefined) return 'null';
  return typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
}

const isContainer = (v: unknown): v is Record<string, unknown> | unknown[] => typeof v === 'object' && v !== null;
const isEmptyContainer = (v: unknown) => (Array.isArray(v) ? v.length === 0 : isContainer(v) && Object.keys(v).length === 0);

function emitLines(v: Record<string, unknown> | unknown[], ind: number): string[] {
  const pad = ' '.repeat(ind);
  const out: string[] = [];
  if (Array.isArray(v)) {
    for (const item of v) {
      if (isContainer(item) && !Array.isArray(item) && !isEmptyContainer(item)) {
        const sub = emitLines(item, ind + 2);
        out.push(`${pad}- ${sub[0]!.slice(ind + 2)}`, ...sub.slice(1));
      } else out.push(`${pad}- ${isContainer(item) ? JSON.stringify(item) : emitScalar(item)}`);
    }
    return out;
  }
  for (const [k, x] of Object.entries(v)) {
    if (x === undefined) continue;
    const key = yamlKey(k);
    if (isContainer(x)) {
      if (isEmptyContainer(x)) out.push(`${pad}${key}: ${Array.isArray(x) ? '[]' : '{}'}`);
      else out.push(`${pad}${key}:`, ...emitLines(x, ind + 2));
    } else if (typeof x === 'string' && x.includes('\n')) {
      const b = blockLines(x);
      if (b) out.push(`${pad}${key}: ${b.header}`, ...b.lines.map((l) => (l ? `${pad}  ${l}` : '')));
      else out.push(`${pad}${key}: ${JSON.stringify(x)}`);
    } else out.push(`${pad}${key}: ${emitScalar(x)}`);
  }
  return out;
}

/**
 * skill.yaml text for a body (what `formToBody` returns), keys in the order given. Strings are double-quoted (JSON is
 * valid YAML) or block literals. Comments of a hand-edited file are not kept: the page shows the file as saved while
 * the form has no unsaved change.
 */
export function bodyToYaml(body: Record<string, unknown>): string {
  return emitLines(body, 0).join('\n') + '\n';
}

/** Error lines of a rejected `{yaml}` save: a syntax error (`yaml`) or schema paths (`agents.reviewer.effort`). */
export function yamlIssueLines(issues: readonly SkillIssueWire[]): string[] {
  return issues.map((i) => (i.field && i.field !== 'yaml' && i.field !== 'body' ? `${i.field}: ${i.message}` : i.message));
}

/** Unused name for a copy: `name-copy`, `name-copy-2`, ... (within 64 characters). */
export function duplicateName(name: string, existing: readonly string[]): string {
  const taken = new Set(existing);
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '-copy' : `-copy-${n}`;
    const cand = `${name.slice(0, 64 - suffix.length)}${suffix}`;
    if (!taken.has(cand)) return cand;
  }
}

/** What picking a skill by hand pre-fills (D-128): approvals from the skill (else off), max iterations as a hint. */
export function skillDefaults(s: Pick<SkillInfo, 'approvals' | 'maxIterations'> | undefined): { approvePlan: boolean; approvePR: boolean; maxIterationsHint: string } {
  return { approvePlan: s?.approvals?.plan ?? false, approvePR: s?.approvals?.pr ?? false, maxIterationsHint: s?.maxIterations === undefined ? '' : String(s.maxIterations) };
}

/** One line with the skill's own defaults (rounds, approvals, agents). Empty when it sets none. */
export function skillDefaultsText(s: Pick<SkillInfo, 'approvals' | 'maxIterations' | 'agents'>): string {
  const parts: string[] = [];
  if (s.maxIterations !== undefined) parts.push(`up to ${s.maxIterations} rounds`);
  if (s.approvals?.plan) parts.push('asks plan approval');
  if (s.approvals?.pr) parts.push('asks PR approval');
  for (const role of ['implementer', 'reviewer'] as const) {
    const a = s.agents?.[role];
    if (a && (a.provider || a.model || a.effort)) parts.push(`${role}: ${[a.provider, a.model, a.effort && `effort ${a.effort}`].filter(Boolean).join(' ')}`);
  }
  return parts.join(' · ');
}
