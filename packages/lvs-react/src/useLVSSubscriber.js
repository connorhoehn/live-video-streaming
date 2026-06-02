// useLVSSubscriber — light-touch parity wrapper. Zero direct consumers in
// websocket-gateway today; useLVSHangout absorbed the multi-WHEP fan-out
// inline (per Agent 1's audit).
//
// Returns `{ phase, error, stream, stats }` matching the realtime-modules
// surface. Single-producer WHEP via LvsClient.

import { useEffect, useMemo, useRef, useState } from 'react';
import { LvsClient } from '@connorhoehn/lvs-client';
import { useSafeLVSContext } from './LVSProvider.js';
import { decodeArn } from './jwt.js';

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
  const [stats] = useState({ bitrateBps: null, lossPct: 0, fps: null });

  const clientRef = useRef(null);
  const arn = useMemo(() => decodeArn(stageToken), [stageToken]);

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
      try { client.leave(); client.destroy(); } catch { /* */ }
      clientRef.current = null;
      setPhase('idle');
      setStream(null);
    };
  }, [stageToken, targetParticipantId, excludeParticipantId, kinds, arn, baseUrl]);

  return { phase, error, stream, stats };
}
