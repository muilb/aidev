/**
 * Script (command) gates and the SPEC §5 contract:
 *  - exit 0 → pass, 2 → env_error, any other non-zero / timeout / signal → fail
 *  - stdout JSON `{gate,status,summary,findings:[{file,line,severity,message}]}`
 *  - non-JSON stdout → the last 200 lines of output become one finding
 *  - contract v2 (B-038), optional: `metrics` (object of finite numbers) and `cache_key` (string);
 *    invalid values are dropped, never failing the gate
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { Finding, Severity } from '../types.js';
import { hashBuiltinGate } from './builtinGates.js';
import { DEFAULT_GATE_TIMEOUT_SEC } from './config.js';
import { runCommand, type RunCommandResult } from './process.js';
import { defaultPythonResolver, resolveGateLaunch, type PythonResolver } from './runtime.js';
import type { GateDefinition, GateResult } from './types.js';

export const OUTPUT_TAIL_LINES = 200;
/** Max characters of one finding message. */
export const MAX_FINDING_MESSAGE_CHARS = 20_000;
/** Lines longer than this are truncated inside finding messages. */
export const MAX_LINE_CHARS = 2_000;
/** Max findings taken from a gate's JSON contract. */
export const MAX_CONTRACT_FINDINGS = 200;

const severities = ['critical', 'major', 'minor'] as const;

const contractFindingSchema = z.object({
  file: z.string().optional().catch(undefined),
  line: z.coerce.number().int().nonnegative().optional().catch(undefined),
  severity: z.enum(severities).optional().catch(undefined),
  message: z.unknown().optional(),
});

const contractSchema = z.object({
  gate: z.string().optional().catch(undefined),
  status: z.string().optional().catch(undefined),
  summary: z.string().optional().catch(undefined),
  findings: z.array(z.unknown()).optional().catch(undefined),
  metrics: z.unknown().optional(),
  cache_key: z.unknown().optional(),
});

const CONTRACT_KEYS = ['gate', 'status', 'summary', 'findings', 'metrics', 'cache_key'];
/** Limits for contract v2 fields. */
export const MAX_METRICS = 50;
export const MAX_METRIC_NAME_CHARS = 100;
export const MAX_CACHE_KEY_CHARS = 512;

export interface ParsedContract {
  summary?: string;
  findings: Finding[];
  metrics?: Record<string, number>;
  cacheKey?: string;
}

