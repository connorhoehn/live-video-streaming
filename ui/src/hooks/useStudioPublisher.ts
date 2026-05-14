// useStudioPublisher — owns the WHIP publish lifecycle, source/audio state,
// stats polling, watchdog, and the connection-state badges. UI components
// read derived values; the only side effects are on the underlying
// RTCPeerConnection and MediaStream which we manage inside refs to avoid
// re-renders on every stats tick.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { whipUrl } from '../lib/endpoints';
import {
  captureMedia, isPermissionDenied, selectedSourceKind, type Source,
} from '../lib/media';
import { dlog, isDebug } from '../lib/debug';
import { getKey, getToken, pushRecent } from '../lib/storage';
import { useUI } from '../components/UIProvider';

export type UiPhase = 'idle' | 'connecting' | 'live' | 'error';

export interface StatsSnapshot {
  bitrateLabel: string;
  bitrateBps: number;
  fps: number | null;
  lossPct: number;
  bytes: number;
  packets: number;
  lost: number;
  netq: 'good' | 'medium' | 'poor' | 'dead' | null;
}

export interface PublisherState {
  phase: UiPhase;
  publishing: boolean;
  paused: boolean;
  source: Source;
  audio: boolean;
  iceState: RTCIceConnectionState;
  connState: RTCPeerConnectionState;
  pubState: 'not-published' | 'published' | 'publish-error';
  stats: StatsSnapshot | null;
  whipResource: string | null;
  sfuNode: string | null;
  trackInfo: string;
  hasVideo: boolean;
  hasAudio: boolean;
  badgeText: string;
}

const MEDIA_WATCHDOG_MS = 20000;
const STATS_POLL_MS = 1000;

interface RawStats { bytes: number; packets: number; lost: number; ts: number }

export interface UseStudioPublisherArgs {
  selectedArn: string;
  recEnabled: boolean;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  /**
   * Optional stable client-side participantId to forward to the WHIP
   * endpoint as `?participantId=X`. Letting the studio choose its id (vs.
   * the SFU's `whip-${Date.now()}` default) is what lets the
   * `useChannelParticipants` hook on the same page filter the local user
   * out of the multi-tile HangoutLayout.
   */
  localParticipantId?: string;
}

