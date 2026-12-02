/**
 * Skills API (B-033, B-034): list/read/create/update/delete skills of the global directory (`~/.aidev/skills`).
 * Project skills (`<repo>/.aidev/skills`) are read-only here (Q9b, D-128).
 */
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  isValidSkillName,
  projectSkillsDir,
  serializeSkill,
  validateSkillInput,
  validateSkillYaml,
  type Project,
  type Skill,
  type SkillIssue,
  type SkillValidation,
  type SkillWarning,
} from '@aidev/core';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from './app.js';

/** An error with a status code; `extra` is merged into the JSON body by the app's error handler (e.g. `issues`). */
class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** File operations the writer uses; a test can replace one to simulate a failure half way through a save. */
export const skillFs = {
  /** Create `path` (must not exist), write, fsync, close. */
  async writeTemp(path: string, data: string): Promise<void> {
    const h = await open(path, 'wx');
    try {
      await h.writeFile(data, 'utf8');
      await h.sync();
    } finally {
      await h.close();
    }
  },
  rename,
};

const RENAME_RETRY_CODES = new Set(['EPERM', 'EEXIST', 'EACCES', 'EBUSY']);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * rename(tmp, dest) replacing `dest`. POSIX does it atomically. On Windows an overwriting rename can fail with
 * EPERM/EEXIST/EBUSY when the target is briefly open (antivirus, the registry reading it): retry a few times with a
 * short pause; if it still fails, remove `dest` and rename once more. That last fallback has a small window with no
 * file at all, but never a half-written one (the tmp file is complete before any rename).
 */
export async function renameOverwrite(tmp: string, dest: string): Promise<void> {
  const retryable = (e: unknown) => RENAME_RETRY_CODES.has((e as NodeJS.ErrnoException).code ?? '');
  for (let attempt = 1; ; attempt++) {
    try {
      return await skillFs.rename(tmp, dest);
    } catch (e) {
      if (!retryable(e)) throw e;
      if (attempt >= 4) break;
      await sleep(20 * attempt);
    }
  }
  await rm(dest, { force: true });
  await skillFs.rename(tmp, dest);
}

const locks = new Map<string, Promise<unknown>>();
/** One write at a time per skill name (POST/PUT/DELETE of the same name queue up). */
function withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(name) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(name, tail);
  void tail.then(() => {
    if (locks.get(name) === tail) locks.delete(name);
  });
  return run;
}

const isFile = (p: string) => stat(p).then((s) => s.isFile(), () => false);

/** Write `<dir>/<name>/skill.yaml` atomically (tmp file in the same directory, then rename). On failure nothing is left behind. */
export async function writeSkillYaml(dir: string, name: string, yaml: string, mode: 'create' | 'replace'): Promise<void> {
  const skillDir = join(dir, name);
  let created = false;
  if (mode === 'create') {
    await mkdir(dir, { recursive: true });
    try {
      await mkdir(skillDir); // not recursive: EEXIST = the name is taken
      created = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new HttpError(409, `skill already exists: ${name}`);
      throw e;
    }
  }
  const tmp = join(skillDir, `.skill.yaml.${randomUUID()}.tmp`);
  try {
    await skillFs.writeTemp(tmp, yaml);
    await renameOverwrite(tmp, join(skillDir, 'skill.yaml'));
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    if (created) await rm(skillDir, { recursive: true, force: true }).catch(() => undefined);
    throw e;
  }
}

const invalid = (issues: SkillIssue[], emptyField = 'body') =>
  new HttpError(400, 'invalid skill', { issues: issues.map((i) => ({ field: i.path || emptyField, message: i.message })) });

/** Full skill as the API returns it. */
function skillView(s: Skill) {
  return {
    name: s.name,
    source: s.source,
    kind: s.kind,
    description: s.description,
    ...(s.whenToUse !== undefined ? { whenToUse: s.whenToUse } : {}),
    implementPrompt: s.implementPrompt,
    reviewCriteria: s.reviewCriteria,
    ...(s.outputFormat !== undefined ? { outputFormat: s.outputFormat } : {}),
    extraGates: s.extraGates,
    ...(s.maxIterations !== undefined ? { maxIterations: s.maxIterations } : {}),
    ...(s.approvals ? { approvals: s.approvals } : {}),
    ...(s.agents ? { agents: s.agents } : {}),
    ...(s.tools ? { tools: s.tools } : {}),
  };
}

/** List entry: the summary the Skills screen and the New session picker need. */
function skillSummary(s: Skill) {
  return {
    name: s.name,
    source: s.source,
    kind: s.kind,
    description: s.description,
    extraGates: s.extraGates.map((g) => g.name),
    ...(s.whenToUse ? { whenToUse: s.whenToUse } : {}),
    ...(s.agents ? { agents: s.agents } : {}),
    ...(s.maxIterations !== undefined ? { maxIterations: s.maxIterations } : {}),
    ...(s.approvals ? { approvals: s.approvals } : {}),
    ...(s.tools ? { tools: s.tools } : {}),
  };
}

/**
 * Body of POST/PUT: either the skill as JSON (the fields of `skill.yaml`; `name`, `source`, `kind` are accepted and
 * ignored so a GET result can be sent back as is, except `kind: 'draft'` which means `draft: true` when `draft` is absent)
 * or `{yaml: string}` (+ `name` for POST) with the text of skill.yaml. Mixing both is a 400.
 */
