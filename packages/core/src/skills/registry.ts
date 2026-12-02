import { cp, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';
import { gateHarnessFields, refineGateDefinition } from '../gates/config.js';
import { AGENT_EFFORTS, AGENT_PROVIDER_IDS } from '../agents/types.js';
import { implementerProviderError } from '../orchestrator/agentProviders.js';
import { aidevHome } from '../paths.js';
import type { Skill, SkillRegistry, SkillSource } from './types.js';

const nullToUndef = (v: unknown) => (v === null ? undefined : v);

const MAX_MODEL_LENGTH = 200;
const EMPTY_TO_UNDEF = (v: unknown) => (v === null || (typeof v === 'string' && v.trim() === '') ? undefined : v);

/** One role's agent (same rules as Settings, D-101/D-119): provider claude|codex, model without whitespace, effort valid for the provider. */
const skillAgentSchema = (role: 'implementer' | 'reviewer') =>
  z
    .strictObject({
      provider: z.preprocess(EMPTY_TO_UNDEF, z.enum(AGENT_PROVIDER_IDS).optional()),
      model: z.preprocess(
        (v) => (typeof v === 'string' ? EMPTY_TO_UNDEF(v.trim()) : EMPTY_TO_UNDEF(v)),
        z
          .string()
          .max(MAX_MODEL_LENGTH, `model is too long (max ${MAX_MODEL_LENGTH} characters)`)
          .regex(/^[^\s\u0000-\u001f]+$/, 'model must not contain whitespace or control characters')
          .optional(),
      ),
      effort: z.preprocess((v) => (typeof v === 'string' ? EMPTY_TO_UNDEF(v.trim()) : EMPTY_TO_UNDEF(v)), z.string().optional()),
    })
    .superRefine((a, ctx) => {
      if (role === 'implementer') {
        const err = implementerProviderError(a.provider);
        if (err) ctx.addIssue({ code: 'custom', message: err, path: ['provider'] });
      }
      if (a.effort === undefined) return;
      const provider = a.provider ?? (role === 'implementer' ? 'claude' : undefined);
      const allowed = provider ? AGENT_EFFORTS[provider] : [...new Set(AGENT_PROVIDER_IDS.flatMap((p) => AGENT_EFFORTS[p]))];
      if (!allowed.includes(a.effort)) ctx.addIssue({ code: 'custom', message: `effort${provider ? ` for ${provider}` : ''} must be one of: ${allowed.join(', ')}`, path: ['effort'] });
    });

const SkillFileSchema = z.object({
  description: z.string().min(1),
  implementPrompt: z.string().min(1),
  reviewCriteria: z.string().min(1),
  extraGates: z.preprocess(nullToUndef, z
    .array(
      z
        .object({
          name: z.string().min(1),
          run: z.string().min(1).optional(),
          runtime: z.enum(['shell', 'python', 'node', 'binary']).optional(),
          args: z.array(z.string()).optional(),
          use: z.string().min(1).optional(),
          with: z.record(z.string(), z.unknown()).optional(),
          timeout: z.number().positive().optional(),
          retry_on_flaky: z.number().int().min(0).optional(),
          ...gateHarnessFields,
        })
        .superRefine((g, ctx) => refineGateDefinition(g, (message, path) => ctx.addIssue({ code: 'custom', message, path: [path] }))),
    )
    .default([])),
  outputFormat: z.preprocess(nullToUndef, z.string().optional()),
  draft: z.preprocess(nullToUndef, z.boolean().optional()),
  whenToUse: z.preprocess(nullToUndef, z.string().trim().min(1).optional()),
  agents: z.preprocess(
    nullToUndef,
    z.strictObject({ implementer: z.preprocess(nullToUndef, skillAgentSchema('implementer').optional()), reviewer: z.preprocess(nullToUndef, skillAgentSchema('reviewer').optional()) }).optional(),
  ),
  maxIterations: z.preprocess(nullToUndef, z.number().int().min(1).max(50).optional()),
  approvals: z.preprocess(nullToUndef, z.strictObject({ plan: z.boolean().optional(), pr: z.boolean().optional() }).optional()),
  tools: z.preprocess(
    nullToUndef,
    z.strictObject({ bash: z.boolean().optional(), writeAllow: z.array(z.string().trim().min(1)).max(100).optional() }).optional(),
  ),
});
const KNOWN_KEYS = new Set(Object.keys(SkillFileSchema.shape));

export interface SkillWarning {
  name: string;
  message: string;
  /** Which directory the broken skill is in (B-032). */
  source?: SkillSource;
}

export interface SkillLoadResult {
  skills: Skill[];
  warnings: SkillWarning[];
}

/** `<aidev home>/skills`. */
export function skillsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(aidevHome(env), 'skills');
}

/** Built-in skills shipped in the package. `src/skills` and `dist/skills` are both two levels below the package root. */
export function builtinSkillsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills');
}

const MARKER = '.seeded.json';

