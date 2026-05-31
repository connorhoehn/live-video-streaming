// Per-channel realtime push hub.
// Mirrors webhookDispatcher emission points but pushes over a connected
// socket — used by clients that want participant.joined/left +
// producer.added/removed without polling.
//
// eventType ∈ 'producer.added' | 'producer.removed' | 'participant.joined' | 'participant.left'
//
// Single-pod mode: emit() fans out to local subscribers only.
// Cluster mode: after setClusterAdapter(), emit() ALSO publishes to
// clusterAdapter.pubsub on topic 'stream-events'. Every pod subscribes
// to that topic and re-emits to its OWN local subscribers (sourceNodeId
// echo-suppression prevents loops). This fixes the IVS-shim correctness
// gap where a /ws subscriber on sfu-1 never sees a producer.added that
// originated on sfu-0 until something else triggers a mesh pipe.

const CLUSTER_TOPIC = 'stream-events';

class StreamEventsHub {
  constructor() {
    // arn -> Set<socket>
    this.subs = new Map();
    this._clusterAdapter = null;
    this._nodeId = null;
    this._clusterSubId = null;
    // arn -> monotonically increasing seq for eventId stamping. Reset only
    // on process restart; bounded growth in practice because arns are
    // recycled but seq values are bounded by N events/arn over uptime.
    // Used by stage WS replay buffer + lvs-client gap detection.
    this._arnSeq = new Map();
  }

  // Stamp a sequential eventId on a fanout payload. nodeId-prefixed so a
  // subscriber that reconnects to a DIFFERENT pod can detect the change
  // (different nodeId in incoming eventIds) and fall back to producer-
  // state replay instead of attempting a gap-fill with non-comparable ids.
  _nextEventId(arn) {
    const prev = this._arnSeq.get(arn) || 0;
    const next = prev + 1;
    this._arnSeq.set(arn, next);
    return this._nodeId ? `${this._nodeId}:${next}` : String(next);
  }

  /**
   * Enable cluster-wide fan-out. Idempotent. Safe to call with a null
   * adapter (no-op).
   *
   * @param {object} adapter  ClusterAdapter (must expose .pubsub.subscribe/publish)
   * @param {string} nodeId   This pod's id, used to suppress echo of own publishes
   */
  setClusterAdapter(adapter, nodeId) {
    if (this._clusterAdapter) return;
    if (!adapter || !adapter.pubsub) return;
    this._clusterAdapter = adapter;
    this._nodeId = nodeId || null;
    this._clusterSubId = adapter.pubsub.subscribe(CLUSTER_TOPIC, (_topic, payload) => {
      if (!payload || typeof payload !== 'object') return;
      if (payload.sourceNodeId && payload.sourceNodeId === this._nodeId) return;
      if (!payload.channelArn) return;
      this._fanOutLocal(payload.channelArn, payload);
    });
  }

  subscribe(arn, socket) {
    if (!arn || !socket) return;
    let set = this.subs.get(arn);
    if (!set) { set = new Set(); this.subs.set(arn, set); }
    set.add(socket);
  }

  unsubscribe(arn, socket) {
    const set = this.subs.get(arn);
    if (!set) return;
    set.delete(socket);
    if (set.size === 0) this.subs.delete(arn);
  }

  // Remove socket from every channel — used on disconnect.
  unsubscribeAll(socket) {
    for (const [arn, set] of this.subs) {
      set.delete(socket);
      if (set.size === 0) this.subs.delete(arn);
    }
  }

  emit(arn, eventType, payload) {
    const msg = {
      type: eventType,
      channelArn: arn,
      occurredAt: new Date().toISOString(),
      sourceNodeId: this._nodeId,
      eventId: this._nextEventId(arn),
      data: payload || {}
    };
    // 1. Local fanout always.
    this._fanOutLocal(arn, msg);
    // 2. Cluster fanout if wired. Fire-and-forget — pubsub.publish returns
    //    a promise; we don't await to keep the producer hot-path sync.
    if (this._clusterAdapter && this._clusterAdapter.pubsub) {
      try {
        const p = this._clusterAdapter.pubsub.publish(CLUSTER_TOPIC, msg);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) { /* swallow */ }
    }
  }

  _fanOutLocal(arn, msg) {
    const set = this.subs.get(arn);
    if (!set || set.size === 0) return;
    for (const sock of set) {
      try { sock.emit('stream-event', msg); } catch (_) {}
    }
  }

  subscriberCount(arn) {
    const set = this.subs.get(arn);
    if (!set) return 0;
    // Skip internal subscribers (e.g. stageWsServer's replay-buffer hook)
    // so operator-facing diagnostics report only real WS clients, not
    // server-internal book-keeping subscribers.
    let n = 0;
    for (const s of set) if (!s || !s._isInternal) n += 1;
    return n;
  }
}

module.exports = StreamEventsHub;