export function useStudioPublisher({ selectedArn, videoRef, localParticipantId }: UseStudioPublisherArgs) {
  const { notify, showError, clearError, confirmAction } = useUI();

  // Mutable refs — these don't drive renders. We mirror the important pieces
  // into React state below so the UI can render derived info.
  const pcRef        = useRef<RTCPeerConnection | null>(null);
  const streamRef    = useRef<MediaStream | null>(null);
  const whipResRef   = useRef<string | null>(null);
  const lastStatsRef = useRef<RawStats>({ bytes: 0, packets: 0, lost: 0, ts: 0 });
  const statsTimer   = useRef<number | null>(null);
  const watchdogRef  = useRef<number | null>(null);
  const sourceRef    = useRef<Source>('cam');
  const audioRef     = useRef<boolean>(true);
  const pausedRef    = useRef<boolean>(false);

  const [phase, setPhase]           = useState<UiPhase>('idle');
  const [publishing, setPublishing] = useState(false);
  const [paused, setPaused]         = useState(false);
  const [source, setSourceState]    = useState<Source>('cam');
  const [audio, setAudioState]      = useState(true);
  const [iceState, setIceState]     = useState<RTCIceConnectionState>('new');
  const [connState, setConnState]   = useState<RTCPeerConnectionState>('new');
  const [pubState, setPubState]     = useState<PublisherState['pubState']>('not-published');
  const [stats, setStats]           = useState<StatsSnapshot | null>(null);
  const [whipResource, setWhipRes]  = useState<string | null>(null);
  const [sfuNode, setSfuNode]       = useState<string | null>(null);
  const [trackInfo, setTrackInfo]   = useState('–');
  const [hasVideo, setHasVideo]     = useState(false);
  const [hasAudio, setHasAudio]     = useState(false);
  const [bitrateLabel, setBitrateLabel] = useState('');

  function authToken(): string {
    return (selectedArn && getKey(selectedArn)) || getToken();
  }

  const stopStatsPolling = useCallback(() => {
    if (statsTimer.current != null) {
      window.clearInterval(statsTimer.current);
      statsTimer.current = null;
    }
    setStats(null);
    setBitrateLabel('');
  }, []);

  const pollStats = useCallback(async () => {
    const pc = pcRef.current;
    if (!pc) return;
    try {
      const report = await pc.getStats();
      let bytes = 0, packets = 0, lost = 0;
      let fps: number | null = null;
      report.forEach((r) => {
        // RTCStats lacks first-class types in TS for RTCOutboundRtpStreamStats
        // mediasoup type gap
        const s = r as unknown as {
          type: string; bytesSent?: number; packetsSent?: number;
          framesPerSecond?: number; packetsLost?: number; isRemote?: boolean;
        };
        if (s.type === 'outbound-rtp' && !s.isRemote) {
          bytes   += s.bytesSent   || 0;
          packets += s.packetsSent || 0;
          if (s.framesPerSecond != null && fps == null) fps = s.framesPerSecond;
        }
        if (s.type === 'remote-inbound-rtp') {
          lost += s.packetsLost || 0;
        }
      });

      const now  = performance.now();
      const last = lastStatsRef.current;
      let bitrateBps = 0;
      let lossPct    = 0;
      if (last.ts > 0) {
        const dt = (now - last.ts) / 1000;
        bitrateBps = Math.max(0, ((bytes - last.bytes) * 8) / dt);
        const dPackets = Math.max(1, packets - last.packets);
        const dLost    = Math.max(0, lost - last.lost);
        lossPct = (dLost / (dPackets + dLost)) * 100;
      }
      lastStatsRef.current = { bytes, packets, lost, ts: now };

      const label = bitrateBps >= 1_000_000
        ? `${(bitrateBps / 1_000_000).toFixed(2)} Mbps`
        : `${(bitrateBps / 1000).toFixed(0)} kbps`;

      let netq: StatsSnapshot['netq'] = null;
      if (bitrateBps === 0 && pc.connectionState === 'connected') netq = 'dead';
      else if (lossPct < 2) netq = 'good';
      else if (lossPct < 5) netq = 'medium';
      else                  netq = 'poor';

      setStats({
        bitrateLabel: label,
        bitrateBps, fps, lossPct,
        bytes, packets, lost, netq,
      });
      setBitrateLabel(label);
    } catch {
      // transient getStats failure — ignore
    }
  }, []);

  const startStatsPolling = useCallback(() => {
    stopStatsPolling();
    lastStatsRef.current = { bytes: 0, packets: 0, lost: 0, ts: 0 };
    statsTimer.current = window.setInterval(pollStats, STATS_POLL_MS);
  }, [pollStats, stopStatsPolling]);

  const teardown = useCallback(() => {
    stopStatsPolling();
    if (watchdogRef.current != null) {
      window.clearTimeout(watchdogRef.current);
      watchdogRef.current = null;
    }
    if (pcRef.current) { try { pcRef.current.close(); } catch { /* ignore */ } pcRef.current = null; }
    if (streamRef.current) {
      for (const t of streamRef.current.getTracks()) { try { t.stop(); } catch { /* ignore */ } }
      streamRef.current = null;
    }
    if (videoRef.current) videoRef.current.srcObject = null;
    whipResRef.current = null;
    pausedRef.current = false;
    setWhipRes(null);
    setSfuNode(null);
    setPaused(false);
    setPublishing(false);
    setPubState('not-published');
    setIceState('new');
    setConnState('new');
    setHasVideo(false);
    setHasAudio(false);
    setTrackInfo('–');
    setPhase('idle');
  }, [stopStatsPolling, videoRef]);

  const stop = useCallback(async ({ silent = false }: { silent?: boolean } = {}) => {
    if (publishing && !silent) {
      const ok = await confirmAction({
        title: 'Stop streaming?',
        body: 'This ends the live publish and disconnects all viewers.',
        confirmText: 'Stop Stream',
        destructive: true,
      });
      if (!ok) return;
    }
    if (whipResRef.current) {
      try {
        await fetch(whipResRef.current, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer ' + authToken() },
        });
      } catch { /* best-effort */ }
    }
    teardown();
    if (!silent) notify('Stream stopped', 'info');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [publishing, confirmAction, teardown, notify]);

  // Keep refs in sync with React state so callbacks read fresh values without
  // being recreated.
  useEffect(() => { sourceRef.current = source; }, [source]);
  useEffect(() => { audioRef.current = audio; }, [audio]);
  useEffect(() => { pausedRef.current = paused; }, [paused]);

  const captureAndStart = useCallback(async () => {
    clearError();
    if (!selectedArn) {
      notify('Select a channel first.', 'error');
      return;
    }
    let captured: MediaStream;
    try {
      captured = await captureMedia(selectedSourceKind(sourceRef.current, audioRef.current));
    } catch (e) {
      if (isPermissionDenied(e)) {
        showError(
          'Permission denied. Grant access in your browser settings, or try screen sharing instead.',
          [
            { label: 'Try Again', primary: true, onClick: () => { clearError(); void captureAndStart(); } },
            { label: 'Use Screen Share Instead', onClick: () => {
                clearError();
                setSourceState('screen');
                sourceRef.current = 'screen';
                void captureAndStart();
              } },
          ]
        );
        notify('Permission denied', 'error');
      } else {
        notify((e as Error).message || String(e), 'error', { title: 'Capture failed' });
      }
      return;
    }

    pushRecent(selectedArn);
    setPublishing(true);
    setPhase('connecting');

    try {
      streamRef.current = captured;
      if (videoRef.current) videoRef.current.srcObject = captured;
      const tracks = captured.getTracks();
      setTrackInfo(tracks.map(t => `${t.kind}:${t.label || '(unlabeled)'}`).join(', ') || '(none)');
      setHasVideo(captured.getVideoTracks().length > 0);
      setHasAudio(captured.getAudioTracks().length > 0);

      const ice = await api.iceServers().catch((): {
        iceServers: RTCIceServer[]; iceTransportPolicy?: RTCIceTransportPolicy
      } => ({
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
      }));
      dlog('RTC config:', ice);
      const pc = new RTCPeerConnection({
        iceServers: ice.iceServers,
        iceTransportPolicy: ice.iceTransportPolicy,
      });
      pcRef.current = pc;

      if (isDebug()) {
        pc.addEventListener('icecandidate', e => {
          if (e.candidate) dlog('local candidate:', e.candidate.type, e.candidate.protocol, `${e.candidate.address}:${e.candidate.port}`);
          else             dlog('local candidate gathering complete');
        });
        pc.addEventListener('icecandidateerror', (e) => {
          const err = e as RTCPeerConnectionIceErrorEvent;
          console.warn('[studio] ICE candidate error:', err.errorCode, err.errorText, 'url=' + err.url);
        });
      }
      pc.addEventListener('connectionstatechange', () => {
        const s = pc.connectionState;
        dlog('connectionState →', s);
        setConnState(s);
        if (s === 'failed') {
          showError('WebRTC connection failed — the media path could not be established.', [
            { label: 'Dismiss', onClick: clearError },
            { label: 'Retry',   primary: true, onClick: () => { clearError(); void stop(); } },
          ]);
          notify('WebRTC failed', 'error', { title: 'Publish failed' });
        }
      });
      pc.addEventListener('iceconnectionstatechange', () => {
        const s = pc.iceConnectionState;
        dlog('iceConnectionState →', s);
        setIceState(s);
        if (s === 'failed') {
          showError(
            'ICE failed — no network path found between the browser and the SFU. Usually means the TURN relay is unreachable.',
            [{ label: 'Dismiss', onClick: clearError },
             { label: 'Stop', primary: true, onClick: () => { clearError(); void stop(); } }]
          );
          notify('ICE failed', 'error', { title: 'No media path' });
        } else if (s === 'disconnected') {
          notify('ICE disconnected — attempting reconnect', 'warn');
        }
      });

      // Watchdog
      watchdogRef.current = window.setTimeout(() => {
        if (!pcRef.current || pcRef.current !== pc) return;
        const iceOk = pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed';
        const bytes = lastStatsRef.current.bytes;
        if (iceOk && bytes > 0) return;
        showError(
          `Media stalled. ICE=${pc.iceConnectionState}, connection=${pc.connectionState}, bytes=${bytes}. ` +
          'Open chrome://webrtc-internals for deeper diagnostics.',
          [{ label: 'Dismiss', onClick: clearError },
           { label: 'Stop', primary: true, onClick: () => { clearError(); void stop(); } }]
        );
      }, MEDIA_WATCHDOG_MS);

      for (const t of captured.getTracks()) pc.addTrack(t, captured);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIceGather(pc, 3000);

      const sdp = pc.localDescription?.sdp;
      if (!sdp) throw new Error('failed to generate local SDP');

      const baseEndpoint = await whipUrl(selectedArn);
      const endpoint = localParticipantId
        ? `${baseEndpoint}${baseEndpoint.includes('?') ? '&' : '?'}participantId=${encodeURIComponent(localParticipantId)}`
        : baseEndpoint;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/sdp',
          Authorization: 'Bearer ' + authToken(),
        },
        body: sdp,
      });
      if (!res.ok) throw new Error(`WHIP ${res.status}: ${(await res.text()).slice(0, 240)}`);

      const answerSdp = await res.text();
      const loc = res.headers.get('Location');
      whipResRef.current = loc;
      setWhipRes(loc);
      setSfuNode(res.headers.get('X-SFU-Node'));
      await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });

      setPubState('published');
      setPhase('live');
      notify('Stream published', 'success');
      startStatsPolling();
    } catch (e) {
      const msg = (e as Error).message || String(e);
      setPubState('publish-error');
      setPhase('error');
      showError(msg, [{ label: 'Dismiss', onClick: clearError }]);
      notify(msg, 'error', { title: 'Publish failed' });
      teardown();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedArn, localParticipantId, notify, showError, clearError, startStatsPolling, teardown, stop, videoRef]);

  const togglePause = useCallback(() => {
    const stream = streamRef.current;
    if (!stream) return;
    const next = !pausedRef.current;
    pausedRef.current = next;
    setPaused(next);
    for (const t of stream.getTracks()) {
      if (t.kind === 'audio') t.enabled = audioRef.current && !next;
      else                    t.enabled = !next;
    }
    notify(next ? 'Stream paused' : 'Stream resumed', 'info');
  }, [notify]);

  const swapSource = useCallback(async () => {
    const pc = pcRef.current;
    if (!pc) return;
    const newStream = await captureMedia(selectedSourceKind(sourceRef.current, audioRef.current));
    const newVideo = newStream.getVideoTracks()[0] || null;
    const newAudio = newStream.getAudioTracks()[0] || null;

    const senders = pc.getSenders();
    const vs = senders.find(s => s.track?.kind === 'video');
    if (vs && newVideo) {
      streamRef.current?.getVideoTracks().forEach(t => t.stop());
      await vs.replaceTrack(newVideo);
    }
    const as = senders.find(s => s.track?.kind === 'audio');
    if (as && newAudio) {
      streamRef.current?.getAudioTracks().forEach(t => t.stop());
      await as.replaceTrack(newAudio);
    }
    streamRef.current = newStream;
    if (videoRef.current) videoRef.current.srcObject = newStream;
    setTrackInfo(newStream.getTracks().map(t => `${t.kind}:${t.label || '(unlabeled)'}`).join(', ') || '(none)');
    setHasVideo(newStream.getVideoTracks().length > 0);
    setHasAudio(newStream.getAudioTracks().length > 0);
  }, [videoRef]);

  // Source toggle: cam ↔ screen. If publishing, hot-swap; otherwise just flip.
  const setSource = useCallback(async (next: Source) => {
    if (sourceRef.current === next) return;
    const prev = sourceRef.current;
    sourceRef.current = next;
    setSourceState(next);
    if (pcRef.current && pcRef.current.connectionState === 'connected') {
      try {
        await swapSource();
        notify('Source switched', 'success');
      } catch (e) {
        notify('Source switch failed: ' + ((e as Error).message || String(e)), 'error');
        sourceRef.current = prev;
        setSourceState(prev);
      }
    }
  }, [swapSource, notify]);

  // Audio toggle. Live updates `track.enabled`.
  const setAudio = useCallback((next: boolean) => {
    audioRef.current = next;
    setAudioState(next);
    const s = streamRef.current;
    if (s) {
      for (const t of s.getAudioTracks()) t.enabled = next && !pausedRef.current;
    }
  }, []);

  // Page lifecycle: tear down on unmount / unload.
  useEffect(() => {
    const onUnload = () => { try { teardown(); } catch { /* ignore */ } };
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
      teardown();
    };
  }, [teardown]);

  // Keyboard: P toggles pause/resume when publishing (and not in an input).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase() || '';
      if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
      if (e.key === 'p' && publishing) { e.preventDefault(); togglePause(); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [publishing, togglePause]);

  const badgeText = useMemo(() => {
    switch (phase) {
      case 'idle':       return 'idle';
      case 'connecting': return 'connecting…';
      case 'live':       return bitrateLabel ? `● live · ${bitrateLabel}` : '● live';
      case 'error':      return 'error';
    }
  }, [phase, bitrateLabel]);

  const state: PublisherState = {
    phase, publishing, paused, source, audio,
    iceState, connState, pubState,
    stats, whipResource, sfuNode, trackInfo, hasVideo, hasAudio,
    badgeText,
  };

  return {
    state,
    captureAndStart,
    stop,
    togglePause,
    setSource,
    setAudio,
  };
}

function waitForIceGather(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => { pc.removeEventListener('icegatheringstatechange', onChange); resolve(); };
    const onChange = () => { if (pc.iceGatheringState === 'complete') done(); };
    pc.addEventListener('icegatheringstatechange', onChange);
    window.setTimeout(done, timeoutMs);
  });
}
