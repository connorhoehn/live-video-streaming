// Overlays drawn on top of the preview <video>: tap-to-expand stats panel
// (bitrate / fps / loss + raw counters) and a network-quality pill.

import { useState } from 'react';
import type { StatsSnapshot } from '../../hooks/useStudioPublisher';

interface Props {
  stats: StatsSnapshot | null;
  paused: boolean;
}

export function PreviewOverlays({ stats, paused }: Props) {
  const [expanded, setExpanded] = useState(false);
  if (!stats) return null;

  const fpsLabel  = stats.fps != null ? ` · ${Math.round(stats.fps)} fps` : '';
  const lossLabel = ` · loss ${stats.lossPct.toFixed(1)}%`;
  const netqLabelMap: Record<NonNullable<StatsSnapshot['netq']>, string> = {
    good: 'good', medium: 'fair', poor: 'poor', dead: 'no data',
  };

  return (
    <>
      <div
        className={`video-overlay${expanded ? ' expanded' : ''}`}
        title="Tap to expand"
        onClick={() => setExpanded(v => !v)}
      >
        <span>{stats.bitrateLabel}{fpsLabel}{lossLabel}</span>
        {paused && <span className="pause-badge">PAUSED</span>}
        <div className="extra">
          bytes: {stats.bytes.toLocaleString()} · packets: {stats.packets.toLocaleString()} · lost: {stats.lost}
        </div>
      </div>
      {stats.netq && (
        <div className={`netq-overlay netq ${stats.netq}`}>
          <span className="netq-bars"><span /><span /><span /><span /></span>
          <span>{netqLabelMap[stats.netq]}</span>
        </div>
      )}
    </>
  );
}
