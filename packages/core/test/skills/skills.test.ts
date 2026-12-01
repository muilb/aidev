import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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

  it('missing skills dir -> empty', async () => {
    expect(await loadSkills(join(home, 'absent'))).toEqual({ skills: [], warnings: [] });
  });
});
