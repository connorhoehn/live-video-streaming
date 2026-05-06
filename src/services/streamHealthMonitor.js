'use strict';

const log = require('../log').child({ subsystem: 'stream-health' });

const DEFAULTS = {
  bitrateDropPct: 30,
  minFps: 20,
  maxKeyframeGapSec: 4,
  checkIntervalMs: 5000,
};

/**
 * StreamHealthMonitor — watches QoE data per-channel and emits
 * stream.health.degraded / stream.health.recovered events through
 * the WebhookDispatcher when thresholds are crossed.
 *
 * IVS equivalent: "IVS Stream Health Change" EventBridge events.
 */
class StreamHealthMonitor {
  constructor({ webhookDispatcher, qoeCollector, opts = {} }) {
    this.webhookDispatcher = webhookDispatcher;
    this.qoeCollector = qoeCollector;
    this.thresholds = { ...DEFAULTS, ...opts };
    this._timer = null;
    // channelArn -> { degraded: boolean, reasons: string[], baselineBitrate: number }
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
      let minFps = Infinity;
      let maxKeyframeGap = 0;

      for (const p of producers) {
        totalBitrate += p.bitrate || 0;
        if (p.kind === 'video') {
          if (typeof p.fps === 'number' && p.fps < minFps) minFps = p.fps;
          if (typeof p.keyframeIntervalSec === 'number' && p.keyframeIntervalSec > maxKeyframeGap) {
            maxKeyframeGap = p.keyframeIntervalSec;
          }
        }
      }

      const state = this._state.get(arn) || { degraded: false, reasons: [], baselineBitrate: totalBitrate };
      if (!this._state.has(arn)) {
        this._state.set(arn, state);
      }

      // Update baseline (rolling max)
      if (totalBitrate > state.baselineBitrate) {
        state.baselineBitrate = totalBitrate;
      }

      // Check thresholds
      if (state.baselineBitrate > 0) {
        const dropPct = ((state.baselineBitrate - totalBitrate) / state.baselineBitrate) * 100;
        if (dropPct >= this.thresholds.bitrateDropPct) {
          reasons.push(`bitrate_drop_${Math.round(dropPct)}pct`);
        }
      }
      if (minFps !== Infinity && minFps < this.thresholds.minFps) {
        reasons.push(`low_fps_${Math.round(minFps)}`);
      }
      if (maxKeyframeGap > this.thresholds.maxKeyframeGapSec) {
        reasons.push(`keyframe_gap_${maxKeyframeGap.toFixed(1)}s`);
      }

      const nowDegraded = reasons.length > 0;

      if (nowDegraded && !state.degraded) {
        state.degraded = true;
        state.reasons = reasons;
        if (this.webhookDispatcher) {
          this.webhookDispatcher.emit(arn, 'stream.health.degraded', {
            reasons,
            bitrateBps: totalBitrate,
            fps: minFps === Infinity ? null : minFps,
            keyframeGapSec: maxKeyframeGap || null,
          }).catch(() => {});
        }
        log.warn({ arn, reasons }, 'stream health degraded');
      } else if (!nowDegraded && state.degraded) {
        state.degraded = false;
        state.reasons = [];
        if (this.webhookDispatcher) {
          this.webhookDispatcher.emit(arn, 'stream.health.recovered', {
            bitrateBps: totalBitrate,
            fps: minFps === Infinity ? null : minFps,
          }).catch(() => {});
        }
        log.info({ arn }, 'stream health recovered');
      }
    }

    // Clean up state for channels no longer active
    for (const arn of this._state.keys()) {
      if (!channels.has(arn)) this._state.delete(arn);
    }
  }
}

module.exports = StreamHealthMonitor;
