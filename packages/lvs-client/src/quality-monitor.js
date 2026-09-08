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
 * And one state that is NOT a quality tier:
 *
 *   stalled:   media has stopped arriving entirely
 *
 * That distinction is the point. The four tiers above are computed from
 * RATES — loss, jitter, rtt — and when packets stop arriving altogether those
 * rates do not get worse, they FREEZE at whatever they last were. A transport
 * that dies mid-broadcast therefore keeps reporting `excellent`, and the older
 * version of this file made it worse by returning early whenever stats were
 * unusable, holding the last tier indefinitely. Both paths told a broadcaster
 * their stream was healthy while nothing was flowing.
 *
 * `stalled` is decided by whether the cumulative counters ADVANCE between
 * polls, which is the only question that distinguishes "fine" from "stopped".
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

/** @typedef {'excellent'|'good'|'fair'|'poor'|'stalled'} QualityTier */

/**
 * How many consecutive polls with no counter movement before we call it.
 *
 * Two, not one: a single poll can legitimately land between packets on a
 * low-bitrate audio-only stream, and crying "stalled" at the first quiet
 * interval is how a warning stops being believed. At the default 2s interval
 * that is a ~4s verdict, which is well inside the time a person takes to
 * notice their own video has frozen.
 */
const STALL_POLLS = 2;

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

  // The cumulative counters come out too. They are not quality — they are how
  // the monitor tells "healthy" from "stopped", which no rate can answer.
  const bytesReceived = typeof inbound.bytesReceived === 'number' ? inbound.bytesReceived : 0;

  return { packetLossRate, jitter, rtt, packetsReceived: received, bytesReceived };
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
    this._lastCounters = null; // { packetsReceived, bytesReceived }
    this._stillPolls = 0;      // consecutive polls with no counter movement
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
      // A throwing getStats used to `return` and leave the last tier standing.
      // On a connection that has gone away that is a lie held indefinitely, so
      // it now counts toward a stall like any other poll that learned nothing.
      this._noteStill();
      this._emitIfChanged('stalled', this._lastRaw || ZERO_STATS);
      return;
    }

    const raw = extractQualityStats(statsReport);
    if (!raw) {
      // Same reasoning: no usable inbound report is not evidence of health.
      this._noteStill();
      if (this._stillPolls >= STALL_POLLS) {
        this._emitIfChanged('stalled', this._lastRaw || ZERO_STATS);
      }
      return;
    }
    this._lastRaw = raw;

    // Stall beats every quality tier. A frozen `excellent` is the failure this
    // whole branch exists to prevent.
    if (this._advanced(raw)) {
      this._stillPolls = 0;
    } else {
      this._noteStill();
      if (this._stillPolls >= STALL_POLLS) {
        this._emitIfChanged('stalled', raw);
        return;
      }
      // Under the threshold: say nothing rather than downgrade on one quiet
      // interval. The previous tier stands, which is correct HERE because we
      // have fresh stats saying so.
      return;
    }

    const tier = computeQualityTier(raw);

    this._emitIfChanged(tier, raw);
  }

  /** Have the cumulative counters moved since the previous poll? */
  _advanced(raw) {
    const prev = this._lastCounters;
    this._lastCounters = {
      packetsReceived: raw.packetsReceived,
      bytesReceived: raw.bytesReceived,
    };
    // The first poll has nothing to compare against, and "no history" is not
    // evidence of a stall.
    if (!prev) return true;
    return raw.packetsReceived > prev.packetsReceived
      || raw.bytesReceived > prev.bytesReceived;
  }

  _noteStill() {
    this._stillPolls += 1;
  }

  /** Fire only on a transition, exactly as before. */
  _emitIfChanged(tier, raw) {
    if (tier === this._lastTier) return;
    this._lastTier = tier;
    try {
      this._onChange(tier, raw);
    } catch (_e) {
      /* swallow — match audio-level timer semantics */
    }
  }
}

const ZERO_STATS = { packetLossRate: 0, jitter: 0, rtt: 0, packetsReceived: 0, bytesReceived: 0 };