/** Keep the finite-number entries of a `metrics` object (first MAX_METRICS); undefined when none. */
export function parseMetrics(raw: unknown): Record<string, number> | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = Object.create(null) as Record<string, number>;
  let n = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (n >= MAX_METRICS) break;
    if (FORBIDDEN_KEYS.has(k)) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || !k || k.length > MAX_METRIC_NAME_CHARS) continue;
    out[k] = v;
    n++;
  }
  // A plain object again (toEqual/JSON friendly); the forbidden keys were never copied.
  return n > 0 ? { ...out } : undefined;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function parseCacheKey(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= MAX_CACHE_KEY_CHARS ? raw : undefined;
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Truncate long lines and cap the total size. `keep: 'end'` keeps the tail (for command
 * output, where the error is usually last); `'start'` keeps the head.
 */
export function capMessage(text: string, keep: 'start' | 'end' = 'start', max = MAX_FINDING_MESSAGE_CHARS): string {
  let s = text
    .split('\n')
    .map((l) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}… [line truncated]` : l))
    .join('\n');
  if (s.length > max) {
    s = keep === 'end' ? `[truncated]\n${s.slice(s.length - max)}` : `${s.slice(0, max)}\n[truncated]`;
  }
  return s;
}

/**
 * Parse gate stdout as the JSON contract. Accepts the whole stdout, or else its last
 * non-empty line (tools such as `npm run` print a banner before the script output).
 * Returns undefined unless stdout is an object with at least one contract key.
 */
export function parseGateStdout(stdout: string): ParsedContract | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  let raw = tryJson(trimmed);
  if (raw === undefined) {
    const lastLine = trimmed.split(/\r?\n/).filter((l) => l.trim()).at(-1)?.trim();
    if (lastLine?.startsWith('{')) raw = tryJson(lastLine);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  if (!CONTRACT_KEYS.some((k) => k in raw)) return undefined;
  const parsed = contractSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const rawFindings = parsed.data.findings ?? [];
  const findings: Finding[] = [];
  for (const item of rawFindings.slice(0, MAX_CONTRACT_FINDINGS)) {
    const f = contractFindingSchema.safeParse(item);
    if (!f.success) continue;
    const m = f.data.message;
    findings.push({
      file: f.data.file ?? '',
      line: f.data.line ?? 0,
      severity: (f.data.severity ?? 'major') as Severity,
      message: capMessage(typeof m === 'string' ? m : m === undefined ? '' : JSON.stringify(m)),
    });
  }
  if (rawFindings.length > MAX_CONTRACT_FINDINGS) {
    findings.push({
      file: '',
      line: 0,
      severity: 'major',
      message: `${rawFindings.length - MAX_CONTRACT_FINDINGS} more finding(s) omitted (limit ${MAX_CONTRACT_FINDINGS}).`,
    });
  }
  const result: ParsedContract = { findings };
  if (parsed.data.summary !== undefined) result.summary = capMessage(parsed.data.summary);
  const metrics = parseMetrics(parsed.data.metrics);
  if (metrics) result.metrics = metrics;
  const cacheKey = parseCacheKey(parsed.data.cache_key);
  if (cacheKey !== undefined) result.cacheKey = cacheKey;
  return result;
}

export function tailLines(text: string, n = OUTPUT_TAIL_LINES): string {
  const lines = text.replace(/\s+$/, '').split(/\r?\n/);
  return lines.slice(-n).join('\n');
}

const SCRIPT_EXT = /\.(?:[cm]?[jt]s|py|sh|bash|ps1|bat|cmd|rb|pl|php)$/i;

/** Relative POSIX path of `token` when it is an existing file inside `cwd`, else undefined. */
function fileInside(token: string, cwd: string): string | undefined {
  const abs = resolve(cwd, token);
  const rel = relative(cwd, abs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
  try {
    return statSync(abs).isFile() ? rel.split('\\').join('/') : undefined;
  } catch {
    return undefined;
  }
}

const isShell = (d: GateDefinition | string): d is string => typeof d === 'string';
const usesShell = (d: GateDefinition): boolean => (d.runtime ?? 'shell') === 'shell';

/**
 * Script files inside `cwd` referenced by a gate, as relative POSIX paths.
 *  - shell (a command string, or a definition without/with `runtime: shell`): tokens of the command
 *    split on whitespace and shell operators; only names with a script extension that exist as files
 *    count (data-file arguments are ignored).
 *  - python / node / binary: `run` itself (any extension) plus args that look like script files.
 */
export function referencedScripts(gate: GateDefinition | string, cwd: string): string[] {
  const out = new Set<string>();
  if (!isShell(gate) && gate.run === undefined) return []; // `use: builtin/…` runs no script file
  if (isShell(gate) || usesShell(gate)) {
    const command = isShell(gate) ? gate : gate.run ?? '';
    const tokens = command.match(/"[^"]*"|'[^']*'|[^\s;&|<>()`]+/g) ?? [];
    for (const token of tokens) {
      const t = token.replace(/^["']|["']$/g, '').replace(/^[A-Za-z_][A-Za-z0-9_]*=/, '');
      if (!t || t.startsWith('-') || !SCRIPT_EXT.test(t)) continue;
      const rel = fileInside(t, cwd);
      if (rel) out.add(rel);
    }
  } else {
    const own = fileInside(gate.run ?? '', cwd);
    if (own) out.add(own);
    for (const a of gate.args ?? []) {
      if (SCRIPT_EXT.test(a)) {
        const rel = fileInside(a, cwd);
        if (rel) out.add(rel);
      }
    }
  }
  return [...out].sort();
}

/**
 * Hash of what a gate executes: the command (or runtime + program + args) plus the content of each
 * referenced script. A plain command string, or a shell definition, hashes exactly as before B-039.
 */
export function hashGateCommand(gate: GateDefinition | string, cwd: string): string {
  if (!isShell(gate) && gate.use !== undefined) return hashBuiltinGate(gate);
  const h = createHash('sha256');
  if (isShell(gate)) h.update('cmd\0').update(gate);
  else if (usesShell(gate)) h.update('cmd\0').update(gate.run ?? '');
  else h.update('rt\0').update(gate.runtime ?? '').update('\0').update(gate.run ?? '').update('\0').update(JSON.stringify(gate.args ?? []));
  for (const rel of referencedScripts(gate, cwd)) {
    try {
      h.update('\0file\0').update(rel).update('\0').update(readFileSync(resolve(cwd, rel)));
    } catch {
      /* vanished */
    }
  }
  return h.digest('hex');
}

