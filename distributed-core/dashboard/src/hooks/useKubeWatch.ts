import { useEffect, useRef, useCallback } from 'react';
import { kubeFetchRaw, type GroupVersionResource } from '../lib/kube/client';

// ---------------------------------------------------------------------------
// Watch event types (K8s NDJSON event stream)
// ---------------------------------------------------------------------------

export type WatchEventType = 'ADDED' | 'MODIFIED' | 'DELETED' | 'BOOKMARK' | 'ERROR';

export interface WatchEvent<T> {
  type: WatchEventType;
  object: T & {
    metadata?: { resourceVersion?: string; name?: string };
    // ERROR objects have Status shape instead.
    status?: number;
    message?: string;
  };
}

export type WatchHandler<T> = (event: WatchEvent<T>) => void;
export type WatchErrorHandler = (err: Error) => void;

export interface UseKubeWatchOptions<T> {
  namespace?: string;
  labelSelector?: string;
  /** Starting resourceVersion. Pass the value from a prior useKubeList call. */
  resourceVersion: string;
  /** Called for each ADDED / MODIFIED / DELETED / BOOKMARK event. */
  onEvent: WatchHandler<T>;
  /** Called when the stream errors out or the connection drops. The hook
   *  reconnects automatically after a brief back-off. */
  onError?: WatchErrorHandler;
  /** Set false to skip starting the watch (e.g. while resourceVersion is ''). */
  enabled?: boolean;
}

// ---------------------------------------------------------------------------
// useKubeWatch<T>
// ---------------------------------------------------------------------------

const RECONNECT_BASE_MS = 2_000;
const RECONNECT_MAX_MS  = 30_000;

/**
 * Opens a K8s watch stream (?watch=1&allowWatchBookmarks=true) and parses
 * the NDJSON event stream. Reconnects with exponential back-off on error.
 *
 * Only manages the watch lifecycle — call useKubeList first to get the initial
 * item list and resourceVersion to seed the watch.
 */
export function useKubeWatch<T = unknown>(
  gvr: GroupVersionResource,
  options: UseKubeWatchOptions<T>,
): void {
  const { namespace, labelSelector, resourceVersion, onEvent, onError, enabled = true } = options;

  // Keep a stable ref to the callbacks so the effect doesn't need to re-run
  // when they change (avoids unnecessary reconnects from inline lambdas).
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const reconnectDelay = useRef(RECONNECT_BASE_MS);
  const latestRV = useRef(resourceVersion);

  // Track the latest BOOKMARK resourceVersion so reconnects pick up where
  // we left off rather than replaying all events from the seed RV.
  useEffect(() => {
    latestRV.current = resourceVersion;
  }, [resourceVersion]);

  const startWatch = useCallback(
    (signal: AbortSignal): void => {
      (async () => {
        try {
          const res = await kubeFetchRaw(gvr, 'list', {
            namespace,
            labelSelector,
            resourceVersion: latestRV.current || undefined,
            watch: true,
            signal,
          });

          if (!res.body) throw new Error('Watch response has no body');
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';

          while (!signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';

            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              let event: WatchEvent<T>;
              try {
                event = JSON.parse(trimmed) as WatchEvent<T>;
              } catch {
                continue;
              }

              if (event.type === 'BOOKMARK') {
                const rv = event.object?.metadata?.resourceVersion;
                if (rv) latestRV.current = rv;
              }

              onEventRef.current(event);
            }
          }

          // Clean EOF without error — reconnect.
          reconnectDelay.current = RECONNECT_BASE_MS;
        } catch (err: unknown) {
          if (signal.aborted) return; // intentional cancellation
          const error = err instanceof Error ? err : new Error(String(err));
          onErrorRef.current?.(error);

          // Exponential back-off.
          await new Promise<void>((resolve) =>
            setTimeout(resolve, reconnectDelay.current),
          );
          reconnectDelay.current = Math.min(reconnectDelay.current * 2, RECONNECT_MAX_MS);

          if (!signal.aborted) startWatch(signal);
        }
      })();
    },
    // gvr fields and namespace/labelSelector are the meaningful deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [gvr.group, gvr.version, gvr.resource, namespace, labelSelector],
  );

  useEffect(() => {
    if (!enabled) return;

    const controller = new AbortController();
    startWatch(controller.signal);

    return () => {
      controller.abort();
      reconnectDelay.current = RECONNECT_BASE_MS;
    };
  }, [enabled, startWatch]);
}
