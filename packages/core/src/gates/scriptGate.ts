/**
 * Script (command) gates and the SPEC §5 contract:
 *  - exit 0 → pass, 2 → env_error, any other non-zero / timeout / signal → fail
 *  - stdout JSON `{gate,status,summary,findings:[{file,line,severity,message}]}`
 *  - non-JSON stdout → the last 200 lines of output become one finding
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { Finding, Severity } from '../types.js';
import { DEFAULT_GATE_TIMEOUT_SEC } from './config.js';
import { runCommand, type RunCommandResult } from './process.js';
import type { GateDefinition, GateResult } from './types.js';

export const OUTPUT_TAIL_LINES = 200;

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
  findings: z.array(contractFindingSchema).optional(),
});

export interface ParsedContract {
  summary?: string;
  findings: Finding[];
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Parse gate stdout as the JSON contract. Accepts the whole stdout, or else its last
 * non-empty line (tools such as `npm run` print a banner before the script output).
 * Returns undefined when stdout is not a contract object.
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
  const parsed = contractSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const findings: Finding[] = (parsed.data.findings ?? []).map((f) => ({
    file: f.file ?? '',
    line: f.line ?? 0,
    severity: (f.severity ?? 'major') as Severity,
    message: typeof f.message === 'string' ? f.message : f.message === undefined ? '' : JSON.stringify(f.message),
  }));
  const result: ParsedContract = { findings };
  if (parsed.data.summary !== undefined) result.summary = parsed.data.summary;
  return result;
}

export function tailLines(text: string, n = OUTPUT_TAIL_LINES): string {
  const lines = text.replace(/\s+$/, '').split(/\r?\n/);
  return lines.slice(-n).join('\n');
}

const SCRIPT_EXT = /\.(?:[cm]?[jt]s|py|sh|bash|ps1|bat|cmd|rb|pl|php)$/i;

/**
 * Hash of what a gate executes: the command string plus the content of every command
 * token that names an existing script file inside `cwd` (e.g. `node scripts/check.mjs`).
 * Data-file arguments are not hashed (only script extensions).
 */
export function hashGateCommand(command: string, cwd: string): string {
  const h = createHash('sha256').update('cmd\0').update(command);
  const tokens = command.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const t = token.replace(/^["']|["']$/g, '');
    if (!t || t.startsWith('-') || !SCRIPT_EXT.test(t)) continue;
    const abs = resolve(cwd, t);
    const rel = relative(cwd, abs);
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || seen.has(rel)) continue;
    try {
      if (!statSync(abs).isFile()) continue;
      h.update('\0file\0').update(rel.split('\\').join('/')).update('\0').update(readFileSync(abs));
      seen.add(rel);
    } catch {
      /* not a file */
    }
  }
  return h.digest('hex');
}

/** Map one command execution to a GateResult. */
export function toGateResult(name: string, timeoutSec: number, r: RunCommandResult): GateResult {
  const outputFinding = (prefix?: string): Finding => {
    const tail = tailLines(r.output);
    const message = [prefix, tail || '(no output)'].filter(Boolean).join('\n');
    return { file: '', line: 0, severity: 'major', message };
  };
  if (r.spawnError !== undefined) {
    return { gate: name, status: 'env_error', summary: `failed to start: ${r.spawnError}`, findings: [] };
  }
  if (r.timedOut) {
    return { gate: name, status: 'fail', summary: `timed out after ${timeoutSec}s`, findings: [outputFinding(`Gate "${name}" timed out after ${timeoutSec}s.`)] };
  }
  const status: GateResult['status'] = r.exitCode === 0 ? 'pass' : r.exitCode === 2 ? 'env_error' : 'fail';
  const contract = parseGateStdout(r.stdout);
  const exitDesc = r.exitCode === null ? `killed by ${r.signal ?? 'signal'}` : `exit code ${r.exitCode}`;
  if (contract) {
    return { gate: name, status, summary: contract.summary ?? exitDesc, findings: contract.findings };
  }
  // Not JSON: the output tail is the finding (only meaningful when the gate did not pass).
  return { gate: name, status, summary: exitDesc, findings: status === 'pass' ? [] : [outputFinding()] };
}

export interface ScriptGateContext {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  defaultTimeoutSec?: number;
}

/** Run one command gate, retrying up to `retry_on_flaky` times while it fails. */
export async function runScriptGate(def: GateDefinition, ctx: ScriptGateContext): Promise<GateResult> {
  const timeoutSec = def.timeout ?? ctx.defaultTimeoutSec ?? DEFAULT_GATE_TIMEOUT_SEC;
  const attempts = 1 + (def.retry_on_flaky ?? 0);
  const scriptHash = hashGateCommand(def.run, ctx.cwd);
  const started = Date.now();
  let result: GateResult | undefined;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const env = { ...(ctx.env ?? process.env), AIDEV_GATE: def.name, AIDEV_GATE_ATTEMPT: String(attempt) };
    const r = await runCommand({ command: def.run, cwd: ctx.cwd, timeoutMs: timeoutSec * 1000, env });
    result = toGateResult(def.name, timeoutSec, r);
    if (result.status !== 'fail') {
      if (attempt > 1) result.summary = `${result.summary} (attempt ${attempt}/${attempts}, flaky)`;
      break;
    }
    if (attempts > 1) result.summary = `${result.summary} (attempt ${attempt}/${attempts})`;
  }
  return { ...result!, scriptHash, durationMs: Date.now() - started };
}
