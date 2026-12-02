import { describe, expect, it } from 'vitest';
import {
  deleteWarning,
  emptyForm,
  emptyGate,
  formDirty,
  formFromSkill,
  formToBody,
  gateHasIssue,
  issueField,
  issuesOf,
  mapIssues,
  nameError,
  readOnly,
  skillEffortChoices,
  statsText,
} from './skillForm';
import type { SkillDetail, SkillStatsWire } from './types';

const detail: SkillDetail = {
  name: 'write-docs',
  source: 'global',
  kind: 'custom',
  description: 'Docs',
  whenToUse: 'Use for docs',
  implementPrompt: 'Write docs',
  reviewCriteria: 'Check links',
  extraGates: [{ name: 'links', run: 'md-links', runtime: 'node', timeout: 30, args: ['--strict'] }],
  maxIterations: 3,
  approvals: { plan: true },
  agents: { reviewer: { provider: 'codex', model: 'gpt-5', effort: 'high' } },
  tools: { bash: false, writeAllow: ['docs/**', 'README.md'] },
};

describe('form <-> skill object', () => {
  it('round-trips a full skill through the form and back to a body', () => {
    const f = formFromSkill(detail);
    expect(f).toMatchObject({ name: 'write-docs', maxIterations: '3', approvePlan: 'true', approvePR: '', bash: 'false', writeAllow: 'docs/**\nREADME.md', draft: false });
    expect(f.agents.reviewer).toEqual({ provider: 'codex', model: 'gpt-5', effort: 'high' });
    expect(formToBody(f)).toEqual({
      description: 'Docs',
      whenToUse: 'Use for docs',
      implementPrompt: 'Write docs',
      reviewCriteria: 'Check links',
      extraGates: [{ name: 'links', run: 'md-links', runtime: 'node', timeout: 30, args: ['--strict'] }],
      maxIterations: 3,
      approvals: { plan: true },
      agents: { reviewer: { provider: 'codex', model: 'gpt-5', effort: 'high' } },
      tools: { bash: false, writeAllow: ['docs/**', 'README.md'] },
    });
  });

  it('leaves out blank optional fields but always sends the required ones', () => {
    expect(formToBody(emptyForm())).toEqual({ description: '', implementPrompt: '', reviewCriteria: '' });
  });

  it('kind draft <-> draft: true', () => {
    const f = formFromSkill({ ...detail, kind: 'draft' });
    expect(f.draft).toBe(true);
    expect(formToBody(f).draft).toBe(true);
    expect(formToBody({ ...f, draft: false }).draft).toBeUndefined();
  });

  it('keeps explicit false approvals and drops trimmed-empty agent fields', () => {
    const f = { ...emptyForm(), approvePR: 'false' as const, agents: { implementer: { provider: '', model: '  ', effort: '' }, reviewer: { provider: '', model: ' m ', effort: '' } } };
    expect(formToBody(f)).toMatchObject({ approvals: { pr: false }, agents: { reviewer: { model: 'm' } } });
    expect((formToBody(f).agents as Record<string, unknown>).implementer).toBeUndefined();
  });

  it('sends a non-numeric number as typed so the server flags that field', () => {
    expect(formToBody({ ...emptyForm(), maxIterations: 'abc' }).maxIterations).toBe('abc');
    expect(formToBody({ ...emptyForm(), extraGates: [{ ...emptyGate(), name: 'g', run: 'x', timeout: 'soon' }] }).extraGates).toEqual([{ name: 'g', run: 'x', timeout: 'soon' }]);
  });
});

describe('dirty check', () => {
  it('is clean right after loading and ignores blank vs missing', () => {
    const f = formFromSkill(detail);
    expect(formDirty(f, f)).toBe(false);
    expect(formDirty({ ...f, outputFormat: '   ' }, f)).toBe(false);
  });
  it('sees an edit, a new gate, and a name change', () => {
    const f = formFromSkill(detail);
    expect(formDirty({ ...f, description: 'x' }, f)).toBe(true);
    expect(formDirty({ ...f, extraGates: [...f.extraGates, emptyGate()] }, f)).toBe(true);
    expect(formDirty({ ...f, name: 'other' }, f)).toBe(true);
  });
});

