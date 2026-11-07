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
 * The stream spans every channel, so the SFU requires ADMIN_TOKEN. An
 * EventSource cannot send headers, so this reads the stream with fetch and
 * the dashboard's stored admin bearer, parsing `data:` frames itself.
 *
 * Reconnects exponentially on disconnect (1s, 2s, 4s, 8s, capped). The
 * server emits an SSE comment heartbeat every 25s; if 60s passes with
 * no bytes at all, we proactively reconnect (covers proxies that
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
    let ctrl: AbortController | null = null;
    let watchdog: ReturnType<typeof setTimeout> | null = null;
    const WATCHDOG_MS = 60000;

    const armWatchdog = () => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        // Idle past server heartbeat interval — proxy probably dropped
        // the connection silently. Force-reconnect.
        try { ctrl?.abort(); } catch (_) {}
      }, WATCHDOG_MS);
    };

    const retry = () => {
      if (stopped) return;
      setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 8000);
    };

    const dispatch = (frame: string) => {
      const data = frame
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n');
      if (!data) return; // heartbeat comment
      try {
        cbRef.current(JSON.parse(data) as RecordingEvent);
      } catch {
        // Malformed frame — ignore.
      }
    };

    const connect = async () => {
      if (stopped) return;
      // jsdom (vitest) and SSR may lack streaming fetch — bail rather than
      // throwing so the test environment can mount the component.
      if (typeof fetch === 'undefined' || typeof TextDecoder === 'undefined') return;
      ctrl = new AbortController();
      let token = '';
      try { token = localStorage.getItem('admin-bearer') || ''; } catch { /* storage blocked */ }
      try {
        const res = await fetch('/api/channels/recordings/events', {
          headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}` },
          signal: ctrl.signal,
        });
        if (!res.ok || !res.body) throw new Error(`events ${res.status}`);
        backoff = 1000;
        armWatchdog();
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          armWatchdog();
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            dispatch(buf.slice(0, idx));
            buf = buf.slice(idx + 2);
          }
        }
      } catch (_) {
        // aborted, network error or 401 — fall through to the retry below
      }
      if (watchdog) clearTimeout(watchdog);
      retry();
    };

    connect();
    return () => {
      stopped = true;
      if (watchdog) clearTimeout(watchdog);
      try { ctrl?.abort(); } catch (_) {}
    };
  }, []);
}
