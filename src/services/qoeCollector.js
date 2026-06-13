// Per-stream QoE collector.
// Periodically polls mediasoup producer/consumer getStats() and aggregates
// into in-memory maps. Exposes JSON getters (for /api/qoe/streams) and
// pushes the same samples into the central prom-client Registry so the
// /api/metrics endpoint and Grafana dashboards see fresh values.
//
// mediasoup getStats() returns an array of stat entries (one per layer/ssrc
// for video). We pick the most recent entry (max timestamp) as the canonical
// per-stream sample, and sum packets/bytes across entries where it makes sense.

const metrics = require('../observability/metrics');
const log = require('../log').child({ subsystem: 'qoe-collector' });

const PROM_CONTENT_TYPE = metrics.contentType;

class QoeCollector {
  constructor({ nodeId } = {}) {
    this.nodeId = nodeId || process.env.NODE_ID || 'unknown';
    this.streamStats = new Map();   // producerId/consumerId -> { kind, role, ... }
    this.pipeStats = new Map();     // pipedProducerId -> { remoteNodeId, kind, ... }
    this.nodeStats = {
      totalProducers: 0,
      totalConsumers: 0,
      totalPipeTransports: 0,
      totalPipedProducers: 0,
      totalBitrateBps: 0,
      lastUpdated: 0
    };
    this._timer = null;
    this._running = false;
    // Track which per-stream label sets are currently live so we can remove
    // them from prom-client when the stream ends (otherwise the registry
    // would grow unbounded across session churn).
    this._liveStreamLabels = new Set();
    this._livePipeLabels = new Set();
    // Track bytes previously reported per pipe stream to compute deltas for
    // the monotonic sfu_mesh_pipe_bytes_total counter.
    this._pipeBytesSeen = new Map(); // pipedProducerId -> { remoteNode, bytes }
    // Same idea for outbound — tracks bytes sent per pipe transport toward
    // a specific remote node.
    this._pipeOutBytesSeen = new Map(); // pipeTransportId -> { remoteNode, bytes }
    // Delta-accumulator for sfu_egress_bytes_total. Tracks last-seen
    // consumer.getStats().byteCount per consumer so the monotonic egress
    // counter only ever observes positive deltas (no reset on session churn).
    this._consumerBytesSeen = new Map(); // consumerId -> bytes
    // Track framesEncoded/keyFramesEncoded to compute FPS and keyframe interval (hub#801)
    this._previousFrames = new Map(); // streamId -> { framesEncoded, keyFramesEncoded, timestamp }
  }

