'use strict';

const log = require('../log').child({ subsystem: 'stream-health' });

const DEFAULTS = {
  // Channel ingest bitrate this far below its rolling peak is degraded.
  bitrateDropPct: 30,
  // Packet loss over one check interval, across the channel's publisher
  // producers, at or above this percentage is degraded...
  packetLossPct: 5,
  // ...once the interval saw at least this many packets (expected =
  // received + lost), so a near-idle audio track cannot trip it.
  minPacketsForLoss: 50,
  checkIntervalMs: 5000,
};

/**
 * StreamHealthMonitor — watches QoE data per-channel and emits
 * stream.health.degraded / stream.health.recovered events through
 * the WebhookDispatcher when thresholds are crossed, and records each
 * transition on the channel's open stream session (StreamSessionTracker
 * recordHealthChange), so a session's event history shows it.
 *
 * IVS equivalent: "IVS Stream Health Change" EventBridge events.
 *
 * Checks: ingest bitrate drop against the channel's rolling peak, and packet
 * loss over the last interval. Nothing frame-based: mediasoup forwards RTP
 * without decoding it and an inbound stream's getStats() has no frame
 * counters, so frame rate and keyframe interval are unknown to the SFU. The
 * webhook payloads keep `fps` and `keyframeGapSec` (the published event
 * contract requires them); they are always null.
 */
class StreamHealthMonitor {
  constructor({ webhookDispatcher, qoeCollector, streamSessions = null, opts = {} }) {
    this.webhookDispatcher = webhookDispatcher;
    this.qoeCollector = qoeCollector;
    this.streamSessions = streamSessions;
    this.thresholds = { ...DEFAULTS, ...opts };
    this._timer = null;
    // channelArn -> { degraded, reasons, baselineBitrate,
    //                 counters: Map<producerId, { received, lost }> }
    this._state = new Map();
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => this._check(), this.thresholds.checkIntervalMs);
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  _check() {
    if (!this.qoeCollector) return;
    const streams = this.qoeCollector.getStreamStats();

    // Group producers by roomId (which is the channel ARN)
    const channels = new Map();
    for (const s of streams) {
      if (s.role !== 'producer' || !s.roomId) continue;
      if (!channels.has(s.roomId)) channels.set(s.roomId, []);
      channels.get(s.roomId).push(s);
    }

    for (const [arn, producers] of channels) {
      const reasons = [];
      let totalBitrate = 0;
      for (const p of producers) totalBitrate += p.bitrate || 0;

      let state = this._state.get(arn);
      if (!state) {
        state = { degraded: false, reasons: [], baselineBitrate: totalBitrate, counters: new Map() };
        this._state.set(arn, state);
      }

      // Update baseline (rolling max)
      if (totalBitrate > state.baselineBitrate) {
        state.baselineBitrate = totalBitrate;
      }

      if (state.baselineBitrate > 0) {
        const dropPct = ((state.baselineBitrate - totalBitrate) / state.baselineBitrate) * 100;
        if (dropPct >= this.thresholds.bitrateDropPct) {
          reasons.push(`bitrate_drop_${Math.round(dropPct)}pct`);
        }
      }

      const lossPct = this._intervalLossPct(state, producers);
      if (lossPct !== null && lossPct >= this.thresholds.packetLossPct) {
        reasons.push(`packet_loss_${Math.round(lossPct)}pct`);
      }

      const nowDegraded = reasons.length > 0;

      if (nowDegraded && !state.degraded) {
        state.degraded = true;
        state.reasons = reasons;
        if (this.webhookDispatcher) {
          this.webhookDispatcher.emit(arn, 'stream.health.degraded', {
            reasons,
            bitrateBps: totalBitrate,
            fps: null,
            keyframeGapSec: null,
          }).catch(() => {});
        }
        this._recordOnSession(arn, { state: 'degraded', reasons, bitrateBps: totalBitrate, packetLossPct: lossPct });
        log.warn({ arn, reasons }, 'stream health degraded');
      } else if (!nowDegraded && state.degraded) {
        state.degraded = false;
        state.reasons = [];
        if (this.webhookDispatcher) {
          this.webhookDispatcher.emit(arn, 'stream.health.recovered', {
            bitrateBps: totalBitrate,
            fps: null,
          }).catch(() => {});
        }
        this._recordOnSession(arn, { state: 'recovered', bitrateBps: totalBitrate, packetLossPct: lossPct });
        log.info({ arn }, 'stream health recovered');
      }
    }

    // Clean up state for channels no longer active
    for (const arn of this._state.keys()) {
      if (!channels.has(arn)) this._state.delete(arn);
    }
  }

  /**
   * Packet loss (%) across the channel's producers since the previous check,
   * from the cumulative received / lost counters QoeCollector reports. Null
   * on a producer's first sample or when too few packets were expected.
   */
  _intervalLossPct(state, producers) {
    let received = 0;
    let lost = 0;
    const next = new Map();
    for (const p of producers) {
      const cur = { received: Number(p.packetCount) || 0, lost: Number(p.packetsLost) || 0 };
      if (p.id != null) next.set(p.id, cur);
      const prev = p.id != null && state.counters ? state.counters.get(p.id) : null;
      if (!prev) continue;
      received += Math.max(0, cur.received - prev.received);
      lost += Math.max(0, cur.lost - prev.lost);
    }
    state.counters = next;
    const expected = received + lost;
    if (expected < this.thresholds.minPacketsForLoss || expected === 0) return null;
    return (lost / expected) * 100;
  }

  _recordOnSession(arn, change) {
    if (!this.streamSessions || typeof this.streamSessions.recordHealthChange !== 'function') return;
    try {
      this.streamSessions.recordHealthChange(arn, change);
    } catch (err) {
      log.warn({ arn, err: err && err.message }, 'recording a health change on the stream session failed');
    }
  }
}

module.exports = StreamHealthMonitor;
module.exports.DEFAULTS = DEFAULTS;
