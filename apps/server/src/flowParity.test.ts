/**
 * B-056: the web editor validates with its own copy of the D-123 rules (apps/web/src/lib/flow.ts). This test feeds the same flows to
 * both it and core's `parseFlow` and requires the same issue paths (wording may differ).
 */
import { loadFlow, parseFlow } from '@aidev/core';
import { describe, expect, it } from 'vitest';
import { addStep, changeKind, moveStep, patchStep, removeStep, validateDraft, withoutReview, type FlowDraft } from '../../web/src/lib/flow';

const std = (await loadFlow('standard')) as unknown as FlowDraft & { source?: string; file?: string };
const STANDARD: FlowDraft = JSON.parse(JSON.stringify({ ...std, source: undefined, file: undefined }));

const clientPaths = (f: FlowDraft, allow: boolean) => validateDraft(f, { allowFlowsWithoutReview: allow }).map((i) => i.path).sort();
const serverPaths = (f: FlowDraft, allow: boolean) => parseFlow(f, 'flow', { allowFlowsWithoutReview: allow }).issues.map((i) => i.path).sort();

const draftOf = async (name: string): Promise<FlowDraft> => JSON.parse(JSON.stringify({ ...(await loadFlow(name)), source: undefined, file: undefined }));
const QUICK = await draftOf('quick');
const DOCS = await draftOf('docs');
const BUGFIX = await draftOf('bugfix'); // B-053: repro and fix steps

