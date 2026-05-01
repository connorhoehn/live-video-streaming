const log = require('../log').child({ subsystem: 'cloudwatch-exporter' });
// CloudWatch metrics exporter (Phase G4).
// Periodically pulls qoeCollector data and pushes AWS-IVS-shaped metrics to
// CloudWatch via PutMetricData. Lazy-requires @aws-sdk/client-cloudwatch so
// the SDK is optional — if not installed and CLOUDWATCH_NAMESPACE is set,
// logs a warning and exits gracefully.
//
// Metric mapping (per-stream, dimensioned by Channel ARN + Node):
//   bitrate (video)  → IngestVideoBitrate (bps, gauge)
//   bitrate (audio)  → IngestAudioBitrate (bps, gauge)
//   packetsLost      → PacketsLost        (counter delta per minute)
//   jitter           → Jitter             (seconds, gauge)
//   roundTripTime    → RoundTripTime      (seconds, gauge)
// Plus per-node:
//   active stream count → ActiveStreams   (gauge)

const MAX_METRICS_PER_CALL = 20;

class CloudWatchExporter {
  constructor({ qoeCollector, namespace, region } = {}) {
    this.qoeCollector = qoeCollector;
    this.namespace = namespace || process.env.CLOUDWATCH_NAMESPACE;
    this.region = region || process.env.AWS_REGION || process.env.CLOUDWATCH_REGION || 'us-east-1';
    this._timer = null;
    this._running = false;
    this._client = null;
    this._PutMetricDataCommand = null;
    this._lastPacketsLost = new Map(); // streamId -> last counter value
  }

  start({ intervalMs = 60000 } = {}) {
    if (this._timer) return;
    if (!this.namespace) {
      log.info('CLOUDWATCH_NAMESPACE not set, exporter disabled');
      return;
    }
    let CloudWatchClient, PutMetricDataCommand;
    try {
      ({ CloudWatchClient, PutMetricDataCommand } = require('@aws-sdk/client-cloudwatch'));
    } catch (err) {
      log.warn('-sdk/client-cloudwatch not installed, exporter disabled');
      return;
    }
    this._client = new CloudWatchClient({ region: this.region });
    this._PutMetricDataCommand = PutMetricDataCommand;
    this.intervalMs = intervalMs;
    this._timer = setInterval(() => this._tick().catch(() => {}), intervalMs);
    log.info({ namespace: this.namespace, region: this.region, intervalMs }, 'CloudWatch exporter started');
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    if (this._client && this._client.destroy) {
      try { this._client.destroy(); } catch (_) {}
    }
    this._client = null;
  }

  async _tick() {
    if (this._running || !this._client || !this.qoeCollector) return;
    this._running = true;
    try {
      const nodeId = this.qoeCollector.nodeId || process.env.NODE_ID || 'unknown';
      const streams = this.qoeCollector.getStreamStats() || [];
      const nodeStats = this.qoeCollector.getNodeStats() || {};
      const now = new Date();
      const data = [];

      // Per-stream metrics, dimensioned by Channel ARN + Node.
      const seenIds = new Set();
      for (const s of streams) {
        const arn = s.roomId;
        if (!arn) continue;
        seenIds.add(s.id);
        const dims = [
          { Name: 'Channel', Value: String(arn) },
          { Name: 'Node', Value: String(nodeId) }
        ];
        if (s.kind === 'video') {
          data.push(this._metric('IngestVideoBitrate', s.bitrate || 0, 'Bits/Second', dims, now));
        } else if (s.kind === 'audio') {
          data.push(this._metric('IngestAudioBitrate', s.bitrate || 0, 'Bits/Second', dims, now));
        }

        const prev = this._lastPacketsLost.get(s.id) || 0;
        const cur = s.packetsLost || 0;
        const delta = cur >= prev ? (cur - prev) : cur;
        this._lastPacketsLost.set(s.id, cur);
        if (delta > 0) {
          data.push(this._metric('PacketsLost', delta, 'Count', dims, now));
        }

        if (s.jitter != null) {
          data.push(this._metric('Jitter', s.jitter || 0, 'Seconds', dims, now));
        }
        if (s.roundTripTime != null) {
          data.push(this._metric('RoundTripTime', s.roundTripTime || 0, 'Seconds', dims, now));
        }
      }
      // Evict gone streams from packetsLost tracker.
      for (const id of [...this._lastPacketsLost.keys()]) {
        if (!seenIds.has(id)) this._lastPacketsLost.delete(id);
      }

      // Per-node active stream count.
      const activeStreams = (nodeStats.totalProducers || 0) + (nodeStats.totalConsumers || 0);
      data.push(this._metric('ActiveStreams', activeStreams, 'Count', [{ Name: 'Node', Value: String(nodeId) }], now));

      if (data.length === 0) return;

      // Batch ≤ MAX_METRICS_PER_CALL per PutMetricData call.
      for (let i = 0; i < data.length; i += MAX_METRICS_PER_CALL) {
        const batch = data.slice(i, i + MAX_METRICS_PER_CALL);
        try {
          await this._client.send(new this._PutMetricDataCommand({
            Namespace: this.namespace,
            MetricData: batch
          }));
        } catch (err) {
          log.warn({ err: err.message }, 'PutMetricData failed');
        }
      }
    } finally {
      this._running = false;
    }
  }

  _metric(name, value, unit, dimensions, timestamp) {
    return {
      MetricName: name,
      Value: Number(value) || 0,
      Unit: unit,
      Timestamp: timestamp,
      Dimensions: dimensions
    };
  }
}

module.exports = CloudWatchExporter;
