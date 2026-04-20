// Per-stream QoE collector.
// Periodically polls mediasoup producer/consumer getStats() and aggregates
// into in-memory maps. Exposes JSON getters and a Prometheus text formatter.
//
// mediasoup getStats() returns an array of stat entries (one per layer/ssrc
// for video). We pick the most recent entry (max timestamp) as the canonical
// per-stream sample, and sum packets/bytes across entries where it makes sense.

const PROM_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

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
  }

  start({ transportManager, meshPipeManager, intervalMs = 5000 }) {
    if (this._timer) return;
    this.transportManager = transportManager;
    this.meshPipeManager = meshPipeManager;
    this.intervalMs = intervalMs;
    this._timer = setInterval(() => this._tick().catch(() => {}), intervalMs);
    this._tick().catch(() => {});
    console.log(`[QOE] Collector started (interval ${intervalMs}ms)`);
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

      const tm = this.transportManager;
      if (tm && tm.transports) {
        for (const [, info] of tm.transports.entries()) {
          const t = info.transport;
          if (!t || t.closed || !t.appData) continue;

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
              this.streamStats.set(consumer.id, {
                kind: consumer.kind,
                role: 'consumer',
                roomId: info.roomId || null,
                participantId: info.participantId || null,
                producerId: consumer.producerId || null,
                ...sample
              });
              seen.add(consumer.id);
              totalConsumers++;
              totalBitrate += sample.bitrate || 0;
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
          if (sample) totalBitrate += sample.bitrate || 0;
        }
      }

      // Evict gone streams.
      for (const id of [...this.streamStats.keys()]) {
        if (!seen.has(id)) this.streamStats.delete(id);
      }
      for (const id of [...this.pipeStats.keys()]) {
        if (!pipeSeen.has(id)) this.pipeStats.delete(id);
      }

      this.nodeStats = {
        totalProducers,
        totalConsumers,
        totalPipeTransports: tm && tm.pipeTransports ? tm.pipeTransports.size : 0,
        totalPipedProducers,
        totalBitrateBps: totalBitrate,
        lastUpdated: Date.now()
      };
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
      let packetCount = 0, byteCount = 0, packetsLost = 0;
      for (const s of arr) {
        packetCount += s.packetCount || 0;
        byteCount += s.byteCount || 0;
        packetsLost += s.packetsLost || 0;
      }
      return {
        bitrate: latest.bitrate || 0,
        packetCount,
        byteCount,
        packetsLost,
        jitter: latest.jitter || 0,
        roundTripTime: latest.roundTripTime || 0,
        timestamp: latest.timestamp || 0
      };
    } catch (_) {
      return null;
    }
  }

  // -------- Prometheus formatter --------

  formatPrometheus() {
    const lines = [];
    const nodeId = this._escape(this.nodeId);

    lines.push('# HELP sfu_local_producers Number of active local producers');
    lines.push('# TYPE sfu_local_producers gauge');
    lines.push(`sfu_local_producers{node_id="${nodeId}"} ${this.nodeStats.totalProducers}`);

    lines.push('# HELP sfu_local_consumers Number of active local consumers');
    lines.push('# TYPE sfu_local_consumers gauge');
    lines.push(`sfu_local_consumers{node_id="${nodeId}"} ${this.nodeStats.totalConsumers}`);

    lines.push('# HELP sfu_pipe_count Number of mesh pipe transports');
    lines.push('# TYPE sfu_pipe_count gauge');
    lines.push(`sfu_pipe_count{node_id="${nodeId}"} ${this.nodeStats.totalPipeTransports}`);

    lines.push('# HELP sfu_piped_producers Number of producers piped in from remote nodes');
    lines.push('# TYPE sfu_piped_producers gauge');
    lines.push(`sfu_piped_producers{node_id="${nodeId}"} ${this.nodeStats.totalPipedProducers}`);

    lines.push('# HELP sfu_node_total_bitrate_bps Sum of per-stream bitrate on this node');
    lines.push('# TYPE sfu_node_total_bitrate_bps gauge');
    lines.push(`sfu_node_total_bitrate_bps{node_id="${nodeId}"} ${this.nodeStats.totalBitrateBps}`);

    // Per-stream gauges.
    lines.push('# HELP sfu_stream_bitrate_bps Per-stream bitrate (bits per second)');
    lines.push('# TYPE sfu_stream_bitrate_bps gauge');
    for (const [id, s] of this.streamStats.entries()) {
      lines.push(`sfu_stream_bitrate_bps${this._labels(id, s, nodeId)} ${s.bitrate || 0}`);
    }

    lines.push('# HELP sfu_stream_packets_lost_total Per-stream cumulative lost packets');
    lines.push('# TYPE sfu_stream_packets_lost_total counter');
    for (const [id, s] of this.streamStats.entries()) {
      lines.push(`sfu_stream_packets_lost_total${this._labels(id, s, nodeId)} ${s.packetsLost || 0}`);
    }

    lines.push('# HELP sfu_stream_packets_total Per-stream cumulative packet count');
    lines.push('# TYPE sfu_stream_packets_total counter');
    for (const [id, s] of this.streamStats.entries()) {
      lines.push(`sfu_stream_packets_total${this._labels(id, s, nodeId)} ${s.packetCount || 0}`);
    }

    lines.push('# HELP sfu_stream_bytes_total Per-stream cumulative byte count');
    lines.push('# TYPE sfu_stream_bytes_total counter');
    for (const [id, s] of this.streamStats.entries()) {
      lines.push(`sfu_stream_bytes_total${this._labels(id, s, nodeId)} ${s.byteCount || 0}`);
    }

    lines.push('# HELP sfu_stream_jitter_seconds Per-stream jitter in seconds');
    lines.push('# TYPE sfu_stream_jitter_seconds gauge');
    for (const [id, s] of this.streamStats.entries()) {
      lines.push(`sfu_stream_jitter_seconds${this._labels(id, s, nodeId)} ${s.jitter || 0}`);
    }

    lines.push('# HELP sfu_stream_rtt_seconds Per-stream round-trip time in seconds');
    lines.push('# TYPE sfu_stream_rtt_seconds gauge');
    for (const [id, s] of this.streamStats.entries()) {
      lines.push(`sfu_stream_rtt_seconds${this._labels(id, s, nodeId)} ${s.roundTripTime || 0}`);
    }

    // Mesh pipe per-stream metrics.
    lines.push('# HELP sfu_pipe_stream_bitrate_bps Per-piped-stream bitrate');
    lines.push('# TYPE sfu_pipe_stream_bitrate_bps gauge');
    for (const [id, s] of this.pipeStats.entries()) {
      lines.push(`sfu_pipe_stream_bitrate_bps${this._pipeLabels(id, s, nodeId)} ${s.bitrate || 0}`);
    }

    lines.push('# HELP sfu_pipe_stream_packets_lost_total Per-piped-stream packets lost');
    lines.push('# TYPE sfu_pipe_stream_packets_lost_total counter');
    for (const [id, s] of this.pipeStats.entries()) {
      lines.push(`sfu_pipe_stream_packets_lost_total${this._pipeLabels(id, s, nodeId)} ${s.packetsLost || 0}`);
    }

    return lines.join('\n') + '\n';
  }

  _labels(id, s, nodeId) {
    const pid = this._escape(id);
    const kind = this._escape(s.kind || 'unknown');
    const role = this._escape(s.role || 'unknown');
    return `{producer_id="${pid}",kind="${kind}",role="${role}",node_id="${nodeId}"}`;
  }

  _pipeLabels(id, s, nodeId) {
    const pid = this._escape(id);
    const kind = this._escape(s.kind || 'unknown');
    const remote = this._escape(s.remoteNode || 'unknown');
    return `{producer_id="${pid}",kind="${kind}",remote_node="${remote}",node_id="${nodeId}"}`;
  }

  _escape(v) {
    return String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
  }
}

QoeCollector.PROM_CONTENT_TYPE = PROM_CONTENT_TYPE;

module.exports = QoeCollector;
