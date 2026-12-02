/**
 * B-021: a finished task's stream is closed by the server (D-76), but a resumed task runs again.
 * The hook watches the global stream (`/api/events`, messages `{type, taskId}`) and reconnects the task
 * stream (from the last event id it has) when anything but task_finished is reported for this task.
 */
export function shouldReconnectStream(msg: { type?: string; taskId?: string }, taskId: string): boolean {
  return msg.taskId === taskId && msg.type !== 'hello' && msg.type !== 'task_finished';
}
