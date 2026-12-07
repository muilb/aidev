import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { api } from './lib/api';
import { isBoardEvent } from './lib/board';
import { shouldReconnectStream, streamEnd } from './lib/streamReconnect';
import { applyEvents, emptyTimeline, type TimelineModel } from './lib/timeline';
import type { WireEvent } from './lib/types';

export interface Loadable<T> {
  data: T | undefined;
  error: string | undefined;
  loading: boolean;
  reload: () => void;
}

/** Fetch on mount (and when `deps` change); `reload()` refetches without clearing the data. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []): Loadable<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  useEffect(() => {
    let live = true;
    fnRef.current().then(
      (d) => {
        if (!live) return;
        setData(d);
        setError(undefined);
        setLoading(false);
      },
      (e: unknown) => {
        if (!live) return;
        setError(e instanceof Error ? e.message : String(e));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, reload };
}

/**
 * Calls `onChange` (debounced) whenever the server reports a task list change.
 * `slots_changed` (D-124, no taskId) goes to `onSlots` when given (the sidebar updates its box without reloading anything);
 * without `onSlots` it counts as a list change like before.
 */
export function useTaskListEvents(onChange: () => void, onSlots?: (ev: unknown) => void): void {
  const cb = useRef(onChange);
  cb.current = onChange;
  const slotsCb = useRef(onSlots);
  slotsCb.current = onSlots;
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/events');
    let timer: ReturnType<typeof setTimeout> | undefined;
    es.onmessage = (m) => {
      let ev: { type: string };
      try {
        ev = JSON.parse(m.data) as { type: string };
      } catch {
        return;
      }
      if (ev.type === 'hello') return;
      if (ev.type === 'slots_changed' && slotsCb.current) {
        slotsCb.current(ev);
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => cb.current(), 150);
    };
    return () => {
      clearTimeout(timer);
      es.close();
    };
  }, []);
}

/** Calls `onChange` (debounced) when the global stream reports something the Live board shows (B-062). */
export function useBoardEvents(onChange: () => void): void {
  const cb = useRef(onChange);
  cb.current = onChange;
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/events');
    let timer: ReturnType<typeof setTimeout> | undefined;
    es.onmessage = (m) => {
      let ev: { type?: string };
      try {
        ev = JSON.parse(m.data) as { type?: string };
      } catch {
        return;
      }
      if (!isBoardEvent(ev)) return;
      clearTimeout(timer);
      timer = setTimeout(() => cb.current(), 150);
    };
    return () => {
      clearTimeout(timer);
      es.close();
    };
  }, []);
}

type Action = { type: 'events'; events: WireEvent[] } | { type: 'reset' };

function reducer(model: TimelineModel, a: Action): TimelineModel {
  return a.type === 'reset' ? emptyTimeline : applyEvents(model, a.events);
}

export type StreamStatus = 'connecting' | 'live' | 'retrying' | 'complete';

export interface TaskStream {
  model: TimelineModel;
  status: StreamStatus;
}

/**
 * Live timeline of one task. The server replays the whole history from the audit log on connect
 * (and after an automatic reconnect, via Last-Event-ID), so a page reload shows everything.
 * `onEvent` is called (debounced) after events arrive, e.g. to refresh the task row.
 */
export function useTaskStream(taskId: string, onEvent?: () => void): TaskStream {
  const [model, dispatch] = useReducer(reducer, emptyTimeline);
  const [status, setStatus] = useState<StreamStatus>('connecting');
  const cb = useRef(onEvent);
  cb.current = onEvent;
  useEffect(() => {
    dispatch({ type: 'reset' });
    setStatus('connecting');
    if (typeof EventSource === 'undefined') return;
    let es: EventSource | undefined;
    let watch: EventSource | undefined;
    let disposed = false;
    let lastId = 0;
    let buf: WireEvent[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      timer = undefined;
      if (buf.length === 0) return;
      const events = buf;
      buf = [];
      dispatch({ type: 'events', events });
      cb.current?.();
    };
    // After task_finished the server ends the stream on purpose. A resumed task (B-021) runs again, so watch the
    // global stream for this task and reconnect from the last event id seen (`?since=`), without duplicating events.
    const watchForResume = () => {
      watch?.close();
      watch = new EventSource('/api/events');
      watch.onmessage = (m) => {
        let ev: { type?: string; taskId?: string };
        try {
          ev = JSON.parse(m.data) as { type?: string; taskId?: string };
        } catch {
          return;
        }
        if (disposed || !shouldReconnectStream(ev, taskId)) return;
        watch?.close();
        watch = undefined;
        connect();
      };
    };
    const connect = () => {
      es?.close();
      const source = new EventSource(`/api/tasks/${taskId}/events${lastId > 0 ? `?since=${lastId}` : ''}`);
      es = source;
      // B-107: the type of the last event received. A replayed `task_finished` is not the end of the stream (a resumed
      // task has one per run): only the server closing the stream right after one is (`streamEnd`).
      let lastType: string | undefined;
      source.onopen = () => setStatus('live');
      const complete = () => {
        if (es !== source) return;
        source.close();
        clearTimeout(timer);
        flush();
        setStatus('complete');
        watchForResume();
      };
      // The server says so when it closes a finished stream (after task_finished, or after the answer to a question
      // asked while the task was ended).
      source.addEventListener('end', complete);
      source.onerror = () => {
        if (es !== source) return;
        if (streamEnd(lastType) === 'retry') return setStatus('retrying');
        complete();
      };
      source.onmessage = (m) => {
        let ev: WireEvent;
        try {
          ev = JSON.parse(m.data) as WireEvent;
        } catch {
          return;
        }
        if (ev.id <= lastId) return;
        lastId = ev.id;
        buf.push(ev);
        timer ??= setTimeout(flush, 40);
        lastType = ev.type;
      };
    };
    connect();
    return () => {
      disposed = true;
      clearTimeout(timer);
      es?.close();
      watch?.close();
    };
  }, [taskId]);
  return { model, status };
}

export function useMeta() {
  return useLoad(() => api.meta(), []);
}
