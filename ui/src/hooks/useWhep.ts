// useWhep — encapsulates the WHEP viewer lifecycle (RTCPeerConnection,
// SDP exchange, stats polling, teardown). Mirrors public/admin/watch.html
// feature-for-feature so the React port behaves identically.

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { whepPublish, whepTeardown } from '../lib/api';
import { pickEndpoint } from '../lib/endpoints';

export type WhepPhase = 'idle' | 'connecting' | 'live' | 'failed' | 'reconnecting';
export type LogLevel = 'info' | 'ok' | 'warn' | 'err';

export interface LogEntry {
  ts: number;
  level: LogLevel;
  msg: string;
}

export interface WhepStats {
  bitrate: string;
  fps: number | null;
  bytes: number;
  packetsLost: number;
  dtlsState: string;
}

export interface WhepConnectionState {
  ice: RTCIceConnectionState;
  conn: RTCPeerConnectionState;
}

export interface WhepPodInfo {
  nodeId: string | null;
  url: string | null;
}

export interface UseWhepOptions {
  onTrack?: (track: MediaStreamTrack) => void;
  debug?: boolean;
}

export interface UseWhepResult {
  phase: WhepPhase;
  error: string | null;
  log: LogEntry[];
  stats: WhepStats;
  connState: WhepConnectionState;
  pod: WhepPodInfo;
  sfuNode: string | null;
  start: (arn: string) => Promise<void>;
  stop: () => Promise<void>;
  videoRef: React.RefObject<HTMLVideoElement | null>;
}

const INITIAL_STATS: WhepStats = {
  bitrate: '—', fps: null, bytes: 0, packetsLost: 0, dtlsState: 'new',
};

const INITIAL_CONN: WhepConnectionState = { ice: 'new', conn: 'new' };

const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 30000];
const MAX_RECONNECT_ATTEMPTS = 5;