  start({ transportManager, meshPipeManager, intervalMs = 5000 }) {
    if (this._timer) return;
    this.transportManager = transportManager;
    this.meshPipeManager = meshPipeManager;
    this.intervalMs = intervalMs;
    this._timer = setInterval(() => this._tick().catch(() => {}), intervalMs);
    this._tick().catch(() => {});
    log.info({ intervalMs }, 'collector started');
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  getStreamStats() {
    return Array.from(this.streamStats.entries()).map(([id, s]) => ({ id, ...s }));
  }

  getNodeStats() {
    return { nodeId: this.nodeId, ...this.nodeStats };
  }

  getPipeStats() {
    return Array.from(this.pipeStats.entries()).map(([id, s]) => ({ id, ...s }));
  }

  // -------- internal --------

  async _tick() {
    if (this._running) return;
    this._running = true;
    try {
      const seen = new Set();
      let totalProducers = 0;
      let totalConsumers = 0;
      let totalBitrate = 0;
      let producerTransports = 0;
      let consumerTransports = 0;
      let plainRecordingTransports = 0;

      const tm = this.transportManager;
      if (tm && tm.transports) {
        for (const [, info] of tm.transports.entries()) {
          const t = info.transport;
          if (!t || t.closed || !t.appData) continue;
          if (info.type === 'producer') producerTransports++;
          else if (info.type === 'consumer') consumerTransports++;
          else if (info.type === 'plain-recording') plainRecordingTransports++;

          if (t.appData.producers) {
            for (const [, producer] of t.appData.producers.entries()) {
              const sample = await this._safeStats(producer);
              if (!sample) continue;
              this.streamStats.set(producer.id, {
                kind: producer.kind,
                role: 'producer',
                roomId: info.roomId || null,
                participantId: info.participantId || null,
                ...sample
              });
              seen.add(producer.id);
              totalProducers++;
              totalBitrate += sample.bitrate || 0;
            }
          }

          if (t.appData.consumers) {
            for (const [, consumer] of t.appData.consumers.entries()) {
              const sample = await this._safeStats(consumer);
              if (!sample) continue;
              // Wave 6 Stream C Wall 1b — pull the active simulcast layer
              // off appData so the per-layer bitrate gauge can label it.
              // null sentinels normalize to '-1' string in _publish().
              const sLayer = consumer.appData && Number.isFinite(consumer.appData.spatialLayer)
                ? consumer.appData.spatialLayer : null;
              const tLayer = consumer.appData && Number.isFinite(consumer.appData.temporalLayer)
                ? consumer.appData.temporalLayer : null;
              this.streamStats.set(consumer.id, {
                kind: consumer.kind,
                role: 'consumer',
                roomId: info.roomId || null,
                participantId: info.participantId || null,
                producerId: consumer.producerId || null,
                spatialLayer: sLayer,
                temporalLayer: tLayer,
                ...sample
              });
              seen.add(consumer.id);
              totalConsumers++;
              totalBitrate += sample.bitrate || 0;
              const prevBytes = this._consumerBytesSeen.get(consumer.id) || 0;
              const curBytes = sample.byteCount || 0;
              const delta = Math.max(0, curBytes - prevBytes);
              if (delta > 0) {
                const kind = consumer.appData && consumer.appData.screen
                  ? 'screen'
                  : consumer.kind;
                metrics.incEgressBytes({ kind, bytes: delta });
              }
              this._consumerBytesSeen.set(consumer.id, curBytes);
            }
          }
        }
      }

      // Pipe stats: piped producers received from remote nodes.
      const pipeSeen = new Set();
      let totalPipedProducers = 0;
      const mpm = this.meshPipeManager;
      if (mpm && mpm.pipedProducers) {
        for (const [pipedProducerId, meta] of mpm.pipedProducers.entries()) {
          // Look up the actual producer via the router (it lives on a pipe transport).
          let producer = null;
          if (tm && tm.pipeTransports) {
            for (const [, pinfo] of tm.pipeTransports.entries()) {
              const pt = pinfo.transport;
              if (!pt || pt.closed || !pt.appData) continue;
              const candidates = pt.appData.producers;
              if (candidates && candidates.get && candidates.get(pipedProducerId)) {
                producer = candidates.get(pipedProducerId);
                break;
              }
            }
          }
          // Fallback: producers on pipe transports aren't always in appData;
          // mediasoup keeps them on the transport itself but exposes no enumeration.
          // Stats lookup without a handle isn't possible — skip if unresolved.
          const sample = producer ? await this._safeStats(producer) : null;
          this.pipeStats.set(pipedProducerId, {
            remoteNode: meta.sourceNodeId,
            kind: meta.kind,
            originalProducerId: meta.originalProducerId,
            roomId: meta.roomId || null,
            ...(sample || {})
          });
          pipeSeen.add(pipedProducerId);
          totalPipedProducers++;
          if (sample) {
            totalBitrate += sample.bitrate || 0;
            // Delta-accumulate mesh pipe bytes (counter).
            const prev = this._pipeBytesSeen.get(pipedProducerId);
            const prevBytes = prev ? prev.bytes : 0;
            const delta = Math.max(0, (sample.byteCount || 0) - prevBytes);
            if (delta > 0) {
              metrics.incMeshBytes({
                direction: 'in',
                remote_node: meta.sourceNodeId || 'unknown',
                bytes: delta
              });
            }
            this._pipeBytesSeen.set(pipedProducerId, {
              remoteNode: meta.sourceNodeId || 'unknown',
              bytes: sample.byteCount || 0
            });
          }
        }
      }

      // Sample outbound bytes on pipe transports for each remote peer.
      if (tm && tm.pipeTransports) {
        const seenPipeTransports = new Set();
        for (const [ptId, pinfo] of tm.pipeTransports.entries()) {
          const pt = pinfo.transport;
          if (!pt || pt.closed) continue;
          seenPipeTransports.add(ptId);
          try {
            const arr = await pt.getStats();
            const latest = Array.isArray(arr) && arr.length > 0 ? arr[arr.length - 1] : null;
            if (!latest) continue;
            const sent = latest.bytesSent || 0;
            const remote = pinfo.destinationNode || pinfo.sourceNode || 'unknown';
            const prev = this._pipeOutBytesSeen.get(ptId);
            const prevBytes = prev ? prev.bytes : 0;
            const delta = Math.max(0, sent - prevBytes);
            if (delta > 0) {
              metrics.incMeshBytes({ direction: 'out', remote_node: remote, bytes: delta });
            }
            this._pipeOutBytesSeen.set(ptId, { remoteNode: remote, bytes: sent });
          } catch (_) { /* ignore */ }
        }
        // Evict closed pipe transports from our tracking map.
        for (const k of [...this._pipeOutBytesSeen.keys()]) {
          if (!seenPipeTransports.has(k)) this._pipeOutBytesSeen.delete(k);
        }
      }

      // Evict gone streams from both in-memory maps and the prom-client registry.
      for (const id of [...this.streamStats.keys()]) {
        if (!seen.has(id)) {
          this._removeStreamLabels(id);
          this.streamStats.delete(id);
          this._consumerBytesSeen.delete(id);
        }
      }
      for (const id of [...this.pipeStats.keys()]) {
        if (!pipeSeen.has(id)) {
          this._removePipeLabels(id);
          this.pipeStats.delete(id);
          this._pipeBytesSeen.delete(id);
        }
      }

      this.nodeStats = {
        totalProducers,
        totalConsumers,
        totalPipeTransports: tm && tm.pipeTransports ? tm.pipeTransports.size : 0,
        totalPipedProducers,
        totalBitrateBps: totalBitrate,
        lastUpdated: Date.now()
      };

      // Push current state into the prom-client registry.
      this._publish(totalBitrate, {
        producerTransports,
        consumerTransports,
        pipeTransports: tm && tm.pipeTransports ? tm.pipeTransports.size : 0,
        plainRecordingTransports
      });
    } finally {
      this._running = false;
    }
  }

  async _safeStats(handle) {
    try {
      const arr = await handle.getStats();
      if (!Array.isArray(arr) || arr.length === 0) return null;
      // Pick most-recent entry by timestamp.
      let latest = arr[0];
      for (const s of arr) {
        if ((s.timestamp || 0) > (latest.timestamp || 0)) latest = s;
      }
      // Aggregate counters across entries (multi-layer video).
      let packetCount = 0, byteCount = 0, packetsLost = 0, framesEncoded = 0, keyFramesEncoded = 0;
      for (const s of arr) {
        packetCount += s.packetCount || 0;
        byteCount += s.byteCount || 0;
        packetsLost += s.packetsLost || 0;
        framesEncoded += s.framesEncoded || 0;
        keyFramesEncoded += s.keyFramesEncoded || 0;
      }

      // Compute FPS and keyframe interval (hub#801)
      let framesPerSecond = null;
      let keyframeIntervalSeconds = null;
      const now = latest.timestamp || Date.now();
      const prev = this._previousFrames.get(handle.id);

      if (prev && framesEncoded > prev.framesEncoded) {
        const deltaMs = now - prev.timestamp;
        if (deltaMs > 0) {
          const deltaFrames = framesEncoded - prev.framesEncoded;
          const deltaKeyframes = keyFramesEncoded - prev.keyFramesEncoded;
          framesPerSecond = (deltaFrames / deltaMs) * 1000;

          if (deltaKeyframes > 0) {
            // Keyframe interval = seconds per keyframe
            keyframeIntervalSeconds = (deltaMs / 1000) / deltaKeyframes;
          }
        }
      }

      // Store for next poll
      this._previousFrames.set(handle.id, { framesEncoded, keyFramesEncoded, timestamp: now });

      return {
        bitrate: latest.bitrate || 0,
        packetCount,
        byteCount,
        packetsLost,
        jitter: latest.jitter || 0,
        roundTripTime: latest.roundTripTime || 0,
        timestamp: latest.timestamp || 0,
        framesPerSecond,
        keyframeIntervalSeconds,
        framesEncoded,
        keyFramesEncoded
      };
    } catch (_) {
      return null;
    }
  }

  // -------- prom-client publishing --------

  _publish(totalBitrate, transportCounts) {
    const nodeId = this.nodeId;
    const g = metrics.gauges;

    g.localProducers.labels(nodeId).set(this.nodeStats.totalProducers);
    g.localConsumers.labels(nodeId).set(this.nodeStats.totalConsumers);
    g.pipeCount.labels(nodeId).set(this.nodeStats.totalPipeTransports);
    g.pipedProducers.labels(nodeId).set(this.nodeStats.totalPipedProducers);
    g.nodeTotalBitrate.labels(nodeId).set(totalBitrate);

    for (const [id, s] of this.streamStats.entries()) {
      const lbls = {
        producer_id: id,
        kind: s.kind || 'unknown',
        role: s.role || 'unknown',
        node_id: nodeId
      };
      // Wave 6 Stream C Wall 1b — sfu_stream_bitrate_bps carries
      // spatial_layer + temporal_layer for per-layer attribution. Other
      // stream-prefixed gauges keep the 4-label shape (no layer cross-cut
      // wanted there; packet-loss / jitter / rtt don't differ usefully
      // per simulcast layer). Sentinel '-1' represents "non-simulcast or
      // unknown" so the series is always dimensionally consistent.
      const spatialLabel = (s.spatialLayer == null || !Number.isFinite(s.spatialLayer))
        ? '-1' : String(Math.trunc(s.spatialLayer));
      const temporalLabel = (s.temporalLayer == null || !Number.isFinite(s.temporalLayer))
        ? '-1' : String(Math.trunc(s.temporalLayer));
      const bitrateLbls = {
        ...lbls,
        spatial_layer: spatialLabel,
        temporal_layer: temporalLabel,
      };
      // Wave 8.5 — compute arn_hash for per-ARN QoE histograms.
      // roomId is the ARN string; arnHash() returns the first-8-hex sha256.
      const arnHashVal = metrics.arnHash(s.roomId || '');
      const lostLbls = { ...lbls, arn_hash: arnHashVal };
      const key = `${id}|${lbls.kind}|${lbls.role}`;
      this._liveStreamLabels.add(key);
      g.streamBitrate.set(bitrateLbls, s.bitrate || 0);
      g.streamPacketsLost.set(lostLbls, s.packetsLost || 0);
      g.streamPackets.set(lbls, s.packetCount || 0);
      g.streamBytes.set(lbls, s.byteCount || 0);
      // Wave 8.5 — jitter + rtt are now Histograms; use the helper so the
      // LRU touch and arn_hash labelling are applied correctly.
      // Defensive: metrics mock in tests may not expose these helpers.
      if ((s.jitter || 0) > 0 && metrics.observeQoeJitter) {
        metrics.observeQoeJitter({ producerId: id, kind: s.kind || 'unknown', role: s.role || 'unknown', arn: s.roomId || '', jitterSec: s.jitter });
      }
      if ((s.roundTripTime || 0) > 0 && metrics.observeQoeRtt) {
        metrics.observeQoeRtt({ producerId: id, kind: s.kind || 'unknown', role: s.role || 'unknown', arn: s.roomId || '', rttSec: s.roundTripTime });
      }
      // hub#801: FPS and keyframe interval
      if (s.framesPerSecond != null && s.framesPerSecond > 0) {
        g.streamFps.set(lbls, s.framesPerSecond);
      }
      if (s.keyframeIntervalSeconds != null && s.keyframeIntervalSeconds > 0) {
        g.streamKeyframeInterval.set(lbls, s.keyframeIntervalSeconds);
      }
    }

    for (const [id, s] of this.pipeStats.entries()) {
      const lbls = {
        producer_id: id,
        kind: s.kind || 'unknown',
        remote_node: s.remoteNode || 'unknown',
        node_id: nodeId
      };
      const key = `${id}|${lbls.kind}|${lbls.remote_node}`;
      this._livePipeLabels.add(key);
      g.pipeStreamBitrate.set(lbls, s.bitrate || 0);
      g.pipeStreamPacketsLost.set(lbls, s.packetsLost || 0);
    }

    // Active transports breakdown.
    metrics.setActiveTransports({
      producer: transportCounts.producerTransports,
      consumer: transportCounts.consumerTransports,
      pipe: transportCounts.pipeTransports,
      plainRecording: transportCounts.plainRecordingTransports
    });
  }

  _removeStreamLabels(id) {
    const g = metrics.gauges;
    // We don't remember the full label tuple, so match by producer_id only —
    // prom-client supports partial remove-by-label.
    try { g.streamBitrate.remove({ producer_id: id }); } catch (_) {}
    try { g.streamPacketsLost.remove({ producer_id: id }); } catch (_) {}
    try { g.streamPackets.remove({ producer_id: id }); } catch (_) {}
    try { g.streamBytes.remove({ producer_id: id }); } catch (_) {}
    try { g.streamFps.remove({ producer_id: id }); } catch (_) {}
    try { g.streamKeyframeInterval.remove({ producer_id: id }); } catch (_) {}
    // Wave 8.5 — jitter + rtt are now Histograms; remove by producer_id.
    // Defensive: metrics mock in tests may not expose qoeHistograms.
    try { if (metrics.qoeHistograms) { metrics.qoeHistograms.streamJitter.remove({ producer_id: id }); } } catch (_) {}
    try { if (metrics.qoeHistograms) { metrics.qoeHistograms.streamRtt.remove({ producer_id: id }); } } catch (_) {}
    // Clean up frame tracking
    this._previousFrames.delete(id);
  }

  _removePipeLabels(id) {
    const g = metrics.gauges;
    try { g.pipeStreamBitrate.remove({ producer_id: id }); } catch (_) {}
    try { g.pipeStreamPacketsLost.remove({ producer_id: id }); } catch (_) {}
  }

  // -------- Prometheus formatter --------
  // Serves the full prom-client registry — supersedes hand-written text.

  async formatPrometheus() {
    return metrics.register.metrics();
  }
}

QoeCollector.PROM_CONTENT_TYPE = PROM_CONTENT_TYPE;

module.exports = QoeCollector;