function parseSkillBody(body: unknown): { name?: unknown; result: SkillValidation; yamlMode: boolean } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid([{ path: '', message: 'body must be a JSON object' }]);
  const { name, source: _source, kind, yaml, ...rest } = body as Record<string, unknown>;
  void _source;
  if (yaml !== undefined) {
    if (typeof yaml !== 'string') throw invalid([{ path: 'yaml', message: 'yaml must be a string' }]);
    const extra = Object.keys(rest);
    if (extra.length > 0) throw invalid(extra.map((k) => ({ path: k, message: 'not allowed together with yaml' })));
    return { name, result: validateSkillYaml(yaml), yamlMode: true };
  }
  if (rest.draft === undefined && kind === 'draft') rest.draft = true;
  return { name, result: validateSkillInput(rest), yamlMode: false };
}

const checkName = (name: unknown): string => {
  if (typeof name !== 'string' || !isValidSkillName(name)) {
    throw new HttpError(400, 'invalid skill name (use 1-64 characters from a-z, 0-9 and -)', { issues: [{ field: 'name', message: 'must match ^[a-z0-9-]{1,64}$' }] });
  }
  return name;
};

export function registerSkillRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { skills, projects } = ctx;
  const globalDir = skills.dir;

  const projectOf = (projectId: string | undefined): Project | undefined => {
    if (!projectId) return undefined;
    const p = projects.get(projectId);
    if (!p) throw new HttpError(404, 'project not found');
    return p;
  };

  const detail = async (name: string, projectPath?: string) => {
    const { skills: list, warnings } = await skills.listWithWarnings(projectPath);
    const skill = list.find((s) => s.name === name);
    return skill ? { skill, warnings: warnings.filter((w: SkillWarning) => w.name === name) } : undefined;
  };

  /** The skill.yaml text of `skill` as it is on disk, or its serialization when the file cannot be read. */
  const yamlOf = async (skill: Skill, projectPath?: string): Promise<string> => {
    const dir = skill.source === 'project' && projectPath ? projectSkillsDir(projectPath) : globalDir;
    try {
      return await readFile(join(dir, skill.name, 'skill.yaml'), 'utf8');
    } catch {
      return serializeSkill(skill);
    }
  };

  /** PUT/DELETE target: must be a global skill. Project-only → 409 (Q9b), unknown → 404. */
  const requireGlobal = async (name: string, projectId: string | undefined) => {
    if (await isFile(join(globalDir, name, 'skill.yaml'))) return;
    const project = projectOf(projectId);
    if (project && (await isFile(join(projectSkillsDir(project.path), name, 'skill.yaml')))) {
      throw new HttpError(409, `skill "${name}" only exists in the project (${project.path}/.aidev/skills); project skills are read-only here, edit the file in the repository`);
    }
    throw new HttpError(404, 'skill not found');
  };

  app.get<{ Querystring: { projectId?: string } }>('/api/skills', async (req) => {
    const project = projectOf(req.query.projectId || undefined);
    const { skills: list, warnings } = await skills.listWithWarnings(project?.path);
    return { skills: list.map((s) => skillSummary(s)), warnings };
  });

  app.get<{ Params: { name: string }; Querystring: { projectId?: string } }>('/api/skills/:name', async (req) => {
    const name = checkName(req.params.name);
    const project = projectOf(req.query.projectId || undefined);
    const found = await detail(name, project?.path);
    if (!found) throw new HttpError(404, 'skill not found');
    return { skill: skillView(found.skill), yaml: await yamlOf(found.skill, project?.path), warnings: found.warnings };
  });

  app.post('/api/skills', async (req, reply) => {
    const { name: rawName, result, yamlMode } = parseSkillBody(req.body);
    const name = checkName(rawName);
    if (!result.ok) throw invalid(result.issues, yamlMode ? 'yaml' : 'body');
    await withLock(name, () => writeSkillYaml(globalDir, name, serializeSkill(result.skill), 'create'));
    const found = (await detail(name))!;
    return reply.code(201).send({ skill: skillView(found.skill), yaml: await yamlOf(found.skill), warnings: found.warnings });
  });

  app.put<{ Params: { name: string }; Querystring: { projectId?: string } }>('/api/skills/:name', async (req) => {
    const name = checkName(req.params.name);
    const { name: bodyName, result, yamlMode } = parseSkillBody(req.body);
    if (bodyName !== undefined && bodyName !== name) {
      throw new HttpError(400, 'name in body does not match the URL (rename is not supported)', { issues: [{ field: 'name', message: 'must equal the name in the URL' }] });
    }
    if (!result.ok) throw invalid(result.issues, yamlMode ? 'yaml' : 'body');
    await withLock(name, async () => {
      await requireGlobal(name, req.query.projectId || undefined);
      await writeSkillYaml(globalDir, name, serializeSkill(result.skill), 'replace');
    });
    const found = (await detail(name))!;
    return { skill: skillView(found.skill), yaml: await yamlOf(found.skill), warnings: found.warnings };
  });

  // D-34 / Q9a: a built-in is deleted like any other skill; `.seeded.json` keeps its name so it is not seeded again.
  app.delete<{ Params: { name: string }; Querystring: { projectId?: string } }>('/api/skills/:name', async (req, reply) => {
    const name = checkName(req.params.name);
    await withLock(name, async () => {
      await requireGlobal(name, req.query.projectId || undefined);
      await rm(join(globalDir, name), { recursive: true, force: true });
    });
    return reply.code(204).send();
  });
}
