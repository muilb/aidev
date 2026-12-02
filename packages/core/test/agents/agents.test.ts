import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentsConfigError, globalAgentsPath, loadAgents, parseAgentsYaml, projectAgentsPath, type AgentConfig } from '../../src/agents/index.js';

const DEFAULTS: Record<string, AgentConfig> = {
  implementer: { provider: 'claude', access: 'write' },
  reviewer: { provider: 'codex', access: 'read' },
};

let home: string;
let repo: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aidev-agents-'));
  repo = join(home, 'repo');
  await mkdir(join(repo, '.aidev'), { recursive: true });
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const env = () => ({ AIDEV_HOME: join(home, 'h') });
async function writeGlobal(text: string) {
  await mkdir(join(home, 'h'), { recursive: true });
  await writeFile(globalAgentsPath(env()), text);
}
const writeProject = (text: string) => writeFile(projectAgentsPath(repo), text);
const issuesOf = (text: string) => parseAgentsYaml(text, 'f.yaml').issues;

describe('agents.yaml', () => {
  it('no files: only the defaults, source "default"', async () => {
    const roster = await loadAgents({ env: env(), repoPath: repo, defaults: DEFAULTS });
    expect(roster.map((a) => [a.name, a.source])).toEqual([['implementer', 'default'], ['reviewer', 'default']]);
  });

  it('merges defaults, global and project; project wins by name', async () => {
    await writeGlobal(`agents:
  planner: { provider: claude, model: opus, effort: high, access: read }
  reviewer: { provider: claude, access: read }
  tester: { provider: claude, access: write, allow_write: ["tests/**"] }
`);
    await writeProject(`agents:
  tester: { provider: claude, access: write, allow_write: ["spec/**"], prompt: "Only tests." }
  security: { provider: codex, access: read }
`);
    const roster = await loadAgents({ env: env(), repoPath: repo, defaults: DEFAULTS });
    const by = Object.fromEntries(roster.map((a) => [a.name, a]));
    expect(Object.keys(by).sort()).toEqual(['implementer', 'planner', 'reviewer', 'security', 'tester']);
    expect(by.implementer?.source).toBe('default');
    expect(by.reviewer).toMatchObject({ provider: 'claude', source: 'global' });
    expect(by.planner).toMatchObject({ source: 'global', model: 'opus', effort: 'high' });
    expect(by.tester).toMatchObject({ source: 'project', allow_write: ['spec/**'], prompt: 'Only tests.' });
    expect(by.security?.source).toBe('project');
  });

  it('without repoPath only the global file counts; empty file is fine', async () => {
    await writeProject('agents:\n  x: { provider: claude, access: read }\n');
    await writeGlobal('');
    expect((await loadAgents({ env: env(), defaults: DEFAULTS })).map((a) => a.name)).toEqual(['implementer', 'reviewer']);
  });

  it('unknown provider is rejected by field', () => {
    expect(issuesOf('agents:\n  a: { provider: gemini, access: read }\n')).toEqual([
      expect.objectContaining({ path: 'agents.a.provider', message: expect.stringContaining('unknown provider "gemini"') }),
    ]);
  });

  it('codex write is rejected', () => {
    expect(issuesOf('agents:\n  a: { provider: codex, access: write }\n')).toEqual([expect.objectContaining({ path: 'agents.a.access', message: expect.stringContaining('codex cannot') })]);
  });

  it('copilot: read is fine, write is rejected by field (B-069)', () => {
    expect(issuesOf('agents:\n  a: { provider: copilot, access: read, model: gpt-5.6-sol, effort: none }\n')).toEqual([]);
    expect(issuesOf('agents:\n  a: { provider: copilot, access: write }\n')).toEqual([expect.objectContaining({ path: 'agents.a.access', message: expect.stringContaining('copilot cannot have access "write"') })]);
    expect(issuesOf('agents:\n  a: { provider: copilot, access: read, effort: ultra }\n')).toEqual([expect.objectContaining({ path: 'agents.a.effort' })]);
  });

  it('effort is checked per provider', () => {
    expect(issuesOf('agents:\n  a: { provider: claude, access: read, effort: ultra }\n')).toEqual([expect.objectContaining({ path: 'agents.a.effort' })]);
    expect(issuesOf('agents:\n  a: { provider: codex, access: read, effort: ultra }\n')).toEqual([]);
  });

  it('allow_write with access read is rejected', () => {
    expect(issuesOf('agents:\n  a: { provider: claude, access: read, allow_write: ["a/**"] }\n')).toEqual([expect.objectContaining({ path: 'agents.a.allow_write' })]);
  });

  it('reports missing access, unknown fields, bad names and YAML errors', () => {
    const paths = issuesOf('agents:\n  a: { provider: claude, color: red }\n  Bad Name: { provider: claude, access: read }\n').map((i) => i.path);
    expect(paths).toEqual(expect.arrayContaining(['agents.a.access', 'agents.a.color', 'agents.Bad Name']));
    expect(issuesOf('agents: [').at(0)?.message).toContain('YAML');
  });

  it('loadAgents throws AgentsConfigError carrying issues from both files', async () => {
    await writeGlobal('agents:\n  a: { provider: gemini, access: read }\n');
    await writeProject('agents:\n  b: { provider: codex, access: write }\n');
    const err = await loadAgents({ env: env(), repoPath: repo, defaults: DEFAULTS }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentsConfigError);
    const issues = (err as AgentsConfigError).issues;
    expect(issues.map((i) => i.path).sort()).toEqual(['agents.a.provider', 'agents.b.access']);
    expect(issues.every((i) => i.file.endsWith('agents.yaml'))).toBe(true);
  });
});
