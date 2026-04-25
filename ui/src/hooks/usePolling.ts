// usePolling — generic polling hook used by useHealth/useChannels/etc.
// Calls `fn` immediately, then every `intervalMs` until unmounted or until
// `intervalMs <= 0` (in which case it only fetches once). Tracks the latest
// promise so out-of-order responses can't clobber newer data.

import { useCallback, useEffect, useRef, useState, type DependencyList } from 'react';

export interface PollingResult<T> {
  data: T | null;
  error: Error | null;
  loading: boolean;
  refresh: () => Promise<void>;
}

export function usePolling<T>(
  fn: () => Promise<T>,
  intervalMs: number,
  deps: DependencyList = [],
): PollingResult<T> {
  const [data, setData]       = useState<T | null>(null);
  const [error, setError]     = useState<Error | null>(null);
  const [loading, setLoading] = useState<boolean>(true);

  // Hold fn in a ref so we don't tear down the timer on every render. Callers
  // can pass an inline arrow without thrashing the polling cycle.
  const fnRef = useRef(fn);
  fnRef.current = fn;

  // Sequence number guards against stale fetches resolving after a newer one.
  const seqRef = useRef(0);

  const run = useCallback(async (): Promise<void> => {
    const mySeq = ++seqRef.current;
    setLoading(true);
    try {
      const value = await fnRef.current();
      if (mySeq !== seqRef.current) return; // a newer call has superseded us
      setData(value);
      setError(null);
    } catch (e) {
      if (mySeq !== seqRef.current) return;
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      if (mySeq === seqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const tick = async (): Promise<void> => {
      if (cancelled) return;
      await run();
      if (cancelled || intervalMs <= 0) return;
      timer = setTimeout(tick, intervalMs);
    };
    void tick();

    return () => {
      cancelled = true;
      seqRef.current++; // invalidate any in-flight promise
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intervalMs, run, ...deps]);

  return { data, error, loading, refresh: run };
}
