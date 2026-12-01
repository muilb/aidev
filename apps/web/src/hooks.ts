import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { api } from './lib/api';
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

/** Calls `onChange` (debounced) whenever the server reports a task list change. */
export function useTaskListEvents(onChange: () => void): void {
  const cb = useRef(onChange);
  cb.current = onChange;
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/events');
    let timer: ReturnType<typeof setTimeout> | undefined;
    es.onmessage = (m) => {
      try {
        if ((JSON.parse(m.data) as { type: string }).type === 'hello') return;
      } catch {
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
    const es = new EventSource(`/api/tasks/${taskId}/events`);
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
    let finished = false;
    es.onopen = () => setStatus('live');
    es.onerror = () => {
      // After task_finished the server ends the stream on purpose; do not reconnect.
      if (finished) return;
      setStatus('retrying');
    };
    es.onmessage = (m) => {
      let ev: WireEvent;
      try {
        ev = JSON.parse(m.data) as WireEvent;
      } catch {
        return;
      }
      buf.push(ev);
      timer ??= setTimeout(flush, 40);
      if (ev.type === 'task_finished') {
        finished = true;
        es.close();
        setStatus('complete');
      }
    };
    return () => {
      clearTimeout(timer);
      es.close();
    };
  }, [taskId]);
  return { model, status };
}

export function useMeta() {
  return useLoad(() => api.meta(), []);
}
