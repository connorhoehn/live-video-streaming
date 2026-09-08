// useLVSPublisher — light-touch parity wrapper. New consumers should reach
// for `useLVSHangout` or `LvsClient` directly.
//
// The realtime-modules version exposed `{ phase, error, stats, republish,
// stop }`. This wrapper exposes the same shape, backed by an LvsClient
// publishCamera() under the hood.
//
// `stats` used to be `useState({ ..., netq: 'good' })` with the setter never
// destructured — so it never changed, `netq` was permanently 'good', and
// `classifyNetQ` (which CAN return 'dead') had no caller anywhere in the
// package. A publisher hook whose only health field cannot report ill health
// is worse than one with no health field: it invites a consumer to paint a
// green light on a dead uplink. The stats are now polled off the WHIP
// PeerConnection, and `netq: 'dead'` is reachable — it is what a stopped
// packet counter looks like in this hook's vocabulary.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LvsClient } from '@connorhoehn/lvs-client';
import { useSafeLVSContext } from './LVSProvider.js';
import { decodeArn } from './jwt.js';
import { classifyNetQ } from './sdp.js';
import { reduceRtpReport, toSample } from './rtcStats.js';

/** Poll interval for the outbound stats loop, ms. */
export const PUBLISHER_STATS_INTERVAL_MS = 2000;

const IDLE_STATS = { bitrateBps: null, lossPct: 0, fps: null, netq: 'good' };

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
  const [stats, setStats] = useState(IDLE_STATS);

  const clientRef = useRef(null);
  const lastSampleRef = useRef(null);
  const statsTimerRef = useRef(null);
  const arn = useMemo(() => decodeArn(stageToken), [stageToken]);

  const stopStatsLoop = useCallback(() => {
    if (statsTimerRef.current !== null) {
      clearInterval(statsTimerRef.current);
      statsTimerRef.current = null;
    }
    lastSampleRef.current = null;
  }, []);

  /**
   * One poll of the WHIP PeerConnection.
   *
   * A throw, a missing PC, or a report with no outbound RTP all take the
   * SAME path as a frozen counter, deliberately: none of them is evidence
   * that media is flowing, and the old habit of returning early on those
   * branches is exactly how a stale healthy reading survives a dead
   * transport.
   */
  const sampleStats = useCallback(async () => {
    const pc = clientRef.current?._cameraPublisher?.pc ?? null;
    let report = null;
    if (pc && typeof pc.getStats === 'function') {
      try { report = await pc.getStats(); } catch { report = null; }
    }
    const sample = toSample(reduceRtpReport(report, 'outbound'), lastSampleRef.current, Date.now());
    lastSampleRef.current = sample;
    setStats({
      bitrateBps: sample.bitrateBps,
      lossPct: sample.lossPct,
      fps: sample.fps,
      netq: classifyNetQ(sample.lossPct, sample.hasRecentPackets),
    });
  }, []);

  const startStatsLoop = useCallback(() => {
    if (statsTimerRef.current !== null) return;
    lastSampleRef.current = null;
    void sampleStats();
    statsTimerRef.current = setInterval(() => { void sampleStats(); }, PUBLISHER_STATS_INTERVAL_MS);
  }, [sampleStats]);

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
        startStatsLoop();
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
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
    stopStatsLoop();
    setPhase('idle');
    // No publisher, no reading. Leaving the last sample standing is how a
    // stale 'good' outlives the transport it described.
    setStats(IDLE_STATS);
  }, [stopStatsLoop]);

  return { phase, error, stats, republish, stop };
}
