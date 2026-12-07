import { describe, expect, it } from 'vitest';
import { shouldReconnectStream, streamEnd } from './streamReconnect';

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

describe('streamEnd (B-107)', () => {
  // The types of the events of a stopped session that was asked a question and then resumed, as the server replays them.
  const replay = ['task_created', 'task_state', 'agent_event', 'task_state', 'task_finished', 'ask_asked', 'agent_event', 'ask_answered', 'task_resumed', 'task_state', 'agent_event'];
  it('a task_finished in the middle of the replay is not the end: only the last event decides', () => {
    // Walk the replay as the hook does (it keeps the type of the last event received).
    let last: string | undefined;
    const ends: string[] = [];
    for (const type of replay) {
      last = type;
      ends.push(streamEnd(last));
    }
    expect(ends[4]).toBe('complete'); // right after task_finished the stream could end…
    expect(ends.at(-1)).toBe('retry'); // …but more events came: the session runs again
  });
  it('the connection ending right after task_finished is the server closing a finished stream', () => {
    expect(streamEnd('task_finished')).toBe('complete');
  });
  it('a connection that ends anywhere else, or before any event, is retried', () => {
    expect(streamEnd(undefined)).toBe('retry');
    expect(streamEnd('agent_event')).toBe('retry');
  });
});
