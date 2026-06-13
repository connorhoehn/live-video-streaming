/**
 * ConnectionQualityMonitor — polls RTCPeerConnection.getStats() on a
 * configurable interval and emits a `connectionQualityChanged` callback
 * whenever the computed quality tier transitions.
 *
 * Tier thresholds (all three conditions must hold for a tier; the highest
 * tier whose conditions are satisfied wins):
 *
 *   excellent: packetLossRate < 1%  AND jitter < 30ms  AND rtt < 150ms
 *   good:      packetLossRate < 3%  AND jitter < 60ms  AND rtt < 300ms
 *   fair:      packetLossRate < 8%  AND jitter < 100ms AND rtt < 500ms
 *   poor:      anything worse
 *
 * RTT is sourced from `RTCRemoteInboundRtpStreamStats.roundTripTime`
 * (seconds → ms). Jitter is sourced from `RTCInboundRtpStreamStats.jitter`
 * (seconds → ms). Packet loss is derived from `RTCInboundRtpStreamStats`
 * packetsLost / (packetsLost + packetsReceived).
 *
 * A single video inbound stream is used when available; audio is the
 * fallback. If no usable stats are available the tier stays at its last
 * known value (or 'unknown' on the first poll).
 */

/** @typedef {'excellent'|'good'|'fair'|'poor'} QualityTier */

const TIERS = /** @type {const} */ (['excellent', 'good', 'fair', 'poor']);

const THRESHOLDS = {
  excellent: { lossRate: 0.01, jitterMs: 30, rttMs: 150 },
  good:      { lossRate: 0.03, jitterMs: 60, rttMs: 300 },
  fair:      { lossRate: 0.08, jitterMs: 100, rttMs: 500 },
  // 'poor' is the catch-all — no threshold object needed.
};

/**
 * Compute the quality tier from raw stats values.
 *
 * @param {{ packetLossRate: number, jitter: number, rtt: number }} stats
 *   All three are in the final display units (loss = fraction 0–1,
 *   jitter = ms, rtt = ms).
 * @returns {QualityTier}
 */
export function computeQualityTier(stats) {
  const { packetLossRate, jitter, rtt } = stats;
  for (const tier of ['excellent', 'good', 'fair']) {
    const t = THRESHOLDS[tier];
    if (packetLossRate < t.lossRate && jitter < t.jitterMs && rtt < t.rttMs) {
      return /** @type {QualityTier} */ (tier);
    }
  }
  return 'poor';
}

/**
 * Extract the most relevant inbound RTP stats from an RTCStatsReport.
 *
 * Prefers video over audio (video quality more accurately reflects congestion
 * for video-first sessions). Looks for a matching `remote-inbound-rtp`
 * report to source RTT.
 *
 * @param {RTCStatsReport} statsReport
 * @returns {{ packetLossRate: number, jitter: number, rtt: number } | null}
 *   Null when no usable inbound stream is found.
 */
export function extractQualityStats(statsReport) {
  if (!statsReport || typeof statsReport.forEach !== 'function') return null;

  // Collect all inbound-rtp reports and remote-inbound-rtp reports.
  const inboundByKind = { video: null, audio: null };
  const remoteInboundById = new Map();

  statsReport.forEach((report) => {
    if (!report || !report.type) return;
    if (report.type === 'inbound-rtp') {
      const kind = report.kind || report.mediaType;
      if (kind === 'video' && !inboundByKind.video) inboundByKind.video = report;
      else if (kind === 'audio' && !inboundByKind.audio) inboundByKind.audio = report;
    }
    if (report.type === 'remote-inbound-rtp') {
      remoteInboundById.set(report.id, report);
      // Many browsers key remote-inbound-rtp by ssrc, not by the local id;
      // also index by ssrc for cross-reference.
      if (report.ssrc != null) remoteInboundById.set(String(report.ssrc), report);
    }
  });

  const inbound = inboundByKind.video || inboundByKind.audio;
  if (!inbound) return null;

  // Packet loss rate: packetsLost / total (clamped to [0, 1]).
  const lost = typeof inbound.packetsLost === 'number' ? Math.max(0, inbound.packetsLost) : 0;
  const received = typeof inbound.packetsReceived === 'number' ? Math.max(0, inbound.packetsReceived) : 0;
  const total = lost + received;
  const packetLossRate = total > 0 ? lost / total : 0;

  // Jitter: inbound-rtp.jitter is in seconds per spec; convert to ms.
  const jitter = typeof inbound.jitter === 'number' ? inbound.jitter * 1000 : 0;

  // RTT: look for a matching remote-inbound-rtp by ssrc or by the local
  // report's `remoteId` field (Chrome/Firefox both populate at least one).
  let rtt = 0;
  const remoteReport = (inbound.remoteId && remoteInboundById.get(inbound.remoteId))
    || (inbound.ssrc != null && remoteInboundById.get(String(inbound.ssrc)))
    || null;
  if (remoteReport && typeof remoteReport.roundTripTime === 'number') {
    // roundTripTime in remote-inbound-rtp is in seconds; convert to ms.
    rtt = remoteReport.roundTripTime * 1000;
  }

  return { packetLossRate, jitter, rtt };
}

export class ConnectionQualityMonitor {
  /**
   * @param {object} opts
   * @param {RTCPeerConnection} opts.pc  The PeerConnection to poll.
   * @param {(quality: QualityTier, stats: {packetLossRate:number, jitter:number, rtt:number}) => void} opts.onChange
   *   Called only when the tier transitions (not on every poll).
   * @param {number} [opts.intervalMs=2000]  Poll interval in milliseconds.
   */
  constructor(opts) {
    if (!opts || !opts.pc) throw new Error('ConnectionQualityMonitor: opts.pc is required');
    if (typeof opts.onChange !== 'function') throw new Error('ConnectionQualityMonitor: opts.onChange must be a function');

    this._pc = opts.pc;
    this._onChange = opts.onChange;
    this._intervalMs = typeof opts.intervalMs === 'number' && opts.intervalMs > 0
      ? opts.intervalMs
      : 2000;

    this._timer = null;
    this._lastTier = null; // null = no poll yet
  }

  /** Start the polling loop. Idempotent — safe to call multiple times. */
  start() {
    if (this._timer !== null) return;
    this._timer = setInterval(() => this._poll(), this._intervalMs);
  }

  /**
   * Stop the polling loop and release the interval handle. Safe to call
   * before start() or after a previous stop().
   */
  stop() {
    if (this._timer !== null) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  /** @returns {QualityTier|null} The last computed tier, or null before the first poll. */
  get currentTier() { return this._lastTier; }

  // ---------------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------------

  async _poll() {
    const pc = this._pc;
    if (!pc || typeof pc.getStats !== 'function') return;

    let statsReport;
    try {
      statsReport = await pc.getStats();
    } catch (_e) {
      return;
    }

    const raw = extractQualityStats(statsReport);
    if (!raw) return;

    const tier = computeQualityTier(raw);

    // Only fire the callback when the tier transitions (not on every poll).
    if (tier === this._lastTier) return;
    this._lastTier = tier;

    try {
      this._onChange(tier, raw);
    } catch (_e) {
      /* swallow — match audio-level timer semantics */
    }
  }
}
