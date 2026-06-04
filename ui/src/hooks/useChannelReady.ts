// useChannelReady — polls /api/channels/:arn/ready every 1.5s so the
// green room can render "N people are in this call" and gate the
// Join button on the readiness state. Idle when arn is empty.
//
// Polling cadence is intentionally fast (1.5s) — the green room is a
// short-lived screen and operators expect "Bob just joined" to appear
// within a second or two. Once the user clicks Join and we navigate
// into the room, the hook is unmounted and HangoutRoom's per-tile
// state takes over.

import { useEffect, useState } from 'react';
import { api, type ChannelReady } from '../lib/api';

const POLL_MS = 1500;

export interface UseChannelReadyResult {
  ready: ChannelReady | null;
  loading: boolean;
  error: string | null;
}

export function useChannelReady(arn: string): UseChannelReadyResult {
  const [ready, setReady] = useState<ChannelReady | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!arn) {
      setReady(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    const tick = async () => {
      try {
        const r = await api.channelReady(arn);
        if (cancelled) return;
        setReady(r);
        setError(null);
      } catch (e) {
        if (cancelled) return;
        // 404 / 5xx — surface to the green room so the user sees "channel
        // not found" instead of a permanent spinner.
        setError((e as Error).message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void tick();
    timer = setInterval(tick, POLL_MS);
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [arn]);

  return { ready, loading, error };
}
