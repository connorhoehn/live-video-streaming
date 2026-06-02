// useLVSPublisher — light-touch parity wrapper. Zero direct consumers in
// websocket-gateway today (Agent 1's surface inventory confirmed). New
// consumers should reach for `useLVSHangout` or `LvsClient` directly.
//
// The realtime-modules version exposed `{ phase, error, stats, republish,
// stop }`. This wrapper exposes the same shape, backed by an LvsClient
// publishCamera() under the hood.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LvsClient } from '@connorhoehn/lvs-client';
import { useSafeLVSContext } from './LVSProvider.js';
import { decodeArn } from './jwt.js';

export function useLVSPublisher(opts) {
  const {
    stageToken,
    participantId,
    stream,
    baseUrl: optsBaseUrl,
    getAuthToken: optsGetAuthToken,
  } = opts || {};

  const ctx = useSafeLVSContext();
  const baseUrl = optsBaseUrl ?? ctx?.baseUrl ?? '';
  const getAuthToken = optsGetAuthToken
    ?? (ctx?.getAuthToken ? ctx.getAuthToken : () => stageToken ?? '');

  const [phase, setPhase] = useState('idle');
  const [error, setError] = useState(null);
  const [stats] = useState({ bitrateBps: null, lossPct: 0, fps: null, netq: 'good' });

  const clientRef = useRef(null);
  const arn = useMemo(() => decodeArn(stageToken), [stageToken]);

  useEffect(() => {
    if (!stageToken || !participantId || !arn || !stream) return undefined;
    let cancelled = false;
    setPhase('connecting');
    const client = new LvsClient({
      endpoint: baseUrl,
      token: stageToken,
      getAuthToken,
      participantId,
      channelArn: arn,
      autoSubscribe: false,
    });
    clientRef.current = client;
    (async () => {
      try {
        await client.connect();
        if (cancelled) return;
        const audio = stream.getAudioTracks?.()[0];
        const video = stream.getVideoTracks?.()[0];
        const pubOpts = {};
        if (audio) pubOpts.audio = audio;
        if (video) pubOpts.video = video;
        if (Object.keys(pubOpts).length > 0) await client.publishCamera(pubOpts);
        if (cancelled) return;
        setPhase('live');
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
    };
  }, [stageToken, participantId, arn, baseUrl, stream]);

  const republish = useCallback(async (nextStream) => {
    const client = clientRef.current;
    if (!client) return;
    try { await client.unpublishCamera(); } catch { /* */ }
    const audio = nextStream?.getAudioTracks?.()[0];
    const video = nextStream?.getVideoTracks?.()[0];
    const pubOpts = {};
    if (audio) pubOpts.audio = audio;
    if (video) pubOpts.video = video;
    if (Object.keys(pubOpts).length > 0) await client.publishCamera(pubOpts);
  }, []);

  const stop = useCallback(() => {
    const client = clientRef.current;
    if (client) {
      try { client.leave(); } catch { /* */ }
    }
    setPhase('idle');
  }, []);

  return { phase, error, stats, republish, stop };
}
