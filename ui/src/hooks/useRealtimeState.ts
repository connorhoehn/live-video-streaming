import { useCallback, useEffect, useReducer, useRef } from 'react';
import { useClusterEvents, type ClusterEvent } from './useClusterEvents';

interface UseRealtimeStateOpts<T> {
  fetchFn: () => Promise<T>;
  scope?: { type: 'channel' | 'node'; id: string };
  reducer: (state: T, event: ClusterEvent) => T;
  resyncIntervalMs?: number;
}

interface RealtimeState<T> {
  data: T | null;
  loading: boolean;
  error: Error | null;
  connected: boolean;
}

type Action<T> =
  | { type: 'fetch_start' }
  | { type: 'fetch_success'; payload: T }
  | { type: 'fetch_error'; error: Error }
  | { type: 'event'; event: ClusterEvent; reducer: (state: T, event: ClusterEvent) => T };

function stateReducer<T>(state: RealtimeState<T>, action: Action<T>): RealtimeState<T> {
  switch (action.type) {
    case 'fetch_start':
      return { ...state, loading: true };
    case 'fetch_success':
      return { ...state, data: action.payload, loading: false, error: null };
    case 'fetch_error':
      return { ...state, loading: false, error: action.error };
    case 'event':
      if (!state.data) return state;
      return { ...state, data: action.reducer(state.data, action.event) };
    default:
      return state;
  }
}

export function useRealtimeState<T>(opts: UseRealtimeStateOpts<T>): RealtimeState<T> & { refresh: () => void } {
  const { fetchFn, scope, reducer, resyncIntervalMs = 30000 } = opts;
  const [state, dispatch] = useReducer(stateReducer<T>, { data: null, loading: true, error: null, connected: false });
  const reducerRef = useRef(reducer);
  reducerRef.current = reducer;
  const fetchRef = useRef(fetchFn);
  fetchRef.current = fetchFn;

  const { events, connected } = useClusterEvents(
    scope ? { scope: scope.type, id: scope.id } : undefined
  );

  const doFetch = useCallback(async () => {
    dispatch({ type: 'fetch_start' });
    try {
      const data = await fetchRef.current();
      dispatch({ type: 'fetch_success', payload: data });
    } catch (e) {
      dispatch({ type: 'fetch_error', error: e instanceof Error ? e : new Error(String(e)) });
    }
  }, []);

  // Initial fetch
  useEffect(() => {
    void doFetch();
  }, [doFetch, scope?.type, scope?.id]);

  // Periodic resync
  useEffect(() => {
    if (resyncIntervalMs <= 0) return;
    const timer = setInterval(() => { void doFetch(); }, resyncIntervalMs);
    return () => clearInterval(timer);
  }, [doFetch, resyncIntervalMs]);

  // Apply incoming events via reducer
  const lastEventCount = useRef(0);
  useEffect(() => {
    if (events.length > lastEventCount.current) {
      const newEvents = events.slice(0, events.length - lastEventCount.current);
      for (const evt of newEvents.reverse()) {
        dispatch({ type: 'event', event: evt, reducer: reducerRef.current });
      }
    }
    lastEventCount.current = events.length;
  }, [events]);

  return {
    ...(state as RealtimeState<T>),
    connected,
    refresh: doFetch,
  };
}
