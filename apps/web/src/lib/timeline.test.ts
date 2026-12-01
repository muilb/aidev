import { describe, expect, it } from 'vitest';
import { parseDiff } from './diff';
import { formatDuration, outcomeLabel, plural, localInputToEndIso, localInputToIso, reasonLabel, stateTone, summarizeToolInput } from './format';
import { applyEvent, applyEvents, emptyTimeline, latestDiff } from './timeline';
import type { WireEvent } from './types';

let n = 0;
const ev = (type: string, data: Record<string, unknown>): WireEvent => ({ id: ++n, ts: '2026-01-01T00:00:00.000Z', type, data });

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
});
