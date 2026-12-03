import { describe, expect, it } from 'vitest';
import { coordinatorBadge, coordinatorEndNote, coordinatorTurnText, isCoordinator, readableCoordinatorOutput } from './coordinator';

describe('coordinator session (B-083)', () => {
  it('isCoordinator', () => {
    expect(isCoordinator({ kind: 'coordinator' })).toBe(true);
    expect(isCoordinator({ kind: 'task' })).toBe(false);
    expect(isCoordinator({})).toBe(false);
  });

  it('badge never says "Awaiting plan approval": proposals, sessions, turn, end', () => {
    const waiting = { state: 'AWAITING_PLAN_APPROVAL', endReason: null };
    expect(coordinatorBadge(waiting, 2)).toEqual({ label: '2 proposals to review', needsYou: true });
    expect(coordinatorBadge(waiting, 1)).toEqual({ label: '1 proposal to review', needsYou: true });
    expect(coordinatorBadge(waiting, 2, true)).toEqual({ label: 'Turn cap reached: 2 proposals to review', needsYou: true }); // B-092
    expect(coordinatorBadge(waiting, 0)).toEqual({ label: 'Waiting for its sessions', needsYou: false });
    expect(coordinatorBadge(waiting, undefined)).toEqual({ label: 'Waiting', needsYou: false });
    expect(coordinatorBadge({ state: 'PLANNING', endReason: null }, 3).label).toBe('Coordinator turn running');
    expect(coordinatorBadge({ state: 'CREATED', endReason: null, queued: true }, undefined).label).toBe('Queued');
    expect(coordinatorBadge({ state: 'STOPPED', endReason: 'coordinator_done' }, undefined).label).toBe('Coordinator done');
    expect(coordinatorBadge({ state: 'STOPPED', endReason: 'user_stop' }, 2)).toEqual({ label: 'Coordinator stopped', needsYou: false });
    expect(coordinatorBadge({ state: 'STOPPED', endReason: 'budget' }, undefined).label).toBe('Stopped: token budget used up');
    expect(coordinatorBadge({ state: 'FAILED', endReason: 'internal_error' }, undefined).label).toBe('Coordinator failed');
  });

  it('turn text', () => {
    expect(coordinatorTurnText(2, 5)).toBe('2 / 5');
    expect(coordinatorTurnText(2, undefined)).toBe('2');
  });

  it('readableCoordinatorOutput: proposals as titles and lines instead of raw JSON', () => {
    const text = JSON.stringify({
      proposals: [
        { kind: 'split', payload: { tasks: [{ key: 'api', description: 'Add the API endpoint' }, { key: 'ui', description: 'Add the UI', dependsOn: ['api'] }] }, rationale: 'The UI needs the endpoint first.' },
        { kind: 'brief', payload: { text: 'Keep the README short.' } },
        { kind: 'depends_on', payload: { taskId: 'abcdef123456', dependsOn: '987654fedcba' } },
      ],
    });
    expect(readableCoordinatorOutput(text)).toEqual([
      { kind: 'split', title: 'Split into sessions', lines: ['api: Add the API endpoint', 'ui: Add the UI (after api)'], rationale: 'The UI needs the endpoint first.' },
      { kind: 'brief', title: 'Brief', lines: ['Keep the README short.'] },
      { kind: 'depends_on', title: 'Add dependency', lines: ['abcdef12 starts after 987654fe'] },
    ]);
    // Fenced JSON with prose around it, like a real reply.
    expect(readableCoordinatorOutput('Here:\n```json\n{"proposals": []}\n```\n')).toEqual([]);
    // Not proposals JSON: shown as text by the caller.
    expect(readableCoordinatorOutput('I could not decide.')).toBeNull();
    expect(readableCoordinatorOutput('{"verdict": "pass"}')).toBeNull();
    expect(readableCoordinatorOutput('{"proposals": [')).toBeNull();
  });
});

describe('coordinatorEndNote (real run, #8)', () => {
  it('a coordinator that finished gets a calm done line; other ends keep the usual note', () => {
    expect(coordinatorEndNote({ state: 'STOPPED', endReason: 'coordinator_done', endDetail: 'every session of the epic has ended' })).toBe('Coordinator done: every session of the epic has ended.');
    expect(coordinatorEndNote({ state: 'STOPPED', endReason: 'coordinator_done', endDetail: null })).toBe('Coordinator done.');
    expect(coordinatorEndNote({ state: 'STOPPED', endReason: 'user_stop', endDetail: null })).toBeNull();
  });
});

