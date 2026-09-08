// rtcStats — normalized per-poll RTC readings for the thin publisher and
// subscriber wrappers.
//
// These hooks used to declare their stats as
//
//   const [stats] = useState({ bitrateBps: null, lossPct: 0, fps: null, netq: 'good' })
//
// — a useState whose setter was never destructured. `netq` was therefore
// permanently 'good' and `classifyNetQ` (which CAN return 'dead') was never
// called by anything. A reading that is structurally incapable of reporting
// trouble is worse than no reading: a consumer that renders it shows a green
// light on a dead transport.
//
// The rates below are DERIVED FROM DELTAS, not read off the report, because
// the cumulative fields (`bytesSent`, `packetsSent`) only ever grow. That
// same delta is what answers the one question rates cannot: whether anything
// is moving at all. `hasRecentPackets` is that answer, and it is what lets
// `classifyNetQ` reach 'dead'.

/**
 * A single normalized sample. `null` for a rate means "not enough history
 * yet" — the first poll has no previous sample to difference against.
 *
 * @typedef {object} RtcStatsSample
 * @property {number|null} bitrateBps
 * @property {number} lossPct            0–100.
 * @property {number|null} fps
 * @property {boolean} hasRecentPackets  Did the packet counter advance?
 * @property {number} packetsTotal       Cumulative counter (sent or received).
 * @property {number} bytesTotal         Cumulative counter (sent or received).
 * @property {number} at                 Date.now() of this sample.
 */

/** @type {RtcStatsSample} */
export const EMPTY_SAMPLE = {
  bitrateBps: null,
  lossPct: 0,
  fps: null,
  hasRecentPackets: false,
  packetsTotal: 0,
  bytesTotal: 0,
  at: 0,
};

/**
 * Reduce an RTCStatsReport to one direction's numbers.
 *
 * @param {RTCStatsReport|null} report
 * @param {'outbound'|'inbound'} direction
 * @returns {{ packetsTotal:number, bytesTotal:number, packetsLost:number, framesPerSecond:number|null }|null}
 *   Null when the report carries no RTP stream in that direction.
 */
export function reduceRtpReport(report, direction) {
  if (!report || typeof report.forEach !== 'function') return null;
  const wantType = direction === 'outbound' ? 'outbound-rtp' : 'inbound-rtp';
  const byKind = { video: null, audio: null };
  const remoteInbound = new Map();

  report.forEach((r) => {
    if (!r || !r.type) return;
    const kind = r.kind || r.mediaType;
    if (r.type === wantType) {
      if (kind === 'video' && !byKind.video) byKind.video = r;
      else if (kind === 'audio' && !byKind.audio) byKind.audio = r;
    }
    if (r.type === 'remote-inbound-rtp') {
      if (r.id) remoteInbound.set(r.id, r);
      if (r.ssrc != null) remoteInbound.set(String(r.ssrc), r);
    }
  });

  const rtp = byKind.video || byKind.audio;
  if (!rtp) return null;

  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : 0);

  if (direction === 'outbound') {
    // A publisher has no local view of its own loss; the receiver's report
    // is the only source.
    const remote = (rtp.remoteId && remoteInbound.get(rtp.remoteId))
      || (rtp.ssrc != null && remoteInbound.get(String(rtp.ssrc)))
      || null;
    return {
      packetsTotal: num(rtp.packetsSent),
      bytesTotal: num(rtp.bytesSent),
      packetsLost: remote ? num(remote.packetsLost) : 0,
      framesPerSecond: typeof rtp.framesPerSecond === 'number' ? rtp.framesPerSecond : null,
    };
  }
  return {
    packetsTotal: num(rtp.packetsReceived),
    bytesTotal: num(rtp.bytesReceived),
    packetsLost: num(rtp.packetsLost),
    framesPerSecond: typeof rtp.framesPerSecond === 'number' ? rtp.framesPerSecond : null,
  };
}

/**
 * Turn a raw reduction plus the previous sample into a normalized sample.
 *
 * Pure, so the delta arithmetic — the part that decides whether a transport
 * is alive — is unit-testable without a browser or a React tree.
 *
 * @param {ReturnType<typeof reduceRtpReport>} raw
 * @param {RtcStatsSample|null} prev
 * @param {number} now  Date.now() equivalent.
 * @returns {RtcStatsSample}
 */
export function toSample(raw, prev, now) {
  if (!raw) {
    // No RTP stream in this direction at all. That is not health: report it
    // as a stopped counter so `hasRecentPackets` goes false and netq can
    // reach 'dead'.
    return {
      ...EMPTY_SAMPLE,
      lossPct: prev ? prev.lossPct : 0,
      packetsTotal: prev ? prev.packetsTotal : 0,
      bytesTotal: prev ? prev.bytesTotal : 0,
      at: now,
    };
  }
  const total = raw.packetsTotal + raw.packetsLost;
  const lossPct = total > 0 ? (raw.packetsLost / total) * 100 : 0;

  let bitrateBps = null;
  if (prev && prev.at > 0 && now > prev.at) {
    const seconds = (now - prev.at) / 1000;
    const deltaBytes = raw.bytesTotal - prev.bytesTotal;
    if (deltaBytes >= 0 && seconds > 0) bitrateBps = Math.round((deltaBytes * 8) / seconds);
  }

  return {
    bitrateBps,
    lossPct,
    fps: raw.framesPerSecond,
    // The first sample has no history; "no history" is not evidence of a
    // stall, so it counts as moving. Every sample after that is a real
    // comparison.
    hasRecentPackets: prev ? raw.packetsTotal > prev.packetsTotal : true,
    packetsTotal: raw.packetsTotal,
    bytesTotal: raw.bytesTotal,
    at: now,
  };
}