/** Map one command execution to a GateResult. */
export function toGateResult(name: string, timeoutSec: number, r: RunCommandResult): GateResult {
  const outputFinding = (prefix?: string): Finding => {
    const tail = capMessage(tailLines(r.output), 'end');
    const message = [prefix, tail || '(no output)'].filter(Boolean).join('\n');
    return { file: '', line: 0, severity: 'major', message };
  };
  if (r.spawnError !== undefined) {
    return { gate: name, status: 'env_error', summary: `failed to start: ${r.spawnError}`, findings: [] };
  }
  if (r.aborted) return { gate: name, status: 'env_error', summary: 'aborted', findings: [] };
  if (r.timedOut) {
    return { gate: name, status: 'fail', summary: `timed out after ${timeoutSec}s`, findings: [outputFinding(`Gate "${name}" timed out after ${timeoutSec}s.`)] };
  }
  const status: GateResult['status'] = r.exitCode === 0 ? 'pass' : r.exitCode === 2 ? 'env_error' : 'fail';
  const contract = parseGateStdout(r.stdout);
  const exitDesc = r.exitCode === null ? `killed by ${r.signal ?? 'signal'}` : `exit code ${r.exitCode}`;
  const findings = contract?.findings ?? [];
  // A gate that did not pass must explain itself: fall back to the output tail.
  if (status !== 'pass' && findings.length === 0) findings.push(outputFinding());
  return {
    gate: name,
    status,
    summary: contract?.summary ?? exitDesc,
    findings,
    ...(contract?.metrics ? { metrics: contract.metrics } : {}),
    ...(contract?.cacheKey !== undefined ? { cacheKey: contract.cacheKey } : {}),
  };
}

/** Secrets never passed to gate processes by default: gates run repo-controlled commands and their output reaches prompts and the audit log. */
export const SCRUBBED_ENV_VARS: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'TYPESAFE_API_KEY',
  'TYPESAFE_API_URL',
  'GH_TOKEN',
  'GITHUB_TOKEN',
];

/** `process.env` without SCRUBBED_ENV_VARS (names compared case-insensitively, as on Windows). */
export function defaultGateEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const scrubbed = new Set(SCRUBBED_ENV_VARS);
  return Object.fromEntries(Object.entries(base).filter(([k]) => !scrubbed.has(k.toUpperCase())));
}

export interface ScriptGateContext {
  cwd: string;
  /** Environment for the gate process. Default: `defaultGateEnv()` (process.env minus secrets). */
  env?: NodeJS.ProcessEnv;
  defaultTimeoutSec?: number;
  /** Aborting kills the running gate and stops further retries (result: env_error "aborted"). */
  signal?: AbortSignal;
  /** Finds Python for `runtime: python` gates. Default: `uv`, `python3`, `py` on the gate's PATH. Tests inject this. */
  resolvePython?: PythonResolver;
}

export function abortedResult(gate: string): GateResult {
  return { gate, status: 'env_error', summary: 'aborted', findings: [] };
}

/** Run one command gate, retrying up to `retry_on_flaky` times while it fails. */
export async function runScriptGate(def: GateDefinition, ctx: ScriptGateContext): Promise<GateResult> {
  if (def.run === undefined) {
    return { gate: def.name, status: 'env_error', summary: 'internal: a `use` gate is run by the gate session, not as a command', findings: [] };
  }
  const run = def.run;
  const timeoutSec = def.timeout ?? ctx.defaultTimeoutSec ?? DEFAULT_GATE_TIMEOUT_SEC;
  const attempts = 1 + (def.retry_on_flaky ?? 0);
  const scriptHash = hashGateCommand(def, ctx.cwd);
  const started = Date.now();
  let result: GateResult = abortedResult(def.name);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (ctx.signal?.aborted) {
      result = abortedResult(def.name);
      break;
    }
    const env = { ...(ctx.env ?? defaultGateEnv()), AIDEV_GATE: def.name, AIDEV_GATE_ATTEMPT: String(attempt) };
    let r: RunCommandResult;
    if (usesShell(def)) {
      r = await runCommand({ command: run, cwd: ctx.cwd, timeoutMs: timeoutSec * 1000, env, ...(ctx.signal ? { signal: ctx.signal } : {}) });
    } else {
      const launch = await resolveGateLaunch(def, env, ctx.resolvePython ?? defaultPythonResolver);
      if (!launch.ok) {
        // No interpreter is an environment problem, not a verdict on the code (D-03, D-50).
        result = { gate: def.name, status: 'env_error', summary: launch.summary, findings: [] };
        break;
      }
      r = await runCommand({
        command: launch.file,
        args: launch.args,
        cwd: ctx.cwd,
        timeoutMs: timeoutSec * 1000,
        env: launch.env,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
    }
    result = toGateResult(def.name, timeoutSec, r);
    if (result.status !== 'fail') {
      if (attempt > 1) result.summary = `${result.summary} (attempt ${attempt}/${attempts}, flaky)`;
      break;
    }
    if (attempts > 1) result.summary = `${result.summary} (attempt ${attempt}/${attempts})`;
  }
  return { ...result, scriptHash, durationMs: Date.now() - started };
}
