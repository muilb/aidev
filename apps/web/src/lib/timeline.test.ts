import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseDiff } from './diff';
import { agentName, errorHint, KNOWN_REASONS, formatDuration, outcomeLabel, plural, localInputToEndIso, localInputToIso, reasonLabel, stateTone, summarizeToolInput } from './format';
import { applyEvent, applyEvents, compactItems, currentModel, emptyTimeline, gateRounds, inspectorBadges, findingSources, latestDiff, relativePath, reviewRounds, reviewTitle, summarizeTurn, tabForItem } from './timeline';
import type { WireEvent } from './types';

let n = 0;
const ev = (type: string, data: Record<string, unknown>): WireEvent => ({ id: ++n, ts: '2026-01-01T00:00:00.000Z', type, data });

describe('coordinator invalid output (B-097)', () => {
  it('marks the rejected coordinate turn and shows the event; a failed turn is shown too', () => {
    n = 0;
    const turn = (text: string) => [
      ev('agent_prompt', { role: 'implementer', providerId: 'fake', phase: 'coordinate', iteration: 0, prompt: 'p' }),
      ev('agent_event', { role: 'implementer', providerId: 'fake', phase: 'coordinate', iteration: 0, event: { type: 'done', sessionId: 's', finalText: text } }),
    ];
    const m = applyEvents(emptyTimeline, [
      ...turn('bad'),
      ev('coordinator_output_invalid', { turn: 1, attempt: 1, issues: ['proposals[0]: bad kind'] }),
      ...turn('good'),
      ev('coordinator_turn_failed', { turn: 2, reason: 'invalid_output', detail: 'x; y' }),
    ]);
    const items = m.sections.flatMap((s) => s.items);
    const agents = items.filter((i) => i.kind === 'agent');
    expect(agents).toHaveLength(2);
    expect(agents[0]).toMatchObject({ rejected: { issues: ['proposals[0]: bad kind'], attempt: 1 } });
    expect(agents[1]).not.toHaveProperty('rejected');
    const infos = items.filter((i) => i.kind === 'info') as { title: string; detail?: string }[];
    expect(infos[0]!.title).toMatch(/not valid.*turn 1, attempt 1/);
    expect(infos[1]).toMatchObject({ title: expect.stringMatching(/turn 2 failed/), detail: 'x; y' });
  });
});

