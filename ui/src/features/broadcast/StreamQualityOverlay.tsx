import { useState } from 'react';
import { useStreamMetrics } from './useStreamMetrics';

interface StreamQualityOverlayProps {
  peerConnection: RTCPeerConnection | null;
}

function healthColor(score: number): string {
  if (score >= 75) return '#4caf50';
  if (score >= 40) return '#ff9800';
  return '#f44336';
}

function healthLabel(score: number): string {
  if (score >= 75) return 'Good';
  if (score >= 40) return 'Fair';
  return 'Poor';
}

function fmtBitrate(bps: number): string {
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  if (bps >= 1_000) return `${Math.round(bps / 1_000)} kbps`;
  return `${bps} bps`;
}

export function StreamQualityOverlay({ peerConnection }: StreamQualityOverlayProps) {
  const [visible, setVisible] = useState(true);
  const metrics = useStreamMetrics(peerConnection);

  if (!metrics) return null;

  const color = healthColor(metrics.healthScore);

  return (
    <div className="stream-quality-overlay">
      <button
        className="sqo-toggle"
        onClick={() => setVisible(v => !v)}
        title="Toggle stream quality"
        aria-label="Toggle stream quality overlay"
      >
        <span className="sqo-dot" style={{ background: color }} />
        <span className="sqo-score">{metrics.healthScore}</span>
      </button>

      {visible && (
        <div className="sqo-panel" role="status" aria-live="polite">
          <div className="sqo-row">
            <span className="sqo-label">Health</span>
            <span className="sqo-val" style={{ color }}>{healthLabel(metrics.healthScore)}</span>
          </div>
          <div className="sqo-row">
            <span className="sqo-label">Bitrate</span>
            <span className="sqo-val">{fmtBitrate(metrics.bitrateBps)}</span>
          </div>
          <div className="sqo-row">
            <span className="sqo-label">FPS</span>
            <span className="sqo-val">{metrics.fps}</span>
          </div>
          <div className="sqo-row">
            <span className="sqo-label">RTT</span>
            <span className="sqo-val">{metrics.rttMs} ms</span>
          </div>
          <div className="sqo-row">
            <span className="sqo-label">Loss</span>
            <span className="sqo-val">{metrics.packetLossPct}%</span>
          </div>
        </div>
      )}
    </div>
  );
}
