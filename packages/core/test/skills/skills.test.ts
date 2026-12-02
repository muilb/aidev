import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileSkillRegistry, isValidSkillName, loadSkills, seedBuiltinSkills, serializeSkill, skillsDir, validateSkillInput, validateSkillYaml } from '../../src/skills/index.js';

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

describe('two sources, source and kind (B-032)', () => {
  const yaml = (d: string, extra = '') => `description: ${d}\nimplementPrompt: i\nreviewCriteria: r\n${extra}`;
  const put = async (dir: string, name: string, text: string) => {
    await mkdir(join(dir, name), { recursive: true });
    await writeFile(join(dir, name, 'skill.yaml'), text);
  };

  it('project skills are merged over global ones by name; source says where each came from', async () => {
    const dir = skillsDir({ AIDEV_HOME: home });
    const repo = join(home, 'repo');
    await put(dir, 'a', yaml('global a'));
    await put(dir, 'b', yaml('global b'));
    await put(join(repo, '.aidev', 'skills'), 'b', yaml('project b'));
    await put(join(repo, '.aidev', 'skills'), 'c', yaml('project c'));
    const reg = new FileSkillRegistry(dir);
    expect((await reg.list()).map((s) => [s.name, s.source])).toEqual([['a', 'global'], ['b', 'global']]);
    expect((await reg.list(repo)).map((s) => [s.name, s.source, s.description])).toEqual([
      ['a', 'global', 'global a'],
      ['b', 'project', 'project b'],
      ['c', 'project', 'project c'],
    ]);
    expect(await reg.get('b', repo)).toMatchObject({ source: 'project', description: 'project b' });
    expect(await reg.get('b')).toMatchObject({ source: 'global', description: 'global b' });
    expect(await reg.get('c')).toBeUndefined();
    // a repo without .aidev/skills is just the global list
    expect((await reg.list(join(home, 'none'))).map((s) => s.name)).toEqual(['a', 'b']);
  });

  it('kind: built-in only while seeded and untouched; edited -> custom; draft flag -> draft', async () => {
    const dir = skillsDir({ AIDEV_HOME: home });
    await seedBuiltinSkills(dir);
    const reg = new FileSkillRegistry(dir);
    expect((await reg.list()).map((s) => [s.name, s.kind])).toEqual([['fix-bug', 'built-in'], ['implement-feature', 'built-in']]);
    const file = join(dir, 'fix-bug', 'skill.yaml');
    await writeFile(file, (await readFile(file, 'utf8')) + '# tweaked\n');
    expect((await reg.get('fix-bug'))!.kind).toBe('custom');
    // a skill with a built-in's name that was never seeded is custom; a project skill is never built-in
    await rm(join(dir, '.seeded.json'));
    expect((await reg.get('implement-feature'))!.kind).toBe('custom');
    await put(dir, 'wip', yaml('w', 'draft: true\n'));
    expect(await reg.get('wip')).toMatchObject({ kind: 'draft', source: 'global' });
    expect(await reg.get('wip')).not.toHaveProperty('draft');
  });

  it('a project copy of a built-in is custom, and warnings say which directory is broken', async () => {
    const dir = skillsDir({ AIDEV_HOME: home });
    await seedBuiltinSkills(dir);
    const repo = join(home, 'repo');
    const builtin = await readFile(join(dir, 'fix-bug', 'skill.yaml'), 'utf8');
    await put(join(repo, '.aidev', 'skills'), 'fix-bug', builtin);
    await put(join(repo, '.aidev', 'skills'), 'broken', 'description: only\n');
    const reg = new FileSkillRegistry(dir);
    expect(await reg.get('fix-bug', repo)).toMatchObject({ source: 'project', kind: 'custom' });
    expect(reg.lastWarnings).toMatchObject([{ name: 'broken', source: 'project' }]);
  });

  it('does not cache: a hand edit shows in the next list', async () => {
    const dir = skillsDir({ AIDEV_HOME: home });
    const repo = join(home, 'repo');
    await put(dir, 'a', yaml('one'));
    const reg = new FileSkillRegistry(dir);
    expect((await reg.get('a', repo))!.description).toBe('one');
    await put(dir, 'a', yaml('two'));
    await put(join(repo, '.aidev', 'skills'), 'a', yaml('three'));
    expect((await reg.get('a', repo))!.description).toBe('three');
    await rm(join(repo, '.aidev'), { recursive: true });
    expect((await reg.get('a', repo))!.description).toBe('two');
  });

  it('B-033: serializeSkill round-trips through the loader (draft, agents, gates, multi-line text)', async () => {
    const input = {
      description: 'd',
      whenToUse: 'when x',
      draft: true,
      implementPrompt: 'line1\nline2: with colon\n  indented',
      reviewCriteria: 'r',
      outputFormat: 'o',
      extraGates: [{ name: 'lint', run: 'npm run lint', timeout: 30 }],
      maxIterations: 3,
      approvals: { plan: true },
      agents: { reviewer: { provider: 'codex', model: 'm1', effort: 'high' }, implementer: { model: 'opus' } },
      tools: { bash: false, writeAllow: ['docs/**'] },
    };
    const v = validateSkillInput(input);
    if (!v.ok) throw new Error(JSON.stringify(v.issues));
    expect(v.skill.kind).toBe('draft');
    const text = serializeSkill(v.skill);
    expect(text).toContain('draft: true');
    const again = validateSkillYaml(text);
    expect(again).toEqual(v);
    // and what the loader reads from disk is the same definition, with the draft flag as kind
    const dir = join(home, 'skills');
    await mkdir(join(dir, 'rt'), { recursive: true });
    await writeFile(join(dir, 'rt', 'skill.yaml'), text);
    const { skills, warnings } = await loadSkills(dir);
    expect(warnings).toEqual([]);
    expect(skills[0]).toEqual({ name: 'rt', source: 'global', ...v.skill });
    // a non-draft skill does not write `draft`
    const plain = validateSkillInput({ description: 'd', implementPrompt: 'i', reviewCriteria: 'r' });
    if (!plain.ok) throw new Error('plain');
    expect(serializeSkill(plain.skill)).not.toContain('draft');
  });

  it('B-033: validateSkillInput reports dotted paths, unknown keys and YAML syntax errors', () => {
    const bad = validateSkillInput({ description: 'd', implementPrompt: 'i', reviewCriteria: 'r', agents: { reviewer: { effort: 'nope' } }, extra: 1 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.issues.map((i) => i.path).sort()).toEqual(['agents.reviewer.effort', 'extra']);
    }
    const missing = validateSkillInput({ description: 'd' });
    expect(!missing.ok && missing.issues.map((i) => i.path).sort()).toEqual(['implementPrompt', 'reviewCriteria']);
    const syntax = validateSkillYaml('description: [unclosed\n');
    expect(!syntax.ok && syntax.issues[0]!.path).toBe('');
    expect(validateSkillInput(null).ok).toBe(false);
  });

  it('B-033: skill names are [a-z0-9-]{1,64}', () => {
    for (const ok of ['a', 'fix-bug', 'x9', '-']) expect(isValidSkillName(ok)).toBe(true);
    for (const bad of ['', '../x', 'a/b', 'A', 'a.b', 'a b', 'x'.repeat(65), '..']) expect(isValidSkillName(bad)).toBe(false);
  });

  it('B-033: listWithWarnings returns the warnings with the call', async () => {
    const dir = join(home, 'skills');
    await mkdir(join(dir, 'bad'), { recursive: true });
    await writeFile(join(dir, 'bad', 'skill.yaml'), 'description: only\n');
    const reg = new FileSkillRegistry(dir);
    const r = await reg.listWithWarnings();
    expect(r.skills).toEqual([]);
    expect(r.warnings.map((w) => w.name)).toEqual(['bad']);
  });
});
