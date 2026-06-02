// SDP / RTC pure helpers. Re-exports lvs-client's waitForIceGather where
// equivalent; adds the local formatBitrate / classifyNetQ that
// realtime-modules consumers may import.

export { waitForIceGather } from '@connorhoehn/lvs-client';

export function formatBitrate(bps) {
  if (!bps || bps <= 0) return '—';
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  if (bps >= 1_000) return `${Math.round(bps / 1_000)} kbps`;
  return `${Math.round(bps)} bps`;
}

/**
 * Network quality classification from packet-loss percentage (0-100).
 * Thresholds match the realtime-modules demo's `netq` semantics.
 */
export function classifyNetQ(lossPct, hasRecentPackets) {
  if (!hasRecentPackets) return 'dead';
  if (lossPct < 2) return 'good';
  if (lossPct < 5) return 'medium';
  return 'poor';
}
