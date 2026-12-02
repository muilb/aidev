import { describe, expect, it } from 'vitest';
import { shouldReconnectStream } from './streamReconnect';

describe('shouldReconnectStream', () => {
  it('reconnects on any event of this task (task_resumed / task_state after resume)', () => {
    expect(shouldReconnectStream({ type: 'task_resumed', taskId: 't1' }, 't1')).toBe(true);
    expect(shouldReconnectStream({ type: 'task_state', taskId: 't1' }, 't1')).toBe(true);
  });
  it('ignores other tasks, hello and task_finished', () => {
    expect(shouldReconnectStream({ type: 'task_state', taskId: 't2' }, 't1')).toBe(false);
    expect(shouldReconnectStream({ type: 'hello' }, 't1')).toBe(false);
    expect(shouldReconnectStream({ type: 'task_finished', taskId: 't1' }, 't1')).toBe(false);
  });
});