/**
 * Seed built-in skills that are absent AND were never seeded before (tracked in `<dest>/.seeded.json`),
 * so a built-in the user deleted stays deleted. Never overwrites. Returns the names seeded now;
 * a missing source dir yields [].
 */
export async function seedBuiltinSkills(dest: string = skillsDir(), source: string = builtinSkillsDir()): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(source, { withFileTypes: true });
  } catch {
    return [];
  }
  await mkdir(dest, { recursive: true });
  const markerPath = join(dest, MARKER);
  let previous: string[] = [];
  try {
    const parsed: unknown = JSON.parse(await readFile(markerPath, 'utf8'));
    if (Array.isArray(parsed)) previous = parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    /* no marker yet */
  }
  const seen = new Set(previous);
  const seeded: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || seen.has(entry.name)) continue;
    const target = join(dest, entry.name);
    if (!(await exists(target))) {
      await cp(join(source, entry.name), target, { recursive: true, errorOnExist: true, force: false });
      seeded.push(entry.name);
    }
    seen.add(entry.name);
  }
  if (seen.size !== previous.length) await writeFile(markerPath, JSON.stringify([...seen].sort(), null, 2) + '\n');
  return seeded;
}

export interface LoadSkillsOptions {
  /** Default 'global'. */
  source?: SkillSource;
  /** Is this skill, as read from disk, an untouched built-in? Only asked for global skills. */
  isBuiltin?: (name: string, rawText: string) => Promise<boolean>;
}

/** Load all skills of one directory; invalid ones are reported in `warnings`, never thrown. */
export async function loadSkills(dir: string = skillsDir(), opts: LoadSkillsOptions = {}): Promise<SkillLoadResult> {
  const source = opts.source ?? 'global';
  const warn = (name: string, message: string) => result.warnings.push({ name, message, source });
  const result: SkillLoadResult = { skills: [], warnings: [] };
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return result;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    try {
      // stat (not dirent) so symlinked skill directories are followed.
      if (!(await stat(join(dir, entry.name))).isDirectory()) continue;
      const text = await readFile(join(dir, entry.name, 'skill.yaml'), 'utf8');
      const raw = parse(text);
      const parsed = SkillFileSchema.safeParse(raw);
      if (!parsed.success) {
        warn(entry.name, parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '));
        continue;
      }
      const unknown = raw && typeof raw === 'object' ? Object.keys(raw).filter((k) => !KNOWN_KEYS.has(k)) : [];
      if (unknown.length > 0) warn(entry.name, `unknown keys ignored: ${unknown.join(', ')}`);
      const { draft, ...def } = parsed.data;
      const kind = draft ? 'draft' : source === 'global' && (await opts.isBuiltin?.(entry.name, text)) ? 'built-in' : 'custom';
      result.skills.push({ name: entry.name, source, kind, ...def });
    } catch (err) {
      warn(entry.name, err instanceof Error ? err.message : String(err));
    }
  }
  return result;
}

/** `<root>/.aidev/skills` of a repo or a task worktree. */
export function projectSkillsDir(root: string): string {
  return join(root, '.aidev', 'skills');
}

const normalizeText = (t: string) => t.replace(/\r\n/g, '\n');

/**
 * File-based registry (B-032): global skills from `dir`, plus the project's from `<projectPath>/.aidev/skills` when a
 * path is given (the project one wins by name). Nothing is cached: every call re-reads the disk, so a hand edit shows
 * at once and new tasks see it.
 */
export class FileSkillRegistry implements SkillRegistry {
  lastWarnings: SkillWarning[] = [];

  constructor(
    private readonly dir: string = skillsDir(),
    private readonly builtinDir: string = builtinSkillsDir(),
  ) {}

  /** Names listed in `<dir>/.seeded.json`. */
  private async seededNames(): Promise<Set<string>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(join(this.dir, MARKER), 'utf8'));
      if (Array.isArray(parsed)) return new Set(parsed.filter((x): x is string => typeof x === 'string'));
    } catch {
      /* never seeded */
    }
    return new Set();
  }

  async list(projectPath?: string): Promise<Skill[]> {
    const seeded = await this.seededNames();
    const isBuiltin = async (name: string, text: string) => {
      if (!seeded.has(name)) return false;
      try {
        return normalizeText(await readFile(join(this.builtinDir, name, 'skill.yaml'), 'utf8')) === normalizeText(text);
      } catch {
        return false;
      }
    };
    const global = await loadSkills(this.dir, { source: 'global', isBuiltin });
    const project = projectPath ? await loadSkills(projectSkillsDir(projectPath), { source: 'project' }) : { skills: [], warnings: [] };
    this.lastWarnings = [...global.warnings, ...project.warnings];
    const byName = new Map<string, Skill>();
    for (const s of [...global.skills, ...project.skills]) byName.set(s.name, s);
    return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  async get(name: string, projectPath?: string): Promise<Skill | undefined> {
    return (await this.list(projectPath)).find((s) => s.name === name);
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}
