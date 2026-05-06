import { useCallback, useEffect, useRef, useState } from 'react';

export type ClipStatus = 'idle' | 'clipping' | 'ready' | 'failed';

export interface ClipResult {
  clipId: string;
  playbackUrl?: string;
}

const COOLDOWN_SEC = 30;
const POLL_INTERVAL_MS = 2000;
const POLL_MAX_ATTEMPTS = 20; // ~40s

export function useLiveClips(sessionId: string, authToken: string) {
  const [status, setStatus] = useState<ClipStatus>('idle');
  const [cooldown, setCooldown] = useState(0);
  const [clip, setClip] = useState<ClipResult | null>(null);
  const cooldownTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollAttemptsRef = useRef(0);

  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` };

  const startCooldown = useCallback(() => {
    setCooldown(COOLDOWN_SEC);
    cooldownTimerRef.current = setInterval(() => {
      setCooldown(s => {
        if (s <= 1) { clearInterval(cooldownTimerRef.current!); return 0; }
        return s - 1;
      });
    }, 1000);
  }, []);

  const pollClip = useCallback((clipId: string) => {
    pollAttemptsRef.current = 0;
    pollTimerRef.current = setInterval(async () => {
      pollAttemptsRef.current++;
      if (pollAttemptsRef.current > POLL_MAX_ATTEMPTS) {
        clearInterval(pollTimerRef.current!);
        setStatus('failed');
        return;
      }
      try {
        const r = await fetch(`/api/clips/${clipId}/playback`, { headers });
        if (r.ok) {
          const data = await r.json();
          setClip({ clipId, playbackUrl: data.url });
          setStatus('ready');
          clearInterval(pollTimerRef.current!);
        }
      } catch { /* keep polling */ }
    }, POLL_INTERVAL_MS);
  }, [authToken]);

  const requestClip = useCallback(async () => {
    if (status === 'clipping' || cooldown > 0) return;
    setStatus('clipping');
    setClip(null);
    try {
      const r = await fetch(`/api/sessions/${sessionId}/clips/live`, {
        method: 'POST', headers, body: JSON.stringify({}),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d.error || 'Clip request failed');
      }
      const data = await r.json();
      startCooldown();
      pollClip(data.clipId);
    } catch {
      setStatus('failed');
    }
  }, [status, cooldown, sessionId, authToken, startCooldown, pollClip]);

  useEffect(() => () => {
    if (cooldownTimerRef.current) clearInterval(cooldownTimerRef.current);
    if (pollTimerRef.current) clearInterval(pollTimerRef.current);
  }, []);

  return { status, cooldown, clip, requestClip };
}
