/**
 * B-021: a finished task's stream is closed by the server (D-76), but a resumed task runs again.
 * The hook watches the global stream (`/api/events`, messages `{type, taskId}`) and reconnects the task
 * stream (from the last event id it has) when anything but task_finished is reported for this task.
 */
/**
 * B-107: what the task stream does when its connection ends without the server's `end` event (the server sends one when
 * it closes a finished stream; this is the fallback for a server that does not). `lastType` = type of the last event
 * received. A close right after `task_finished` (D-76) → `complete`: stop and watch for a resume. Anything else is a
 * dropped connection → `retry` (EventSource reconnects on its own).
 *
 * A `task_finished` in the middle of the replay is not the end: a resumed task (B-019) has one per run, and a question
 * asked while it was ended (B-102) adds events after it. Closing on the first one cut the page off there on reload.
 */
export function streamEnd(lastType: string | undefined): 'complete' | 'retry' {
  return lastType === 'task_finished' ? 'complete' : 'retry';
}

export function shouldReconnectStream(msg: { type?: string; taskId?: string }, taskId: string): boolean {
  return msg.taskId === taskId && msg.type !== 'hello' && msg.type !== 'task_finished';
}
