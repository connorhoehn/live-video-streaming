import { useCallback, useEffect, useRef, useState } from 'react';

export interface StreamMetrics {
  bitrateBps: number;
  fps: number;
  rttMs: number;
  packetLossPct: number;
  healthScore: number; // 0-100 composite
}

const POLL_MS = 1000;

function calcHealth(m: StreamMetrics): number {
  // Loss penalty: 0% loss = 100, 5%+ = 0 (linear)
  const lossPenalty = Math.max(0, 1 - m.packetLossPct / 5);
  // RTT penalty: 0ms = 1.0, 500ms+ = 0 (linear)
  const rttPenalty = Math.max(0, 1 - m.rttMs / 500);
  // Bitrate penalty: <100kbps = 0, 1Mbps+ = 1 (linear)
  const bitratePenalty = Math.min(1, m.bitrateBps / 1_000_000);
  const raw = (lossPenalty * 0.5 + rttPenalty * 0.3 + bitratePenalty * 0.2) * 100;
  return Math.round(Math.max(0, Math.min(100, raw)));
}

export function useStreamMetrics(peerConnection: RTCPeerConnection | null) {
  const [metrics, setMetrics] = useState<StreamMetrics | null>(null);
  const prevBytesRef = useRef(0);
  const prevTimeRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const poll = useCallback(async () => {
    if (!peerConnection) return;
    try {
      const stats = await peerConnection.getStats();
      let bytesSent = 0;
      let fps = 0;
      let rttMs = 0;
      let packetsLost = 0;
      let packetsSent = 0;

      stats.forEach(report => {
        if (report.type === 'outbound-rtp') {
          bytesSent += report.bytesSent || 0;
          fps = report.framesPerSecond || fps;
          packetsLost += report.packetsLost || 0;
          packetsSent += report.packetsSent || 0;
        }
        if (report.type === 'remote-inbound-rtp') {
          rttMs = Math.round((report.roundTripTime || 0) * 1000);
        }
        if (report.type === 'candidate-pair' && report.state === 'succeeded') {
          if (report.currentRoundTripTime) {
            rttMs = Math.round(report.currentRoundTripTime * 1000);
          }
        }
      });

      const now = Date.now();
      const dt = (now - prevTimeRef.current) / 1000;
      const bitrateBps = dt > 0 ? Math.round((bytesSent - prevBytesRef.current) * 8 / dt) : 0;
      prevBytesRef.current = bytesSent;
      prevTimeRef.current = now;

      const packetLossPct = packetsSent > 0 ? (packetsLost / (packetsSent + packetsLost)) * 100 : 0;

      const m: StreamMetrics = {
        bitrateBps: Math.max(0, bitrateBps),
        fps: Math.round(fps),
        rttMs,
        packetLossPct: Math.round(packetLossPct * 10) / 10,
        healthScore: 0,
      };
      m.healthScore = calcHealth(m);
      setMetrics(m);
    } catch { /* pc closed */ }
  }, [peerConnection]);

  useEffect(() => {
    if (!peerConnection) { setMetrics(null); return; }
    prevTimeRef.current = Date.now();
    timerRef.current = setInterval(poll, POLL_MS);
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [peerConnection, poll]);

  return metrics;
}
