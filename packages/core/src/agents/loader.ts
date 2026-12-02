import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { aidevHome } from '../paths.js';
import { AGENT_EFFORTS, AGENT_PROVIDER_IDS, READ_ONLY_AGENT_PROVIDERS, type AgentConfig, type AgentProviderName, type AgentsIssue, type ResolvedAgent } from './types.js';

export class AgentsConfigError extends Error {
  constructor(readonly issues: AgentsIssue[]) {
    super(`invalid agents.yaml: ${issues.map((i) => `${i.file}: ${i.path || '(root)'}: ${i.message}`).join('; ')}`);
    this.name = 'AgentsConfigError';
  }
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const nullToUndef = (v: unknown) => (v === null ? undefined : v);

const AgentSchema = z
  .object({
    provider: z.string({ message: 'provider is required' }),
    model: z.preprocess(nullToUndef, z.string().trim().min(1).max(200).optional()),
    effort: z.preprocess(nullToUndef, z.string().min(1).optional()),
    access: z.enum(['read', 'write'], { message: 'access must be "read" or "write"' }),
    allow_write: z.preprocess(nullToUndef, z.array(z.string().min(1)).optional()),
    prompt: z.preprocess(nullToUndef, z.string().optional()),
  })
  .strict()
  .superRefine((a, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', message, path: [path] });
    const known = (AGENT_PROVIDER_IDS as readonly string[]).includes(a.provider);
    if (!known) issue('provider', `unknown provider "${a.provider}": must be one of ${AGENT_PROVIDER_IDS.join(', ')}`);
    if (known && a.effort !== undefined && !AGENT_EFFORTS[a.provider as AgentProviderName].includes(a.effort)) {
      issue('effort', `effort "${a.effort}" is not valid for ${a.provider}: must be one of ${AGENT_EFFORTS[a.provider as AgentProviderName].join(', ')}`);
    }
    // Q15: codex runs in a read-only sandbox and copilot is read-only (B-069), so only Claude may write.
    if (a.access === 'write' && (READ_ONLY_AGENT_PROVIDERS as readonly string[]).includes(a.provider)) {
      issue('access', a.provider === 'codex' ? 'codex cannot have access "write" (read-only sandbox; only claude can write)' : `${a.provider} cannot have access "write" (read-only provider; only claude can write)`);
    }
    if (a.allow_write !== undefined && a.access !== 'write') issue('allow_write', 'allow_write is only valid with access "write"');
  });

const FileSchema = z.object({ agents: z.preprocess(nullToUndef, z.record(z.string(), z.unknown()).optional()) }).passthrough();

/** Parse one agents.yaml text. Returns the valid agents and every field-level issue. */
export function parseAgentsYaml(text: string, file: string): { agents: Record<string, AgentConfig>; issues: AgentsIssue[] } {
  const issues: AgentsIssue[] = [];
  const agents: Record<string, AgentConfig> = {};
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    return { agents, issues: [{ file, path: '', message: `YAML syntax error: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}` }] };
  }
  if (raw === null || raw === undefined) return { agents, issues };
  const top = FileSchema.safeParse(raw);
  if (!top.success) {
    return { agents, issues: [{ file, path: '', message: 'file must be a mapping with an "agents" key' }] };
  }
  for (const [name, value] of Object.entries(top.data.agents ?? {})) {
    if (!NAME_RE.test(name)) {
      issues.push({ file, path: `agents.${name}`, message: 'agent name must be a slug: lowercase letters, digits, "-" or "_", starting with a letter or digit' });
      continue;
    }
    const r = AgentSchema.safeParse(value);
    if (!r.success) {
      for (const i of r.error.issues) {
        if (i.code === 'unrecognized_keys') for (const k of i.keys) issues.push({ file, path: `agents.${name}.${k}`, message: 'unknown field' });
        else issues.push({ file, path: ['agents', name, ...i.path.map(String)].join('.'), message: i.message });
      }
      continue;
    }
    const d = r.data;
    const cfg: AgentConfig = { provider: d.provider as AgentProviderName, access: d.access };
    if (d.model !== undefined) cfg.model = d.model;
    if (d.effort !== undefined) cfg.effort = d.effort;
    if (d.allow_write !== undefined) cfg.allow_write = d.allow_write;
    if (d.prompt !== undefined) cfg.prompt = d.prompt;
    agents[name] = cfg;
  }
  return { agents, issues };
}

/** `<aidev home>/agents.yaml`. */
export function globalAgentsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(aidevHome(env), 'agents.yaml');
}

/** `<repo>/.aidev/agents.yaml`. */
export function projectAgentsPath(repoPath: string): string {
  return join(repoPath, '.aidev', 'agents.yaml');
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw e;
  }
}

export interface LoadAgentsOptions {
  env?: NodeJS.ProcessEnv;
  /** Repo whose `.aidev/agents.yaml` is read (working directory, D-102). Omit for global only. */
  repoPath?: string;
  /** Built-in roster (from settings); files override by name. */
  defaults?: Record<string, AgentConfig>;
}

/**
 * Roster = defaults ∪ global file ∪ project file (later wins by name). Missing files are fine;
 * invalid ones throw AgentsConfigError listing every field-level issue from both files.
 */
export async function loadAgents(opts: LoadAgentsOptions = {}): Promise<ResolvedAgent[]> {
  const roster = new Map<string, ResolvedAgent>();
  for (const [name, cfg] of Object.entries(opts.defaults ?? {})) roster.set(name, { name, ...cfg, source: 'default' });
  const sources: { file: string; source: 'global' | 'project' }[] = [{ file: globalAgentsPath(opts.env), source: 'global' }];
  if (opts.repoPath) sources.push({ file: projectAgentsPath(opts.repoPath), source: 'project' });
  const issues: AgentsIssue[] = [];
  for (const { file, source } of sources) {
    const text = await readOptional(file);
    if (text === undefined) continue;
    const r = parseAgentsYaml(text, file);
    issues.push(...r.issues);
    for (const [name, cfg] of Object.entries(r.agents)) roster.set(name, { name, ...cfg, source });
  }
  if (issues.length > 0) throw new AgentsConfigError(issues);
  return [...roster.values()];
}
