// useLVSSubscriber — light-touch parity wrapper. Zero direct consumers in
// websocket-gateway today; useLVSHangout absorbed the multi-WHEP fan-out
// inline (per Agent 1's audit).
//
// Returns `{ phase, error, stream, stats }` matching the realtime-modules
// surface. Single-producer WHEP via LvsClient.
//
// `stats` had the same never-updated `useState` as useLVSPublisher — a fixed
// `lossPct: 0` that no code path could ever change. Same fix, same reason:
// a reading that cannot go bad is a reading a consumer will trust wrongly.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LvsClient } from '@connorhoehn/lvs-client';
import { useSafeLVSContext } from './LVSProvider.js';
import { decodeArn } from './jwt.js';
import { reduceRtpReport, toSample } from './rtcStats.js';

/** Poll interval for the inbound stats loop, ms. */
export const SUBSCRIBER_STATS_INTERVAL_MS = 2000;

const IDLE_STATS = { bitrateBps: null, lossPct: 0, fps: null };

export function useLVSSubscriber(opts) {
  const {
    stageToken,
    targetParticipantId,
    excludeParticipantId,
    kinds = 'audio-video',
    baseUrl: optsBaseUrl,
    getAuthToken: optsGetAuthToken,
  } = opts || {};

  const ctx = useSafeLVSContext();
  const baseUrl = optsBaseUrl ?? ctx?.baseUrl ?? '';
  const getAuthToken = optsGetAuthToken
    ?? (ctx?.getAuthToken ? ctx.getAuthToken : () => stageToken ?? '');

  const [phase, setPhase] = useState('idle');
  const [error, setError] = useState(null);
  const [stream, setStream] = useState(null);
  const [stats, setStats] = useState(IDLE_STATS);

  const clientRef = useRef(null);
  const arn = useMemo(() => decodeArn(stageToken), [stageToken]);
  const lastSampleRef = useRef(null);
  const statsTimerRef = useRef(null);

  const stopStatsLoop = useCallback(() => {
    if (statsTimerRef.current !== null) {
      clearInterval(statsTimerRef.current);
      statsTimerRef.current = null;
    }
    lastSampleRef.current = null;
  }, []);

  const sampleStats = useCallback(async (targetPid) => {
    const client = clientRef.current;
    let pc = null;
    if (client?._subscribers) {
      for (const entry of client._subscribers.values()) {
        if (entry?.participant?.id === targetPid && entry.whep?.pc) { pc = entry.whep.pc; break; }
      }
    }
    let report = null;
    if (pc && typeof pc.getStats === 'function') {
      try { report = await pc.getStats(); } catch { report = null; }
    }
    const sample = toSample(reduceRtpReport(report, 'inbound'), lastSampleRef.current, Date.now());
    lastSampleRef.current = sample;
    setStats({ bitrateBps: sample.bitrateBps, lossPct: sample.lossPct, fps: sample.fps });
  }, []);

  useEffect(() => {
    if (!stageToken || !targetParticipantId || !arn) return undefined;
    let cancelled = false;
    setPhase('connecting');
    const client = new LvsClient({
      endpoint: baseUrl,
      token: stageToken,
      getAuthToken,
      participantId: excludeParticipantId ?? `viewer-${Math.random().toString(36).slice(2, 8)}`,
      channelArn: arn,
      autoSubscribe: false,
      subscribeKinds: kinds,
    });
    clientRef.current = client;

    const onPublished = ({ participant, track }) => {
      if (cancelled) return;
      if (participant.id === targetParticipantId) {
        const merged = new MediaStream();
        for (const t of participant.tracks) {
          try { merged.addTrack(t.mediaStreamTrack); } catch { /* */ }
        }
        setStream(merged);
        setPhase('live');
        if (statsTimerRef.current === null) {
          lastSampleRef.current = null;
          void sampleStats(targetParticipantId);
          statsTimerRef.current = setInterval(
            () => { void sampleStats(targetParticipantId); },
            SUBSCRIBER_STATS_INTERVAL_MS,
          );
        }
      }
    };
    client.on('trackPublished', onPublished);

    (async () => {
      try {
        await client.connect();
        if (cancelled) return;
        // Force-subscribe (LvsClient does this lazily once we see producer.added).
        setPhase('waiting-for-producer');
      } catch (err) {
        if (cancelled) return;
        setError(err?.message ?? String(err));
        setPhase('error');
      }
    })();

    return () => {
      cancelled = true;
      stopStatsLoop();
      try { client.leave(); client.destroy(); } catch { /* */ }
      clientRef.current = null;
      setPhase('idle');
      setStream(null);
      setStats(IDLE_STATS);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stageToken, targetParticipantId, excludeParticipantId, kinds, arn, baseUrl]);

  return { phase, error, stream, stats };
}