describe('timeline reducer', () => {
  it('groups events by iteration and merges streaming agent output into one turn', () => {
    n = 0;
    const events = [
      ev('task_created', { description: 'x' }),
      ev('task_state', { from: 'CREATED', to: 'PLANNING', iteration: 0 }),
      ev('agent_prompt', { role: 'implementer', providerId: 'fake', phase: 'plan', iteration: 0, prompt: 'p' }),
      ev('agent_event', { role: 'implementer', providerId: 'fake', phase: 'plan', iteration: 0, event: { type: 'message', text: 'hi' } }),
      ev('agent_event', { role: 'implementer', providerId: 'fake', phase: 'plan', iteration: 0, event: { type: 'done', sessionId: 's', finalText: 'plan' } }),
      ev('task_state', { from: 'G_PLAN', to: 'IMPLEMENTING', iteration: 1 }),
      ev('agent_event', {
        role: 'implementer',
        providerId: 'claude',
        phase: 'implement',
        iteration: 1,
        event: { type: 'tool_call', name: 'Bash', input: { blocked: true, rule: 'denylist', reason: 'nope', input: { command: 'rm -rf /' } } },
      }),
    ];
    const m = applyEvents(emptyTimeline, events);
    expect(m.state).toBe('IMPLEMENTING');
    expect(m.sections.map((s) => s.iteration)).toEqual([0, 1]);
    const agent = m.sections[0]!.items.find((i) => i.kind === 'agent');
    expect(agent && agent.kind === 'agent' && agent.entries.map((e) => e.kind)).toEqual(['message', 'done']);
    expect(agent && agent.kind === 'agent' && agent.finished).toBe(true);
    const blocked = m.sections[1]!.items.find((i) => i.kind === 'agent');
    expect(blocked && blocked.kind === 'agent' && blocked.entries[0]).toMatchObject({ kind: 'tool_call', blocked: true, reason: 'nope', input: { command: 'rm -rf /' } });
  });

  it('ignores duplicate or older events (replay + live overlap)', () => {
    n = 0;
    const a = ev('task_created', { description: 'x' });
    const m1 = applyEvent(emptyTimeline, a);
    expect(applyEvent(m1, a)).toBe(m1);
    expect(m1.lastId).toBe(a.id);
  });

  it('summarises gates, reviews and diffs', () => {
    n = 0;
    const m = applyEvents(emptyTimeline, [
      ev('gate_results', { stage: 'g1', iteration: 1, attempt: 1, results: [{ gate: 'integrity', status: 'pass', summary: 'ok', findings: [] }, { gate: 'lint', status: 'fail', summary: 'bad', findings: [] }] }),
      ev('review', { iteration: 1, attempt: 1, review: { verdict: 'fail', findings: [{ file: 'a.ts', line: 1, severity: 'major', message: 'm' }] } }),
      ev('diff', { iteration: 1, diff: { patch: '+a', files: ['a'], linesChanged: 1 }, truncated: false }),
    ]);
    const items = m.sections[0]!.items;
    expect(items[0]).toMatchObject({ kind: 'gate', status: 'fail' });
    expect(items[1]).toMatchObject({ kind: 'review', verdict: 'fail' });
    expect(latestDiff(m)).toMatchObject({ patch: '+a', linesChanged: 1 });
  });

  it('several reviewers (B-067/B-068): each vote, then the merged review with the sources of each finding', () => {
    n = 0;
    const dup = { file: 'a.ts', line: 1, severity: 'critical', message: 'sql injection', source: 'codex-rev', sources: ['codex-rev', 'rev-b'] };
    const m = applyEvents(emptyTimeline, [
      ev('review', { iteration: 1, attempt: 1, providerId: 'codex', agent: 'codex-rev', vote: true, review: { verdict: 'fail', findings: [{ ...dup, sources: undefined }] } }),
      ev('review', { iteration: 1, attempt: 1, providerId: 'claude', agent: 'rev-b', vote: true, review: { verdict: 'fail', findings: [{ ...dup, source: 'rev-b', sources: undefined }] } }),
      ev('review_merged', {
        iteration: 1,
        step: 'review',
        merge: 'majority',
        verdicts: [{ agent: 'codex-rev', verdict: 'fail' }, { agent: 'rev-b', verdict: 'fail' }, { agent: 'rev-c', verdict: 'error', error: 'agent_error: quota' }],
        verdict: 'fail',
        findings: [dup],
      }),
    ]);
    const reviews = reviewRounds(m).map((r) => r.review);
    expect(reviews).toHaveLength(3);
    const merged = reviews[0]!;
    expect(merged).toMatchObject({ kind: 'review', merge: 'majority', verdict: 'fail', findings: [dup] });
    expect(reviewTitle(merged, 'Codex')).toBe('Merged review (majority): codex-rev ❌, rev-b ❌, rev-c ⚠️ error');
    expect(reviewTitle(reviews[2]!, 'Codex')).toBe('Review by codex-rev (Codex)');
    expect(reviewTitle({}, 'Codex')).toBe('Review by Codex');
    expect(findingSources(merged.findings[0]!)).toBe('from codex-rev, rev-b');
    expect(findingSources({})).toBeUndefined();
  });
});

describe('the agent of a flow step (B-108)', () => {
  it('a turn carries the roster agent its step named and the model it ran; a turn without one has no agent', () => {
    n = 0;
    const m = applyEvents(emptyTimeline, [
      ev('agent_prompt', { role: 'implementer', providerId: 'claude', agent: 'tester', model: 'claude-haiku-5-5', phase: 'implement', iteration: 1, prompt: 'p' }),
      ev('agent_prompt', { role: 'implementer', providerId: 'claude', model: 'claude-sonnet-5-5', phase: 'implement', iteration: 2, prompt: 'p' }),
      ev('agent_prompt', { role: 'reviewer', providerId: 'claude', agent: 'security', model: 'claude-opus-5-5', phase: 'review', iteration: 2, prompt: 'p' }),
    ]);
    const turns = m.sections.flatMap((s) => s.items).filter((i) => i.kind === 'agent');
    expect(turns.map((t) => (t.kind === 'agent' ? [t.agent, t.model] : []))).toEqual([
      ['tester', 'claude-haiku-5-5'],
      [undefined, 'claude-sonnet-5-5'],
      ['security', 'claude-opus-5-5'],
    ]);
  });
});

