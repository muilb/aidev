import { describe, expect, it } from 'vitest';
import { applyEvents, compactItems, emptyTimeline, GUARD_LABEL } from './timeline';
import type { WireEvent } from './types';

let n = 0;
const ev = (type: string, data: Record<string, unknown>): WireEvent => ({ id: ++n, ts: '2026-01-01T00:00:00.000Z', type, data });

describe('timeline guard events (B-070, D-149)', () => {
  it('shows step_guard_failed with guard, agent and files', () => {
    n = 0;
    const m = applyEvents(emptyTimeline, [
      ev('step_guard_failed', { iteration: 1, step: 'fix', agent: 'builder', guard: 'repro_lock', findings: [{ id: 'G1', file: 'tests/a.test.ts', line: 0, severity: 'major', message: 'changed' }] }),
    ]);
    const item = m.sections[0]!.items[0]!;
    expect(item).toMatchObject({ kind: 'guard', step: 'fix', agent: 'builder', guard: 'repro_lock' });
    expect(item.kind === 'guard' && item.findings.map((f) => f.file)).toEqual(['tests/a.test.ts']);
    expect(GUARD_LABEL.repro_lock).toContain('locked');
    expect(GUARD_LABEL.read_only).toBeTruthy();
    expect(GUARD_LABEL.agent_scope).toBeTruthy();
  });

  it('shows repro_files_locked as a note with its files', () => {
    n = 0;
    const m = applyEvents(emptyTimeline, [ev('repro_files_locked', { iteration: 1, files: ['tests/a.test.ts', 'tests/b.test.ts'], hashes: { 'tests/a.test.ts': 'x', 'tests/b.test.ts': null } })]);
    const item = m.sections[0]!.items[0]!;
    expect(item).toMatchObject({ kind: 'repro_locked', files: ['tests/a.test.ts', 'tests/b.test.ts'] });
    expect(compactItems([item])[0]!.kind).toBe('notes');
  });

  it('a step_guard_failed without a payload still renders', () => {
    n = 0;
    const m = applyEvents(emptyTimeline, [ev('step_guard_failed', {})]);
    expect(m.sections[0]!.items[0]).toMatchObject({ kind: 'guard', guard: '', findings: [] });
  });
});