export function useWhep(opts: UseWhepOptions = {}): UseWhepResult {
  const [phase, setPhase] = useState<WhepPhase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [stats, setStats] = useState<WhepStats>(INITIAL_STATS);
  const [connState, setConnState] = useState<WhepConnectionState>(INITIAL_CONN);
  const [pod, setPod] = useState<WhepPodInfo>({ nodeId: null, url: null });
  const [sfuNode, setSfuNode] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const resourceRef = useRef<string | null>(null);
  const statsTimerRef = useRef<number | null>(null);
  const watchdogRef = useRef<number | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef(0);
  const arnRef = useRef<string | null>(null);
  const stoppedRef = useRef(false);
  const debugRef = useRef(opts.debug ?? true);
  debugRef.current = opts.debug ?? true;

  const append = useCallback((msg: string, level: LogLevel = 'info') => {
    if (!debugRef.current && level === 'info') {
      // Still emit warnings/errors to console even when debug panel is gated.
    }
    setLog(prev => [...prev, { ts: Date.now(), level, msg }]);
    if (level === 'err') console.error('[watch]', msg);
    else if (level === 'warn') console.warn('[watch]', msg);
    else console.log('[watch]', msg);
  }, []);

  const clearTimers = useCallback(() => {
    if (statsTimerRef.current != null) {
      window.clearInterval(statsTimerRef.current);
      statsTimerRef.current = null;
    }
    if (watchdogRef.current != null) {
      window.clearTimeout(watchdogRef.current);
      watchdogRef.current = null;
    }
    if (reconnectTimerRef.current != null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const stop = useCallback(async () => {
    stoppedRef.current = true;
    reconnectAttemptRef.current = 0;
    clearTimers();
    const resource = resourceRef.current;
    resourceRef.current = null;
    if (resource) await whepTeardown(resource);
    const pc = pcRef.current;
    pcRef.current = null;
    if (pc) { try { pc.close(); } catch { /* ignore */ } }
    if (videoRef.current) videoRef.current.srcObject = null;
    setStats(INITIAL_STATS);
    setConnState(INITIAL_CONN);
    setSfuNode(null);
    setPhase('idle');
    setError(null);
    append('stopped');
  }, [append, clearTimers]);

  const startStatsPolling = useCallback((pc: RTCPeerConnection) => {
    let lastBytes = 0;
    let lastTs = 0;
    statsTimerRef.current = window.setInterval(async () => {
      if (!pc || pc.connectionState === 'closed') return;
      const report = await pc.getStats();
      let bytes = 0;
      let lost = 0;
      let fps = 0;
      let dtls: string = 'new';
      report.forEach((r) => {
        if (r.type === 'inbound-rtp') {
          const inbound = r as RTCInboundRtpStreamStats;
          bytes += inbound.bytesReceived ?? 0;
          lost += inbound.packetsLost ?? 0;
          const fpsVal = (inbound as RTCInboundRtpStreamStats & { framesPerSecond?: number }).framesPerSecond;
          if (typeof fpsVal === 'number') fps = Math.max(fps, fpsVal);
        }
        if (r.type === 'transport') {
          const t = r as RTCTransportStats & { dtlsState?: string };
          if (typeof t.dtlsState === 'string') dtls = t.dtlsState;
        }
      });
      const now = performance.now();
      let bitrate = '—';
      if (lastTs > 0) {
        const dt = (now - lastTs) / 1000;
        const bps = ((bytes - lastBytes) * 8) / dt;
        bitrate = bps >= 1e6
          ? `${(bps / 1e6).toFixed(2)} Mbps`
          : `${(bps / 1e3).toFixed(0)} kbps`;
      }
      lastBytes = bytes;
      lastTs = now;
      setStats({
        bitrate,
        fps: fps > 0 ? Math.round(fps) : null,
        bytes,
        packetsLost: lost,
        dtlsState: dtls,
      });
    }, 1000);
  }, []);

  const scheduleReconnect = useCallback((arn: string) => {
    if (stoppedRef.current) return;
    const attempt = reconnectAttemptRef.current;
    if (attempt >= MAX_RECONNECT_ATTEMPTS) {
      const msg = `gave up after ${MAX_RECONNECT_ATTEMPTS} reconnect attempts`;
      append(msg, 'err');
      setError(msg);
      setPhase('failed');
      return;
    }
    const delayMs = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
    reconnectAttemptRef.current = attempt + 1;
    append(`reconnecting in ${delayMs / 1000}s (attempt ${attempt + 1}/${MAX_RECONNECT_ATTEMPTS})`, 'warn');
    reconnectTimerRef.current = window.setTimeout(() => {
      if (!stoppedRef.current) {
        // Tear down the old PC/resource before reconnecting
        const resource = resourceRef.current;
        resourceRef.current = null;
        if (resource) void whepTeardown(resource);
        const pc = pcRef.current;
        pcRef.current = null;
        if (pc) { try { pc.close(); } catch { /* ignore */ } }
        void startRef.current(arn);
      }
    }, delayMs);
  }, [append]);

  // startRef avoids stale closure in scheduleReconnect
  const startRef = useRef<(arn: string) => Promise<void>>(async () => {});

  const start = useCallback(async (arn: string) => {
    if (!arn) return;
    stoppedRef.current = false;
    arnRef.current = arn;
    clearTimers(); // cancel any watchdog/stats/reconnect timer left by a prior attempt
    // Reset attempt counter only on explicit user-initiated start (not reconnects)
    if (reconnectAttemptRef.current === 0) {
      setError(null);
    }
    setPhase('connecting');
    append(reconnectAttemptRef.current === 0 ? '=== start ===' : `=== reconnect attempt ${reconnectAttemptRef.current} ===`);

    try {
      const ice = await api.iceServers().catch((e: Error) => {
        append('fetchIceConfig failed: ' + e.message + ' — falling back to Google STUN', 'warn');
        return { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] } as Awaited<ReturnType<typeof api.iceServers>>;
      });
      append(`ICE config: ${ice.iceServers.length} servers, policy=${ice.iceTransportPolicy ?? 'all'}`);

      const pc = new RTCPeerConnection({
        iceServers: ice.iceServers,
        iceTransportPolicy: ice.iceTransportPolicy,
      });
      pcRef.current = pc;

      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.addTransceiver('audio', { direction: 'recvonly' });

      pc.addEventListener('track', ev => {
        const v = videoRef.current;
        if (v) {
          let stream = v.srcObject as MediaStream | null;
          if (!stream) {
            stream = new MediaStream();
            v.srcObject = stream;
          }
          stream.addTrack(ev.track);
        }
        append(`${ev.track.kind} track received (${ev.track.label || 'unlabeled'})`, 'ok');
        opts.onTrack?.(ev.track);
      });

      pc.addEventListener('iceconnectionstatechange', () => {
        const s = pc.iceConnectionState;
        setConnState(prev => ({ ...prev, ice: s }));
        const lvl: LogLevel = s === 'failed' || s === 'disconnected' ? 'err' : 'info';
        append(`iceConnectionState → ${s}`, lvl);
        if (s === 'failed') {
          setPhase('failed');
          setError('ICE failed');
        }
      });

      pc.addEventListener('connectionstatechange', () => {
        const s = pc.connectionState;
        setConnState(prev => ({ ...prev, conn: s }));
        const lvl: LogLevel = s === 'failed' || s === 'disconnected' ? 'err' : 'info';
        append(`connectionState → ${s}`, lvl);
        if (s === 'connected') {
          reconnectAttemptRef.current = 0; // reset on successful connect
          setPhase('live');
          if (watchdogRef.current != null) {
            window.clearTimeout(watchdogRef.current);
            watchdogRef.current = null;
          }
        }
        if (s === 'failed' || s === 'disconnected') {
          setPhase('reconnecting');
          scheduleReconnect(arn);
        }
      });

      pc.addEventListener('icecandidate', ev => {
        if (ev.candidate) {
          append(`local candidate: ${ev.candidate.type ?? '?'} ${ev.candidate.protocol ?? '?'} ${ev.candidate.address ?? ''}:${ev.candidate.port ?? ''}`);
        }
      });

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIce(pc, 3000);

      // Resolve URL via /api/endpoints (mirrors vanilla watch.html behaviour).
      const enc = encodeURIComponent(arn);
      let url = `/api/channels/${enc}/whep`;
      let nodeId: string | null = null;
      try {
        const pick = await pickEndpoint();
        if (pick) {
          nodeId = pick.nodeId;
          append(`picked pod ${pick.nodeId} (${pick.connections ?? '?'} conns, self=${!!pick.self})`);
          if (!pick.self) {
            const base = pick.url && pick.url !== window.location.origin ? pick.url : '';
            url = `${base}/api/channels/${enc}/whep`;
          }
        } else {
          append('no healthy endpoints, using same-origin', 'warn');
        }
      } catch (e) {
        append('endpoint discovery failed: ' + (e as Error).message + ' — using same-origin', 'warn');
      }
      setPod({ nodeId, url });

      const sdp = pc.localDescription?.sdp;
      if (!sdp) throw new Error('failed to generate local SDP');
      append(`POST ${url}`);
      const { answerSdp, location, sfuNode: node } = await whepPublish(url, sdp);
      resourceRef.current = location;
      setSfuNode(node);
      append(`WHEP 201 (resource=${location ?? 'none'}, node=${node ?? '?'})`, 'ok');
      await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });

      startStatsPolling(pc);

      // 20s watchdog — flag if still checking or no bytes received.
      watchdogRef.current = window.setTimeout(() => {
        const live = pcRef.current?.connectionState === 'connected';
        if (!live) {
          const m = `watchdog: still ${pcRef.current?.iceConnectionState ?? 'unknown'} after 20s`;
          append(m, 'err');
          setError(m);
          setPhase('failed');
        }
      }, 20000);
    } catch (e) {
      const msg = (e as Error).message;
      append('watch failed: ' + msg, 'err');
      setError(msg);
      setPhase('failed');
    }
  }, [append, opts, startStatsPolling, scheduleReconnect]);

  // Keep startRef current so scheduleReconnect can call it without stale closure
  useEffect(() => { startRef.current = start; }, [start]);

  // Cleanup on unmount.
  useEffect(() => {
    return () => {
      clearTimers();
      const resource = resourceRef.current;
      resourceRef.current = null;
      if (resource) { void whepTeardown(resource); }
      const pc = pcRef.current;
      pcRef.current = null;
      if (pc) { try { pc.close(); } catch { /* ignore */ } }
    };
  }, [clearTimers]);

  return { phase, error, log, stats, connState, pod, sfuNode, start, stop, videoRef };
}

function waitForIce(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise<void>(resolve => {
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') {
        pc.removeEventListener('icegatheringstatechange', onChange);
        resolve();
      }
    };
    pc.addEventListener('icegatheringstatechange', onChange);
    window.setTimeout(() => {
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    }, timeoutMs);
  });
}
