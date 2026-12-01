import { cp, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';
import { aidevHome } from '../paths.js';
import type { Skill, SkillRegistry } from './types.js';

const SkillFileSchema = z.object({
  description: z.string().min(1),
  implementPrompt: z.string().min(1),
  reviewCriteria: z.string().min(1),
  extraGates: z
    .array(
      z.object({
        name: z.string().min(1),
        run: z.string().min(1),
        timeout: z.number().positive().optional(),
        retry_on_flaky: z.number().int().min(0).optional(),
      }),
    )
    .default([]),
  outputFormat: z.string().optional(),
});

export interface SkillWarning {
  name: string;
  message: string;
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

/** Copy built-in skills into `<dest>/<name>/` when that directory does not exist. Never overwrites. Returns the seeded names. */
export async function seedBuiltinSkills(dest: string = skillsDir(), source: string = builtinSkillsDir()): Promise<string[]> {
  await mkdir(dest, { recursive: true });
  const seeded: string[] = [];
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const target = join(dest, entry.name);
    if (await exists(target)) continue;
    await cp(join(source, entry.name), target, { recursive: true, errorOnExist: true, force: false });
    seeded.push(entry.name);
  }
  return seeded;
}

/** Load all skills; invalid ones are reported in `warnings`, never thrown. */
export async function loadSkills(dir: string = skillsDir()): Promise<SkillLoadResult> {
  const result: SkillLoadResult = { skills: [], warnings: [] };
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return result;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    try {
      const raw = parse(await readFile(join(dir, entry.name, 'skill.yaml'), 'utf8'));
      const parsed = SkillFileSchema.safeParse(raw);
      if (!parsed.success) {
        result.warnings.push({ name: entry.name, message: parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ') });
        continue;
      }
      result.skills.push({ name: entry.name, ...parsed.data });
    } catch (err) {
      result.warnings.push({ name: entry.name, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}

/** File-based registry; re-reads the directory on each call so edits apply to new tasks. */
export class FileSkillRegistry implements SkillRegistry {
  lastWarnings: SkillWarning[] = [];

  constructor(private readonly dir: string = skillsDir()) {}

  async list(): Promise<Skill[]> {
    const { skills, warnings } = await loadSkills(this.dir);
    this.lastWarnings = warnings;
    return skills;
  }

  async get(name: string): Promise<Skill | undefined> {
    return (await this.list()).find((s) => s.name === name);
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