describe('reviewers that run side by side (B-108)', () => {
  it('each event goes to the turn of its own agent: no turn is left running, none is made up', () => {
    n = 0;
    const prompt = (agent: string) => ev('agent_prompt', { role: 'reviewer', providerId: 'claude', agent, model: `m-${agent}`, phase: 'review', iteration: 1, prompt: 'p' });
    const event = (agent: string, e: Record<string, unknown>) => ev('agent_event', { role: 'reviewer', providerId: 'claude', agent, phase: 'review', iteration: 1, event: e });
    const m = applyEvents(emptyTimeline, [
      prompt('reviewer'),
      prompt('security'),
      event('reviewer', { type: 'message', text: 'r1' }),
      event('security', { type: 'message', text: 's1' }),
      event('reviewer', { type: 'done', sessionId: 'a', finalText: 'r-done' }),
      ev('review_result', { iteration: 1, verdict: 'pass', findings: [], agent: 'reviewer' }),
      event('security', { type: 'message', text: 's2' }),
      event('security', { type: 'done', sessionId: 'b', finalText: 's-done' }),
    ]);
    const turns = m.sections.flatMap((s) => s.items).flatMap((i) => (i.kind === 'agent' ? [i] : []));
    expect(turns.map((t) => [t.agent, t.finished, t.entries.length])).toEqual([
      ['reviewer', true, 2],
      ['security', true, 3],
    ]);
  });
  it('events without an agent name (a step without one, or an older log) still join the last running turn', () => {
    n = 0;
    const m = applyEvents(emptyTimeline, [
      ev('agent_prompt', { role: 'reviewer', providerId: 'codex', agent: 'reviewer', phase: 'review', iteration: 1, prompt: 'p' }),
      ev('agent_event', { role: 'reviewer', providerId: 'codex', phase: 'review', iteration: 1, event: { type: 'done', sessionId: 'a', finalText: 'ok' } }),
    ]);
    const turns = m.sections.flatMap((s) => s.items).flatMap((i) => (i.kind === 'agent' ? [i] : []));
    expect(turns.map((t) => [t.agent, t.finished, t.entries.length])).toEqual([['reviewer', true, 1]]);
  });
});

describe('usage reported once per model call (B-109)', () => {
  it('a turn keeps one usage entry: the calls add up, the entry stays after the steps seen so far', () => {
    n = 0;
    const event = (e: Record<string, unknown>) => ev('agent_event', { role: 'implementer', providerId: 'claude', phase: 'implement', iteration: 1, event: e });
    const m = applyEvents(emptyTimeline, [
      ev('agent_prompt', { role: 'implementer', providerId: 'claude', phase: 'implement', iteration: 1, prompt: 'p' }),
      event({ type: 'tool_call', name: 'Read', input: {} }),
      event({ type: 'usage', inputTokens: 10_005, outputTokens: 1, cacheReadTokens: 9_000, cacheWriteTokens: 1_000, contextTokens: 10_005 }),
      event({ type: 'tool_call', name: 'Write', input: {} }),
      event({ type: 'usage', inputTokens: 10_305, outputTokens: 2, cacheReadTokens: 10_000, contextTokens: 10_305 }),
      event({ type: 'message', text: 'Done.' }),
      event({ type: 'usage', inputTokens: 0, outputTokens: 2_597 }),
      event({ type: 'done', sessionId: 's', finalText: 'ok' }),
    ]);
    const turn = m.sections.flatMap((s) => s.items).find((i) => i.kind === 'agent');
    if (turn?.kind !== 'agent') throw new Error('no turn');
    expect(turn.entries.map((e) => e.kind)).toEqual(['tool_call', 'tool_call', 'message', 'usage', 'done']);
    expect(turn.entries.find((e) => e.kind === 'usage')).toEqual({ kind: 'usage', inputTokens: 20_310, outputTokens: 2_600, cacheReadTokens: 19_000 });
    expect(summarizeTurn(turn, '/w').usage).toEqual({ inputTokens: 20_310, outputTokens: 2_600, cacheReadTokens: 19_000 });
  });
  it('a turn that was stopped shows what its finished calls used', () => {
    n = 0;
    const m = applyEvents(emptyTimeline, [
      ev('agent_prompt', { role: 'implementer', providerId: 'claude', phase: 'implement', iteration: 1, prompt: 'p' }),
      ev('agent_event', { role: 'implementer', providerId: 'claude', phase: 'implement', iteration: 1, event: { type: 'usage', inputTokens: 50_005, outputTokens: 1, cacheReadTokens: 50_000 } }),
      ev('task_finished', { state: 'STOPPED', reason: 'user_stop', iterations: 1 }),
    ]);
    const turn = m.sections.flatMap((s) => s.items).find((i) => i.kind === 'agent');
    if (turn?.kind !== 'agent') throw new Error('no turn');
    expect(turn.interrupted).toBe(true);
    expect(summarizeTurn(turn, '/w').usage).toEqual({ inputTokens: 50_005, outputTokens: 1, cacheReadTokens: 50_000 });
  });
});

