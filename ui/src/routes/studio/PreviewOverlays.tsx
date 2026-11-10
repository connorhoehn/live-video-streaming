import { NetworkQualityBadge, VideoOverlayChip } from '@connorhoehn/ui-components/video';
import type { StatsSnapshot } from '../../hooks/useStudioPublisher';

// Overlay contents for the Studio's camera preview, placed in VideoSurface
// corner slots: the publish stats readout (press it for the raw counters) and
// the network-quality badge.

// `dead` here means the connection is up but no media bytes are flowing, so
// the badge says "No data" rather than its default "No Connection".
const NETQ_LABELS: Record<NonNullable<StatsSnapshot['netq']>, string> = {
  good: 'Good',
  medium: 'Fair',
  poor: 'Poor',
  dead: 'No data',
};

export function PreviewStats({ stats, paused }: { stats: StatsSnapshot; paused: boolean }) {
  const fpsLabel = stats.fps != null ? ` · ${Math.round(stats.fps)} fps` : '';
  return (
    <>
      <VideoOverlayChip
        mono
        title="Press for packet counters"
        details={`bytes: ${stats.bytes.toLocaleString()} · packets: ${stats.packets.toLocaleString()} · lost: ${stats.lost}`}
      >
        {stats.bitrateLabel}{fpsLabel} · loss {stats.lossPct.toFixed(1)}%
      </VideoOverlayChip>
      {paused && <VideoOverlayChip tone="warning" live>Paused</VideoOverlayChip>}
    </>
  );
}

export function PreviewNetworkBadge({ netq }: { netq: NonNullable<StatsSnapshot['netq']> }) {
  return <NetworkQualityBadge quality={netq} label={NETQ_LABELS[netq]} />;
}