describe('server issues -> fields', () => {
  it('maps dotted paths to the input that owns them', () => {
    expect(issueField('description')).toBe('description');
    expect(issueField('agents.reviewer.effort')).toBe('agents.reviewer.effort');
    expect(issueField('agents.implementer.provider')).toBe('agents.implementer.provider');
    expect(issueField('agents.reviewer')).toBe('agents.reviewer');
    expect(issueField('tools.writeAllow.2')).toBe('tools.writeAllow');
    expect(issueField('approvals.pr')).toBe('approvals.pr');
    expect(issueField('extraGates.1.name')).toBe('extraGates.1.name');
    expect(issueField('extraGates.1.args.0')).toBe('extraGates.1');
    expect(issueField('extraGates')).toBe('extraGates');
    expect(issueField('name')).toBe('name');
  });
  it('sends unknown keys and whole-document issues to the general list', () => {
    expect(issueField('bogus')).toBe('');
    const m = mapIssues([
      { field: 'bogus', message: 'unknown key' },
      { field: 'body', message: 'body must be a JSON object' },
      { field: 'maxIterations', message: 'too big' },
      { field: 'maxIterations', message: 'not an integer' },
    ]);
    expect(m.general).toEqual(['bogus: unknown key', 'body must be a JSON object']);
    expect(m.byField).toEqual({ maxIterations: 'too big; not an integer' });
  });
  it('reads issues from an error body', () => {
    expect(issuesOf({ error: 'invalid skill', issues: [{ field: 'description', message: 'Too small' }, 7] })).toEqual([{ field: 'description', message: 'Too small' }]);
    expect(issuesOf({ error: 'x' })).toEqual([]);
    expect(issuesOf(undefined)).toEqual([]);
  });
  it('flags a gate row with an issue on itself or a field', () => {
    expect(gateHasIssue({ 'extraGates.0.run': 'x' }, 0)).toBe(true);
    expect(gateHasIssue({ 'extraGates.1': 'x' }, 1)).toBe(true);
    expect(gateHasIssue({ 'extraGates.1.name': 'x' }, 0)).toBe(false);
    expect(gateHasIssue({ 'extraGates.10.name': 'x' }, 1)).toBe(false);
  });
});

describe('names, stats, labels', () => {
  it('checks a name like the server', () => {
    expect(nameError('')).not.toBe('');
    expect(nameError('Write_Docs')).not.toBe('');
    expect(nameError('a'.repeat(65))).not.toBe('');
    expect(nameError('write-docs')).toBe('');
  });
  it('words the stats line, with dashes for missing data', () => {
    const none: SkillStatsWire = { sessions: 0, finished: 0, prCreated: 0, prRate: null, avgIterations: null, avgTokens: null };
    expect(statsText(none)).toBe('no sessions yet');
    expect(statsText({ ...none, sessions: 1 })).toBe('1 session · PR — · rounds — · tokens —');
    expect(statsText({ sessions: 3, finished: 3, prCreated: 2, prRate: 0.67, avgIterations: 1.5, avgTokens: { input: 1, output: 1, total: 12345, tasks: 3 } })).toBe('3 sessions · PR 67% · 1.5 rounds · 12.3k tokens');
  });
  it('project skills are read-only', () => {
    expect(readOnly({ source: 'project' })).toBe(true);
    expect(readOnly({ source: 'global' })).toBe(false);
  });
  it('delete warning says a built-in is not recreated', () => {
    expect(deleteWarning({ name: 'fix-bug', kind: 'built-in' })).toMatch(/will not be recreated/);
    expect(deleteWarning({ name: 'mine', kind: 'custom' })).not.toMatch(/recreated/);
  });
  it('effort choices follow the provider; a blank reviewer allows both', () => {
    expect(skillEffortChoices('reviewer', 'codex')).toContain('minimal');
    expect(skillEffortChoices('reviewer', 'claude')).not.toContain('minimal');
    expect(skillEffortChoices('implementer', '')).not.toContain('minimal');
    expect(skillEffortChoices('reviewer', '')).toEqual(expect.arrayContaining(['minimal', 'xhigh']));
  });
});
