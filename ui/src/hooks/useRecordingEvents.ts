import { useEffect, useRef } from 'react';

export interface RecordingEvent {
  type: string; // 'recording.compose.queued' | 'recording.compose.started' | ...
  channelArn: string;
  eventId: string;
  occurredAt: string;
  data: {
    recordingId?: string;
    jobId?: string;
    legCount?: number;
    progressPct?: number;
    composeStatus?: 'queued' | 'running' | 'ok' | 'failed';
    composedSegment?: { url?: string; key?: string; size?: number } | null;
    reason?: string;
    [k: string]: unknown;
  };
}

/**
 * Subscribes to the cross-channel recording-lifecycle SSE stream at
 * `/api/channels/recordings/events`. The callback fires for every
 * incoming `recording.*` event so the Recordings page can patch its
 * list in real time — no more poll-then-discover state transitions.
 *
 * Reconnects exponentially on disconnect (1s, 2s, 4s, 8s, capped). The
 * server emits an SSE comment heartbeat every 25s; if 60s passes with
 * no message at all, we proactively reconnect (covers proxies that
 * close idle connections silently).
 */
export function useRecordingEvents(onEvent: (evt: RecordingEvent) => void) {
  // Stash the callback in a ref so the effect doesn't re-mount whenever
  // the caller passes an inline arrow function.
  const cbRef = useRef(onEvent);
  cbRef.current = onEvent;

  useEffect(() => {
    let stopped = false;
    let backoff = 1000;
    let es: EventSource | null = null;
    let watchdog: ReturnType<typeof setTimeout> | null = null;
    const WATCHDOG_MS = 60000;

    const armWatchdog = () => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        // Idle past server heartbeat interval — proxy probably dropped
        // the connection silently. Force-reconnect.
        try { es?.close(); } catch (_) {}
        connect();
      }, WATCHDOG_MS);
    };

    const connect = () => {
      if (stopped) return;
      // jsdom (vitest) and SSR don't ship EventSource — bail rather than
      // throwing so the test environment can mount the component.
      if (typeof EventSource === 'undefined') return;
      es = new EventSource('/api/channels/recordings/events');
      armWatchdog();
      es.onopen = () => { backoff = 1000; };
      es.onmessage = (msg) => {
        armWatchdog();
        if (!msg.data) return;
        try {
          const parsed = JSON.parse(msg.data) as RecordingEvent;
          cbRef.current(parsed);
        } catch {
          // Heartbeat comments + malformed frames — ignore.
        }
      };
      es.onerror = () => {
        if (stopped) return;
        try { es?.close(); } catch (_) {}
        es = null;
        setTimeout(connect, backoff);
        backoff = Math.min(backoff * 2, 8000);
      };
    };

    connect();
    return () => {
      stopped = true;
      if (watchdog) clearTimeout(watchdog);
      try { es?.close(); } catch (_) {}
    };
  }, []);
}