describe('diff parser', () => {
  it('splits files and classifies lines', () => {
    const patch = ['diff --git a/src/a.txt b/src/a.txt', 'new file mode 100644', '--- /dev/null', '+++ b/src/a.txt', '@@ -0,0 +1,2 @@', '+one', '+two', ' ctx', '-gone', ''].join('\n');
    const [f] = parseDiff(patch);
    expect(f).toMatchObject({ name: 'src/a.txt', added: 2, removed: 1 });
    expect(f!.lines.filter((l) => l.kind === 'meta')).toHaveLength(4);
    expect(parseDiff('')).toEqual([]);
  });
});

describe('formatters', () => {
  it('formats durations, tones, reasons and tool inputs', () => {
    expect(formatDuration(450)).toBe('450 ms');
    expect(formatDuration(2500)).toBe('2.5 s');
    expect(formatDuration(125000)).toBe('2 min 5 s');
    expect(stateTone('AWAITING_PLAN_APPROVAL')).toBe('wait');
    expect(stateTone('PR_CREATED')).toBe('ok');
    expect(stateTone('IMPLEMENTING')).toBe('run');
    expect(reasonLabel('stuck')).toMatch(/Stuck/);
    expect(summarizeToolInput({ command: 'ls -la' })).toBe('ls -la');
    expect(summarizeToolInput({ a: 1 })).toBe('{"a":1}');
  });

  it('makes the audit upper bound cover the whole selected minute', () => {
    const start = new Date(localInputToIso('2026-03-04T10:15')!).getTime();
    const end = new Date(localInputToEndIso('2026-03-04T10:15')!).getTime();
    expect(end - start).toBe(59_999);
    expect(localInputToEndIso('')).toBeUndefined();
  });

  it('labels outcomes accurately and pluralises', () => {
    expect(outcomeLabel('PR_CREATED', { kind: 'pr', url: 'https://github.com/a/b/pull/1' })).toBe('PR created');
    expect(outcomeLabel('PR_CREATED', { kind: 'compare', url: 'https://github.com/a/b/compare/x' })).toBe('Branch pushed');
    expect(outcomeLabel('PR_CREATED', { kind: 'compare', url: 'file:///repo#aidev/x' })).toBe('Branch ready');
    expect(outcomeLabel('PR_CREATED', { kind: 'compare', url: 'origin#aidev/x' })).toBe('Branch pushed');
    expect(outcomeLabel('FAILED')).toBe('Failed');
    expect(plural(1, 'line')).toBe('1 line');
    expect(plural(2, 'line')).toBe('2 lines');
  });

  it('collects creation warnings and the PR result for the finished card', () => {
    n = 0;
    const m = applyEvents(emptyTimeline, [
      ev('task_created', { description: 'x' }),
      ev('task_warning', { warnings: ['.aidev/ has uncommitted changes'] }),
      ev('pr_created', { pr: { kind: 'compare', url: 'file:///r#b' } }),
      ev('task_finished', { state: 'PR_CREATED', iterations: 1 }),
    ]);
    expect(m.warnings).toEqual(['.aidev/ has uncommitted changes']);
    const fin = m.sections[0]!.items.find((i) => i.kind === 'finished');
    expect(fin && fin.kind === 'finished' && fin.pr?.url).toBe('file:///r#b');
  });

  it('labels every end reason exported by core (fails when the lists diverge)', () => {
    const src = readFileSync(new URL('../../../../packages/core/src/types.ts', import.meta.url), 'utf8');
    const block = /export const END_REASONS = \[([\s\S]*?)\] as const/.exec(src)![1]!;
    const reasons = [...block.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
    expect(reasons.length).toBeGreaterThan(10);
    expect([...KNOWN_REASONS].sort()).toEqual([...reasons].sort());
    for (const r of reasons) expect(reasonLabel(r), r).not.toBe(r);
  });

  it('gives hints for quota and auth errors only', () => {
    expect(errorHint('quota: usage limit reached')?.kind).toBe('quota');
    expect(errorHint('auth: not logged in')).toMatchObject({ kind: 'auth', link: '/settings' });
    expect(errorHint('something else')).toBeUndefined();
    expect(errorHint(null)).toBeUndefined();
  });

  it('records restored files in the timeline', () => {
    n = 0;
    const m = applyEvents(emptyTimeline, [ev('workspace_restored', { iteration: 1, stage: 'g1', discarded: ['?? a.tmp'] })]);
    expect(m.sections[0]!.items[0]).toMatchObject({ kind: 'restored', discarded: ['?? a.tmp'] });
  });
});

describe('reviewer labelling (AIDEV_REVIEWER)', () => {
  it('names the vendor that ran, not a hard-coded GPT/Codex', () => {
    expect(agentName('reviewer', 'claude')).toBe('Claude');
    expect(agentName('reviewer', 'codex')).toBe('Codex');
    expect(agentName('reviewer', 'fake', 'claude')).toBe('Claude');
    expect(agentName('reviewer', undefined, 'claude')).toBe('Claude');
    expect(agentName('reviewer', 'fake')).toBe('Codex');
    expect(agentName('implementer', 'fake')).toBe('Claude');
  });

  it('review items carry the provider id', () => {
    const m = applyEvents(emptyTimeline, [
      ev('task_state', { from: 'G2', to: 'REVIEWING', iteration: 1 }),
      ev('review', { iteration: 1, attempt: 1, role: 'reviewer', providerId: 'claude', review: { verdict: 'pass', findings: [] } }),
    ]);
    const items = m.sections.flatMap((s) => s.items).filter((i) => i.kind === 'review');
    expect(items).toHaveLength(1);
    expect((items[0] as { providerId?: string }).providerId).toBe('claude');
  });
});

describe('turn summary', () => {
  it('counts tool calls by name, blocked separately, and shortens paths', () => {
    n = 0;
    const wt = '/w/tree';
    const agentEv = (event: Record<string, unknown>) => ev('agent_event', { role: 'implementer', providerId: 'claude', phase: 'implement', iteration: 1, event });
    const events: WireEvent[] = [
      ev('workspace_created', { branch: 'b', cwd: wt, iteration: 1 }),
      ev('agent_prompt', { role: 'implementer', providerId: 'claude', model: 'opus', phase: 'implement', iteration: 1, prompt: 'p' }),
    ];
    for (let i = 0; i < 14; i++) events.push(agentEv({ type: 'tool_call', name: 'Read', input: {} }));
    for (let i = 0; i < 6; i++) events.push(agentEv({ type: 'tool_call', name: 'Edit', input: {} }));
    events.push(agentEv({ type: 'tool_call', name: 'Bash', input: { blocked: true, reason: 'x', input: {} } }));
    events.push(agentEv({ type: 'file_change', path: `${wt}/src/a.ts` }), agentEv({ type: 'file_change', path: `${wt}/src/a.ts` }), agentEv({ type: 'file_change', path: '/etc/x' }));
    events.push(agentEv({ type: 'usage', inputTokens: 10, outputTokens: 2 }), agentEv({ type: 'usage', inputTokens: 5, outputTokens: 1 }));
    events.push(agentEv({ type: 'done', sessionId: 's', finalText: 'ok' }));
    const m = applyEvents(emptyTimeline, events);
    const agent = m.sections[0]!.items.find((i) => i.kind === 'agent')!;
    if (agent.kind !== 'agent') throw new Error('no agent');
    expect(agent.model).toBe('opus');
    expect(m.worktree).toBe(wt);
    const s = summarizeTurn(agent, m.worktree);
    expect(s.toolCounts).toEqual({ Read: 14, Edit: 6 });
    expect(s.blockedCount).toBe(1);
    expect(s.filesChanged).toEqual(['src/a.ts', '/etc/x']);
    expect(s.usage).toEqual({ inputTokens: 15, outputTokens: 3, cacheReadTokens: 0 });
    expect(s.finalText).toBe('ok');
    expect(s.error).toBeUndefined();
  });

  it('relativePath only shortens paths inside the worktree', () => {
    expect(relativePath('/w/tree/a/b.ts', '/w/tree')).toBe('a/b.ts');
    expect(relativePath('/w/tree/a', '/w/tree/')).toBe('a');
    expect(relativePath('/w/treex/a', '/w/tree')).toBe('/w/treex/a');
    expect(relativePath('/other/a', '/w/tree')).toBe('/other/a');
    expect(relativePath('/w/tree/a')).toBe('/w/tree/a');
  });
});

describe('inspector selectors (B-017)', () => {
  const evs = (): WireEvent[] => {
    let i = 0;
    const e = (type: string, data: unknown): WireEvent => ({ id: ++i, ts: '2026-01-01T00:00:00Z', type, data });
    return [
      e('task_created', { description: 'x' }),
      e('task_state', { from: 'CREATED', to: 'IMPLEMENTING', iteration: 1 }),
      e('agent_prompt', { role: 'implementer', phase: 'implement', providerId: 'fake', model: 'm-1', prompt: 'p', iteration: 1 }),
      e('diff', { iteration: 1, diff: { files: ['a.ts'], linesChanged: 3, patch: 'x' } }),
      e('gate_results', { stage: 'g1', iteration: 1, results: [{ gate: 'lint', status: 'fail', summary: 's', findings: [] }] }),
      e('review', { iteration: 1, review: { verdict: 'fail', findings: [{ file: 'a', line: 1, severity: 'major', message: 'm' }] } }),
      e('task_state', { from: 'REVIEWING', to: 'IMPLEMENTING', iteration: 2 }),
      e('review', { iteration: 2, review: { verdict: 'pass', findings: [] } }),
    ];
  };

  it('groups gates and reviews by round, reviews newest first', () => {
    const m = applyEvents(emptyTimeline, evs());
    expect(gateRounds(m)).toHaveLength(1);
    expect(gateRounds(m)[0]!.iteration).toBe(1);
    expect(reviewRounds(m).map((r) => r.iteration)).toEqual([2, 1]);
  });

  it('computes badges, current model and tab for an item', () => {
    const m = applyEvents(emptyTimeline, evs());
    expect(inspectorBadges(m, null)).toMatchObject({ diff: 1, plan: undefined, gates: 1, review: 2 });
    // B-081: the review badge counts reviews (rounds), not the findings of the latest one (0 for a passing review).
    expect(reviewRounds(m)).toHaveLength(2);
    expect(inspectorBadges(m, 'plan').plan).toBe(1);
    expect(currentModel(m)).toBe('m-1');
    expect(tabForItem(m.sections.flatMap((s) => s.items).find((i) => i.kind === 'gate')!)).toBe('gates');
    expect(tabForItem(m.sections[0]!.items[0]!)).toBeUndefined();
  });

  it('folds consecutive notes into one segment', () => {
    const m = applyEvents(emptyTimeline, evs());
    const segs = compactItems(m.sections.flatMap((s) => s.items));
    expect(segs[0]).toMatchObject({ kind: 'notes' });
    expect((segs[0] as { items: unknown[] }).items).toHaveLength(2);
    expect(segs.filter((s) => s.kind === 'item').length).toBeGreaterThan(0);
  });
});

describe('stopped agent turn (real run, session #7)', () => {
  it('a turn cut off by Stop is closed when the task finishes, and says it stopped before any output', () => {
    const m = applyEvents(emptyTimeline, [
      ev('agent_prompt', { role: 'implementer', providerId: 'claude', phase: 'implement', iteration: 1, prompt: 'p' }),
      ev('task_finished', { state: 'STOPPED', reason: 'user_stop', iterations: 1 }),
    ]);
    const turn = m.sections.flatMap((x) => x.items).find((i) => i.kind === 'agent');
    expect(turn).toMatchObject({ kind: 'agent', finished: true, interrupted: true, entries: [] });
  });
});


describe('agent retry (B-112)', () => {
  it('shows the failed attempt, a line saying the turn runs again, then the new attempt as its own turn', () => {
    n = 0;
    const plan = { role: 'implementer', providerId: 'claude', phase: 'plan', iteration: 0, agent: 'planner' };
    const m = applyEvents(emptyTimeline, [
      ev('agent_prompt', { ...plan, prompt: 'p' }),
      ev('agent_event', { ...plan, event: { type: 'error', message: 'claude: API Error: 529 Overloaded' } }),
      ev('agent_retry', { ...plan, attempt: 1, retries: 3, waitMs: 30_000, error: 'claude: API Error: 529 Overloaded' }),
      ev('agent_prompt', { ...plan, prompt: 'p' }),
      ev('agent_event', { ...plan, event: { type: 'done', sessionId: 's', finalText: 'the plan' } }),
    ]);
    const items = m.sections.flatMap((s) => s.items);
    expect(items.map((i) => i.kind)).toEqual(['agent', 'info', 'agent']);
    expect(items[1]).toMatchObject({ title: 'Temporary provider error: trying this turn again in 30 s (retry 1 of 3)', detail: 'claude: API Error: 529 Overloaded' });
    // The failed attempt's own card carries the retry (an event line alone is folded away); the new attempt does not.
    expect(items[0]).toMatchObject({ kind: 'agent', agent: 'planner', retry: { attempt: 1, retries: 3, waitMs: 30_000 } });
    expect(items[2]).not.toHaveProperty('retry');
  });
});

describe('flow step of a turn (B-113)', () => {
  const itemsOf = (m: ReturnType<typeof applyEvents>) => m.sections.flatMap((x) => x.items);
  it('the turn card knows which flow step ran it, also when the turn is first seen through an agent event', () => {
    n = 0;
    const turn = { role: 'implementer', providerId: 'claude', phase: 'implement', iteration: 1, agent: 'tester', step: 'test' };
    const items = itemsOf(applyEvents(emptyTimeline, [ev('agent_prompt', { ...turn, prompt: 'p' }), ev('agent_event', { ...turn, event: { type: 'message', text: 'writing tests' } })]));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'agent', phase: 'implement', agent: 'tester', step: 'test' });
    n = 0;
    const late = itemsOf(applyEvents(emptyTimeline, [ev('agent_event', { ...turn, event: { type: 'message', text: 'writing tests' } })]));
    expect(late[0]).toMatchObject({ kind: 'agent', step: 'test' });
  });
});

describe('run again from the start (B-115)', () => {
  it('the old session gets one line naming the new session; the new session says which one it runs again and who now waits for it', () => {
    n = 0;
    const items = (events: ReturnType<typeof ev>[]) => applyEvents(emptyTimeline, events).sections.flatMap((x) => x.items);
    expect(items([ev('task_rerun', { by: 't9', bySeq: 81 })])[0]).toMatchObject({ kind: 'info', title: 'Run again from the start as session #81' });
    expect(items([ev('task_rerun_of', { of: 't1', ofSeq: 76, moved: [{ taskId: 'a', seq: 77 }, { taskId: 'b', seq: 78 }] })])[0]).toMatchObject({ kind: 'info', title: 'Started to run session #76 again from the start', detail: '#77, #78 now wait for this session' });
    expect(items([ev('task_rerun_of', { of: 't1', ofSeq: 76, moved: [{ taskId: 'a', seq: 77 }] })])[0]).toMatchObject({ detail: '#77 now waits for this session' });
    expect(items([ev('task_rerun_of', { of: 't1', ofSeq: 76, moved: [] })])[0]).not.toHaveProperty('detail');
  });
});