const CASES: [string, FlowDraft][] = [
  ['standard', STANDARD],
  ['quick', QUICK],
  ['docs', DOCS],
  ['bugfix', BUGFIX],
  ['bugfix without repro (must-fail loops to nothing)', removeStep(BUGFIX, 0)],
  ['bugfix without fix', removeStep(BUGFIX, 2)],
  ['bugfix with repro as a gate (no write step before must-fail)', changeKind(BUGFIX, 0, 'gate')],
  ['bugfix repro as implement', changeKind(BUGFIX, 0, 'implement')],
  ['bugfix fix first', moveStep(moveStep(moveStep(BUGFIX, 2, -1), 1, -1), 0, 1)],
  ['bugfix repro bad allow_write', patchStep(BUGFIX, 0, { allow_write: [] })],
  ['bugfix fix bad allow_write', patchStep(BUGFIX, 2, { allow_write: [''] })],
  ['bugfix on_fail from checks to must-fail', patchStep(BUGFIX, 3, { on_fail: 'must-fail' })],
  ['bugfix plan after repro', addStep(BUGFIX, 'plan', 1)],
  ['bugfix agent not a slug (B-066)', patchStep(BUGFIX, 0, { agent: 'Tester One' })],
  ['bugfix agents renamed (existence is not the validator\'s job)', patchStep(patchStep(BUGFIX, 0, { agent: 'qa' }), 2, { agent: 'dev-2' })],
  ['standard review agent not a slug', patchStep(STANDARD, 6, { agent: '@reviewer' })],
  ['standard plan and implement agents', patchStep(patchStep(STANDARD, 0, { agent: 'architect' }), 3, { agent: 'implementer' })],
  ['standard review with agents (B-067)', patchStep(STANDARD, 6, { agents: ['a', 'b'] })],
  ['standard review with agents and merge', patchStep(STANDARD, 6, { agents: ['a', 'b', 'c'], merge: 'majority' })],
  ['review with agent and agents', patchStep(STANDARD, 6, { agent: 'a', agents: ['b', 'c'] })],
  ['review agents duplicated', patchStep(STANDARD, 6, { agents: ['a', 'b', 'a'] })],
  ['review agents empty', patchStep(STANDARD, 6, { agents: [] })],
  ['review agents not a slug', patchStep(STANDARD, 6, { agents: ['ok', 'Not Slug'] })],
  ['review merge without agents', patchStep(STANDARD, 6, { merge: 'all-pass' })],
  ['review merge unknown', patchStep(STANDARD, 6, { agents: ['a', 'b'], merge: 'unanimous' as never })],
  ['agents on an implement step', patchStep(STANDARD, 3, { agents: ['a'] })],
  ['merge on a gate step', patchStep(STANDARD, 4, { merge: 'majority' })],
  ['review without verdict', removeStep(STANDARD, 7)],
  ['review without verdict, quick', patchStep(QUICK, QUICK.steps.findIndex((s) => s.kind === 'gate' && s.gates?.includes('verdict')), { gates: ['diff-size'] })],
  ['verdict only after the next implement step', addStep(removeStep(STANDARD, 7), 'implement', 8)],
  ['pr without approval', removeStep(STANDARD, 9)],
  ['pr after a gate instead of the approval', moveStep(STANDARD, 9, -1)],
  ['approval plan right before pr', patchStep(STANDARD, 9, { point: 'plan' })],
  ['docs without approval', removeStep(DOCS, DOCS.steps.findIndex((s) => s.kind === 'approval'))],
  ['bad name and description', { ...STANDARD, name: 'Bad Name', description: '' }],
  ['bad max_iterations', { ...STANDARD, max_iterations: 0 }],
  ['no steps', { ...STANDARD, steps: [] }],
  ['duplicate id', patchStep(STANDARD, 5, { id: 'g1' })],
  ['empty gates', patchStep(STANDARD, 4, { gates: [] })],
  ['bad stage', patchStep(STANDARD, 4, { stage: 'g3' as never })],
  ['bad point', patchStep(STANDARD, 2, { point: 'x' as never })],
  ['bad allow_write', patchStep(STANDARD, 3, { allow_write: [''] })],
  ['on_fail unknown', patchStep(STANDARD, 4, { on_fail: 'nope' })],
  ['on_fail forward', patchStep(STANDARD, 4, { on_fail: 'review' })],
  ['on_fail self', patchStep(STANDARD, 4, { on_fail: 'g1' })],
  ['on_fail without implement in the loop', patchStep(STANDARD, 4, { on_fail: 'plan' })],
  ['plan gate loops', patchStep(STANDARD, 1, { on_fail: 'plan' })],
  ['second plan', addStep(STANDARD, 'plan', 5)],
  ['plan gate removed', removeStep(STANDARD, 1)],
  ['implement before plan', moveStep(moveStep(moveStep(STANDARD, 3, -1), 2, -1), 1, -1)],
  ['internal gate with another', patchStep(STANDARD, 7, { gates: ['verdict', 'full'] })],
  ['internal gate with stage', patchStep(STANDARD, 7, { stage: 'g1' })],
  ['verdict without review', removeStep(STANDARD, 6)],
  ['approval point twice', patchStep(STANDARD, 9, { point: 'plan' })],
  ['approval pr misplaced', moveStep(STANDARD, 9, -1)],
  ['approval plan misplaced', moveStep(STANDARD, 2, 1)],
  ['no pr', removeStep(STANDARD, 10)],
  ['second pr', addStep(STANDARD, 'pr', 4)],
  ['pr not last', moveStep(STANDARD, 10, -1)],
  ['no review before pr', removeStep(removeStep(STANDARD, 7), 6)],
  ['review none with a review step', { ...STANDARD, review: 'none' }],
  ['review none, review and verdict removed', withoutReview(STANDARD)],
  ['kind changed', changeKind(STANDARD, 6, 'gate')],
  ['no implement', { ...STANDARD, steps: STANDARD.steps.filter((s) => s.kind !== 'implement') }],
];

describe('web flow validation matches core parseFlow (D-123)', () => {
  for (const allow of [false, true]) {
    for (const [name, flow] of CASES) {
      it(`${name} (allowFlowsWithoutReview=${allow})`, () => {
        expect(clientPaths(flow, allow)).toEqual(serverPaths(flow, allow));
      });
    }
  }
});
