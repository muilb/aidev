import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileSkillRegistry, loadSkills, seedBuiltinSkills, skillsDir } from '../../src/skills/index.js';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aidev-skills-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('skills', () => {
  it('skillsDir honours AIDEV_HOME', () => {
    expect(skillsDir({ AIDEV_HOME: home })).toBe(join(home, 'skills'));
  });

  it('seeds built-ins and loads them', async () => {
    const dir = skillsDir({ AIDEV_HOME: home });
    expect((await seedBuiltinSkills(dir)).sort()).toEqual(['fix-bug', 'implement-feature']);
    const reg = new FileSkillRegistry(dir);
    const all = await reg.list();
    expect(all.map((s) => s.name)).toEqual(['fix-bug', 'implement-feature']);
    const fix = await reg.get('fix-bug');
    expect(fix?.implementPrompt).toBeTruthy();
    expect(fix?.extraGates).toEqual([]);
    expect(await reg.get('nope')).toBeUndefined();
  });

  it('never overwrites user files', async () => {
    const dir = skillsDir({ AIDEV_HOME: home });
    await mkdir(join(dir, 'fix-bug'), { recursive: true });
    await writeFile(join(dir, 'fix-bug', 'skill.yaml'), 'custom: true\n');
    expect(await seedBuiltinSkills(dir)).toEqual(['implement-feature']);
    expect(await readFile(join(dir, 'fix-bug', 'skill.yaml'), 'utf8')).toBe('custom: true\n');
    expect(await seedBuiltinSkills(dir)).toEqual([]);
  });

  it('parses extraGates and skips invalid skills with warnings', async () => {
    const dir = join(home, 'skills');
    await mkdir(join(dir, 'good'), { recursive: true });
    await writeFile(
      join(dir, 'good', 'skill.yaml'),
      'description: d\nimplementPrompt: i\nreviewCriteria: r\nextraGates:\n  - name: lint\n    run: npm run lint\n    timeout: 30\noutputFormat: o\n',
    );
    await mkdir(join(dir, 'badyaml'));
    await writeFile(join(dir, 'badyaml', 'skill.yaml'), 'description: [unclosed\n');
    await mkdir(join(dir, 'missing'));
    await writeFile(join(dir, 'missing', 'skill.yaml'), 'description: only\n');
    await mkdir(join(dir, 'nofile'));
    const { skills, warnings } = await loadSkills(dir);
    expect(skills).toHaveLength(1);
    expect(skills[0]).toMatchObject({ name: 'good', outputFormat: 'o', extraGates: [{ name: 'lint', run: 'npm run lint', timeout: 30 }] });
    expect(warnings.map((w) => w.name).sort()).toEqual(['badyaml', 'missing', 'nofile']);
  });

  it('does not re-seed a built-in the user deleted', async () => {
    const dir = skillsDir({ AIDEV_HOME: home });
    await seedBuiltinSkills(dir);
    await rm(join(dir, 'fix-bug'), { recursive: true });
    expect(await seedBuiltinSkills(dir)).toEqual([]);
    expect((await loadSkills(dir)).skills.map((s) => s.name)).toEqual(['implement-feature']);
  });

  it('missing source dir -> []', async () => {
    expect(await seedBuiltinSkills(join(home, 'skills'), join(home, 'nosource'))).toEqual([]);
  });

  it('unknown keys warn but load; null extraGates/outputFormat use defaults', async () => {
    const dir = join(home, 'skills');
    await mkdir(join(dir, 'a'), { recursive: true });
    await writeFile(join(dir, 'a', 'skill.yaml'), 'description: d\nimplementPrompt: i\nreviewCriteria: r\nextra_gates: []\nextraGates:\noutputFormat:\n');
    const { skills, warnings } = await loadSkills(dir);
    expect(skills).toHaveLength(1);
    expect(skills[0]!.extraGates).toEqual([]);
    expect(skills[0]!.outputFormat).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain('extra_gates');
  });

  it('follows symlinked skill dirs and sorts by code unit', async () => {
    const dir = join(home, 'skills');
    const real = join(home, 'elsewhere');
    await mkdir(real, { recursive: true });
    await mkdir(join(dir, 'B'), { recursive: true });
    const body = 'description: d\nimplementPrompt: i\nreviewCriteria: r\n';
    await writeFile(join(real, 'skill.yaml'), body);
    await writeFile(join(dir, 'B', 'skill.yaml'), body);
    await symlink(real, join(dir, 'a'));
    expect((await loadSkills(dir)).skills.map((s) => s.name)).toEqual(['B', 'a']);
  });

  it('missing skills dir -> empty', async () => {
    expect(await loadSkills(join(home, 'absent'))).toEqual({ skills: [], warnings: [] });
  });
});

describe('skill schema (B-031)', () => {
  const head = 'description: d\nimplementPrompt: i\nreviewCriteria: r\n';
  const put = async (name: string, extra: string) => {
    const dir = join(home, 'skills');
    await mkdir(join(dir, name), { recursive: true });
    await writeFile(join(dir, name, 'skill.yaml'), head + extra);
    return dir;
  };

  it('parses agents, maxIterations, approvals, tools, whenToUse and the full gate fields', async () => {
    const dir = await put(
      'full',
      [
        'whenToUse: docs-only changes',
        'maxIterations: 4',
        'approvals: { plan: true, pr: false }',
        'tools: { bash: false, writeAllow: ["docs/**"] }',
        'agents:',
        '  implementer: { model: m-impl, effort: high }',
        '  reviewer: { provider: codex, model: m-rev, effort: ultra }',
        'extraGates:',
        '  - { name: g, run: "node x.js", runtime: node, args: [a], lock: db, parallel: true, cache_inputs: ["src/**"] }',
        '',
      ].join('\n'),
    );
    const { skills, warnings } = await loadSkills(dir);
    expect(warnings).toEqual([]);
    expect(skills[0]).toMatchObject({
      whenToUse: 'docs-only changes',
      maxIterations: 4,
      approvals: { plan: true, pr: false },
      tools: { bash: false, writeAllow: ['docs/**'] },
      agents: { implementer: { model: 'm-impl', effort: 'high' }, reviewer: { provider: 'codex', model: 'm-rev', effort: 'ultra' } },
      extraGates: [{ name: 'g', runtime: 'node', args: ['a'], lock: 'db', parallel: true, cache_inputs: ['src/**'] }],
    });
  });

  it('an old YAML without the new fields loads with no warning and no new keys', async () => {
    const dir = await put('old', 'extraGates: []\n');
    const { skills, warnings } = await loadSkills(dir);
    expect(warnings).toEqual([]);
    for (const k of ['whenToUse', 'agents', 'maxIterations', 'approvals', 'tools']) expect(skills[0]).not.toHaveProperty(k);
  });

  it.each([
    ['agents:\n  implementer: { provider: codex }\n', 'agents.implementer.provider'],
    ['agents:\n  reviewer: { provider: codex, effort: nope }\n', 'agents.reviewer.effort'],
    ['agents:\n  reviewer: { model: "a b" }\n', 'agents.reviewer.model'],
    ['agents:\n  reviewer: { provider: gpt }\n', 'agents.reviewer.provider'],
    ['maxIterations: 0\n', 'maxIterations'],
    ['approvals: { plan: yes-please }\n', 'approvals.plan'],
  ])('rejects %j with a field-level message', async (extra, field) => {
    const dir = await put('bad', extra);
    const { skills, warnings } = await loadSkills(dir);
    expect(skills).toEqual([]);
    expect(warnings[0]!.message).toContain(field);
  });
});
