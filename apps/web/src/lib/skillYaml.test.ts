import { describe, expect, it } from 'vitest';
import { previewAgent, EMPTY_CHOICE } from './models';
import { emptyForm, formFromSkill, formToBody } from './skillForm';
import { bodyToYaml, duplicateName, skillDefaults, skillDefaultsText, yamlIssueLines } from './skillYaml';
import type { SkillDetail } from './types';

describe('bodyToYaml', () => {
  it('writes scalars, lists and nested maps in key order', () => {
    const detail: SkillDetail = {
      name: 'x',
      source: 'global',
      kind: 'draft',
      description: 'Docs: "quoted"',
      implementPrompt: 'line 1\nline 2\n',
      reviewCriteria: 'one line',
      extraGates: [{ name: 'g', run: 'true', timeout: 5, args: ['a', 'b'], with: { k: 1 } }],
      maxIterations: 3,
      approvals: { plan: true, pr: false },
      agents: { reviewer: { provider: 'codex', model: 'm' } },
      tools: { writeAllow: ['docs/**'] },
    };
    expect(bodyToYaml(formToBody(formFromSkill(detail)))).toBe(
      [
        'description: "Docs: \\"quoted\\""',
        'draft: true',
        'implementPrompt: |',
        '  line 1',
        '  line 2',
        'reviewCriteria: "one line"',
        'extraGates:',
        '  - name: "g"',
        '    run: "true"',
        '    timeout: 5',
        '    args:',
        '      - "a"',
        '      - "b"',
        '    with:',
        '      k: 1',
        'maxIterations: 3',
        'approvals:',
        '  plan: true',
        '  pr: false',
        'agents:',
        '  reviewer:',
        '    provider: "codex"',
        '    model: "m"',
        'tools:',
        '  writeAllow:',
        '    - "docs/**"',
        '',
      ].join('\n'),
    );
  });

  it('uses |- without a trailing newline and a quoted string when a block is unsafe', () => {
    const y = bodyToYaml({ a: 'x\ny', b: ' lead\nz', c: 'p\n\n', d: 'a\rb\nc', e: '', f: 'l1\n\nl3' });
    expect(y).toBe(['a: |-', '  x', '  y', 'b: " lead\\nz"', 'c: "p\\n\\n"', 'd: "a\\rb\\nc"', 'e: ""', 'f: |-', '  l1', '', '  l3', ''].join('\n'));
  });

  it('writes empty containers and quotes odd keys', () => {
    expect(bodyToYaml({ a: [], b: {}, 'x y': 1 })).toBe('a: []\nb: {}\n"x y": 1\n');
  });

  it('an empty new form still produces required keys', () => {
    expect(bodyToYaml(formToBody(emptyForm()))).toBe('description: ""\nimplementPrompt: ""\nreviewCriteria: ""\n');
  });
});

describe('yamlIssueLines', () => {
  it('shows a syntax error bare and a schema path with its field', () => {
    expect(yamlIssueLines([{ field: 'yaml', message: 'invalid YAML: bad' }, { field: 'agents.reviewer.effort', message: 'must be one of: low' }, { field: '', message: 'm' }])).toEqual([
      'invalid YAML: bad',
      'agents.reviewer.effort: must be one of: low',
      'm',
    ]);
  });
});

describe('duplicateName', () => {
  it('adds -copy, then a counter, within 64 chars', () => {
    expect(duplicateName('fix-bug', ['fix-bug'])).toBe('fix-bug-copy');
    expect(duplicateName('fix-bug', ['fix-bug', 'fix-bug-copy'])).toBe('fix-bug-copy-2');
    const long = 'a'.repeat(64);
    expect(duplicateName(long, [long])).toHaveLength(64);
    expect(duplicateName(long, [long])).toMatch(/-copy$/);
  });
});

describe('skill defaults for New session', () => {
  it('prefills approvals from the skill, else off', () => {
    expect(skillDefaults({ approvals: { plan: true }, maxIterations: 4 })).toEqual({ approvePlan: true, approvePR: false, maxIterationsHint: '4' });
    expect(skillDefaults(undefined)).toEqual({ approvePlan: false, approvePR: false, maxIterationsHint: '' });
  });
  it('words the skill defaults', () => {
    expect(skillDefaultsText({})).toBe('');
    expect(skillDefaultsText({ maxIterations: 3, approvals: { pr: true }, agents: { reviewer: { provider: 'codex', model: 'gpt-5', effort: 'high' } } })).toBe('up to 3 rounds · asks PR approval · reviewer: codex gpt-5 effort high');
  });
});

describe('previewAgent with a skill (D-128)', () => {
  const settings = {
    defaultImplementer: { provider: 'claude' as const, model: 'set-im' },
    defaultReviewer: { provider: 'codex' as const, model: 'set-rv', effort: 'low' },
    defaultImplementerSaved: true,
    defaultReviewerSaved: true,
  };
  const skillAgents = { implementer: { model: 'sk-im' }, reviewer: { model: 'sk-rv', effort: 'high' } };

  it('the skill beats Settings, the task beats the skill field by field', () => {
    const rv = previewAgent('reviewer', EMPTY_CHOICE, { settings, skillAgents });
    expect(rv.model).toEqual({ value: 'sk-rv', source: 'skill' });
    expect(rv.effort).toEqual({ value: 'high', source: 'skill' });
    const task = previewAgent('reviewer', { provider: '', model: 'task-rv', effort: '' }, { settings, skillAgents });
    expect(task.model).toEqual({ value: 'task-rv', source: 'task' });
    expect(task.effort.source).toBe('skill');
    expect(previewAgent('implementer', EMPTY_CHOICE, { settings, skillAgents }).model).toEqual({ value: 'sk-im', source: 'skill' });
  });

  it('a skill provider decides the provider; a model for another provider does not apply', () => {
    const p = previewAgent('reviewer', EMPTY_CHOICE, { settings, skillAgents: { reviewer: { provider: 'claude', model: 'sk-claude' } } });
    expect(p.provider).toEqual({ value: 'claude', source: 'skill' });
    expect(p.model).toEqual({ value: 'sk-claude', source: 'skill' });
    // The task picks codex: the skill model (no provider named) would not be passed to a provider the task chose.
    const t = previewAgent('reviewer', { provider: 'claude', model: '', effort: '' }, { settings, skillAgents: { reviewer: { provider: 'codex', model: 'sk-codex' } } });
    expect(t.model.source).not.toBe('skill');
  });

  it('without a skill nothing changes', () => {
    expect(previewAgent('reviewer', EMPTY_CHOICE, { settings }).model).toEqual({ value: 'set-rv', source: 'settings' });
  });
});
