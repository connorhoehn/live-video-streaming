// Per-channel realtime push hub.
// Mirrors webhookDispatcher emission points but pushes over a connected
// socket — used by clients that want participant.joined/left +
// producer.added/removed without polling.
//
// eventType ∈ 'producer.added' | 'producer.removed' | 'participant.joined' | 'participant.left'
//
// Single-pod mode: emit() fans out to local subscribers only.
//
// Cluster mode (legacy path — pubsub):
//   After setClusterAdapter(), emit() ALSO publishes to clusterAdapter.pubsub on
//   topic 'stream-events'. Every pod subscribes to that topic and re-emits to
//   its OWN local subscribers (sourceNodeId echo-suppression prevents loops).
//   At P=1000 pods this is O(N) Redis fan-out per event regardless of how many
//   pods actually have subscribers — the Wave 6 audit identified this as the
//   binding scale wall (~1 GB/s out of Redis at 1000 pods).
//
// Cluster mode (Wave 6 Stream D — membership-aware unicast):
//   After setRoomMembership() + setPeerMessaging() are also wired, emit() can
//   query RoomMembership.getViewerPodsForArn(arn) and only send the event to
//   the pods that actually hold viewers for `arn`. Delivery goes over the
//   PeerMessaging RPC fabric (one targeted send per recipient pod) instead of
//   the broadcast pubsub.
//
//   Wildcard subscribers (subscribeAll — used by the dashboard SSE at
//   /api/recordings/events) do NOT have a per-arn membership signal, so they
//   keep riding a dedicated narrow pubsub topic ('stream-events-wildcard')
//   that pods only subscribe to if they have at least one wildcard subscriber.
//   That keeps the dashboard correct without re-introducing the O(N) fan-out.
//
//   Transport selection is gated by STREAM_EVENTS_TRANSPORT:
//     - 'pubsub' (legacy)         — only the cluster pubsub topic. Safe rollback.
//     - 'peer'                    — only peer-messaging unicast + wildcard topic.
//     - 'dual' (default)          — both. Receive-side eventId dedup absorbs
//                                   the duplicate delivery; lets ops verify the
//                                   peer path covers everything before flipping
//                                   the default off.
//
//   The receive-side eventId dedup (per-arn LRU) handles concurrent delivery
//   via both transports during the 'dual' phase.

const CLUSTER_TOPIC = 'stream-events';
const CLUSTER_WILDCARD_TOPIC = 'stream-events-wildcard';
const PEER_TOPIC = 'stream-events';

// Per-arn LRU bound on the dedup set. Bounded so a pod that receives 10M
// events over its lifetime doesn't accumulate 10M eventIds in memory.
// 512 per-arn is comfortably more than any realistic interleave window —
// the dual-publish race delivers two copies of the same eventId within
// milliseconds, not minutes.
const DEDUP_LRU_PER_ARN = 512;

function readTransport() {
  const raw = String(process.env.STREAM_EVENTS_TRANSPORT || '').toLowerCase();
  if (raw === 'pubsub' || raw === 'peer' || raw === 'dual') return raw;
  return 'dual';
}

// TTL for the sweeper backstop: 1 hour of inactivity → evict.
const ARN_SEQ_TTL_MS = 3_600_000;
// Sweeper tick cadence.
const ARN_SEQ_SWEEP_INTERVAL_MS = 60_000;

class StreamEventsHub {
  constructor() {
    // arn -> Set<socket>
    this.subs = new Map();
    // Wildcard subscribers — receive every emit() regardless of arn.
    // Used by cross-channel observers like the /api/recordings/events
    // SSE endpoint (the dashboard recordings list needs events for all
    // channels at once, not one subscription per channel).
    this.wildcardSubs = new Set();
    this._clusterAdapter = null;
    this._nodeId = null;
    this._clusterSubId = null;
    this._clusterWildcardSubId = null;
    // arn -> monotonically increasing seq for eventId stamping. Reset only
    // on process restart; bounded growth in practice because arns are
    // recycled but seq values are bounded by N events/arn over uptime.
    // Used by stage WS replay buffer + lvs-client gap detection.
    this._arnSeq = new Map();
    // arn -> last Date.now() at which _arnSeq was written. Used by the
    // sweeper backstop to evict entries idle for >1 hour.
    this._arnLastTouched = new Map();

    // Wave 6 Stream D wiring. Both nullable — when either is missing the
    // emit() path silently falls back to the legacy pubsub broadcast.
    this._roomMembership = null;
    this._peerMessaging = null;

    // Transport gate. Read once at construction; tests that need to flip
    // it can rebuild a hub instance. Defaults 'dual' which is what every
    // production pod runs until the wildcard topic adoption is confirmed
    // safe and the default flips to 'peer'.
    this._transport = readTransport();

    // Receive-side eventId dedup. arn -> { ids: Set<string>, order: string[] }.
    // Both transports stamp the same eventId on the wire, so the second
    // copy can be dropped without inspecting payload contents.
    this._dedupByArn = new Map();

    // Sweeper backstop: evict _arnSeq/_arnLastTouched/_dedupByArn entries
    // idle for more than ARN_SEQ_TTL_MS. .unref() so this timer doesn't
    // prevent clean process exit.
    this._arnSeqSweepTimer = setInterval(
      () => this._sweepArnSeq(),
      ARN_SEQ_SWEEP_INTERVAL_MS
    );
    if (typeof this._arnSeqSweepTimer.unref === 'function') {
      this._arnSeqSweepTimer.unref();
    }
  }

  // Stamp a sequential eventId on a fanout payload. nodeId-prefixed so a
  // subscriber that reconnects to a DIFFERENT pod can detect the change
  // (different nodeId in incoming eventIds) and fall back to producer-
  // state replay instead of attempting a gap-fill with non-comparable ids.
  _nextEventId(arn) {
    const prev = this._arnSeq.get(arn) || 0;
    const next = prev + 1;
    this._arnSeq.set(arn, next);
    this._arnLastTouched.set(arn, Date.now());
    return this._nodeId ? `${this._nodeId}:${next}` : String(next);
  }

  /**
   * Wire a RoomManager so that when a room closes (last participant left)
   * the corresponding arn entry is evicted from _arnSeq / _arnLastTouched /
   * _dedupByArn immediately rather than waiting for the sweeper. The roomId
   * emitted by RoomManager is the channel ARN — see channels/index.js where
   * rooms are created with `roomId: arn`.
   *
   * Idempotent: a second call with a different instance replaces the
   * listener on the old one and attaches to the new one.
   *
   * @param {import('events').EventEmitter|null} rm  RoomManager instance
   */
  setRoomManager(rm) {
    // Detach from the previous RoomManager if any.
    if (this._roomManager && this._onRoomClosed) {
      this._roomManager.removeListener('roomClosed', this._onRoomClosed);
    }
    this._roomManager = rm || null;
    if (!this._roomManager) {
      this._onRoomClosed = null;
      return;
    }
    this._onRoomClosed = ({ roomId: arn }) => {
      this._evictArn(arn);
    };
    this._roomManager.on('roomClosed', this._onRoomClosed);
  }

  /**
   * Evict all per-arn state for `arn`. Called on room-close and by the
   * sweeper for idle entries.
   * @param {string} arn
   */
  _evictArn(arn) {
    this._arnSeq.delete(arn);
    this._arnLastTouched.delete(arn);
    this._dedupByArn.delete(arn);
  }

  /**
   * Sweeper backstop. Runs every ARN_SEQ_SWEEP_INTERVAL_MS (60 s).
   * Deletes entries whose lastTouchedAt is older than ARN_SEQ_TTL_MS
   * (1 hour). Entries that have never been touched (seeded only via a
   * cluster-receive path without a local emit) carry no lastTouched entry
   * and are left alone — they'll be cleaned up if/when their arn is
   * room-closed or a local emit updates the timestamp.
   */
  _sweepArnSeq() {
    const cutoff = Date.now() - ARN_SEQ_TTL_MS;
    for (const [arn, ts] of this._arnLastTouched) {
      if (ts < cutoff) {
        this._evictArn(arn);
      }
    }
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
      this._onClusterPayload(payload);
    });
    // Narrow wildcard topic — see emit(). The subscription is unconditional;
    // pubsub publishers only emit on this topic if they have wildcard
    // subscribers OR if they detect any pod might (the current safe shape
    // is to always emit — refining to "skip if zero global subscribers"
    // would need a separate presence signal we don't have).
    this._clusterWildcardSubId = adapter.pubsub.subscribe(CLUSTER_WILDCARD_TOPIC, (_topic, payload) => {
      this._onClusterPayload(payload);
    });
  }

  /**
   * Wire the RoomMembership service so emit() can query "which pods hold
   * viewers for arn" and skip the O(N) pubsub broadcast. Idempotent; a
   * second call with a different instance replaces the first.
   */
  setRoomMembership(rm) {
    this._roomMembership = rm || null;
  }

  /**
   * Wire the PeerMessaging instance used for membership-aware unicast
   * delivery. Idempotent.
   */
  setPeerMessaging(pm) {
    this._peerMessaging = pm || null;
  }

  /**
   * Register the peer-messaging inbound handler for the 'stream-events'
   * topic so a remote pod's unicast delivery lands on this hub's local
   * fan-out. Idempotent — only the most recent handler wins (matches the
   * PeerMessageDispatcher contract).
   *
   * @param {object} peerDispatcher  ClusterAdapter.peerDispatcher
   */
  registerPeerDispatcher(peerDispatcher) {
    if (!peerDispatcher || typeof peerDispatcher.handle !== 'function') return;
    peerDispatcher.handle(PEER_TOPIC, (payload /* , from, topic */) => {
      this._onPeerPayload(payload);
    });
  }

  /** Read-side: incoming pubsub payload (legacy + wildcard topic). */
  _onClusterPayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.sourceNodeId && payload.sourceNodeId === this._nodeId) return;
    if (!payload.channelArn) return;
    if (this._dedupSeen(payload.channelArn, payload.eventId)) return;
    this._fanOutLocal(payload.channelArn, payload);
  }

  /** Read-side: incoming peer-messaging payload. Per-arn only — the
   *  wildcard pubsub topic is the dashboard's delivery path, and the
   *  receive-side dedup is keyed on (arn, eventId) so a wildcard sub
   *  whose pod received both would get duplicate emits without the
   *  skip-wildcard flag below. */
  _onPeerPayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.sourceNodeId && payload.sourceNodeId === this._nodeId) return;
    if (!payload.channelArn) return;
    if (this._dedupSeen(payload.channelArn, payload.eventId)) return;
    this._fanOutLocal(payload.channelArn, payload, /* skipWildcard */ true);
  }

  /**
   * Per-arn dedup check. Returns true if this eventId was already seen
   * for this arn (caller should drop the delivery). Otherwise records
   * the eventId and returns false. Bounded by DEDUP_LRU_PER_ARN.
   */
  _dedupSeen(arn, eventId) {
    if (!eventId) return false;
    let entry = this._dedupByArn.get(arn);
    if (!entry) {
      entry = { ids: new Set(), order: [] };
      this._dedupByArn.set(arn, entry);
    }
    if (entry.ids.has(eventId)) return true;
    entry.ids.add(eventId);
    entry.order.push(eventId);
    if (entry.order.length > DEDUP_LRU_PER_ARN) {
      const evict = entry.order.shift();
      entry.ids.delete(evict);
    }
    return false;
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
    this.wildcardSubs.delete(socket);
  }

  /**
   * Register a wildcard subscriber that receives every emit(). The
   * subscriber must expose an `emit(name, msg)` method (same contract as
   * a per-arn socket). Returns an unsubscribe function.
   */
  subscribeAll(socket) {
    if (!socket) return () => {};
    this.wildcardSubs.add(socket);
    return () => this.wildcardSubs.delete(socket);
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
    // 2. Cluster fanout — selection between legacy pubsub and Wave 6
    //    targeted unicast governed by STREAM_EVENTS_TRANSPORT.
    this._publishCluster(arn, msg);
  }

  _publishCluster(arn, msg) {
    if (!this._clusterAdapter || !this._clusterAdapter.pubsub) return;

    const transport = this._transport;
    const usePubsub = transport === 'pubsub' || transport === 'dual';
    const usePeer = transport === 'peer' || transport === 'dual';

    // Legacy broadcast — every pod that subscribes to CLUSTER_TOPIC sees
    // the message. Used as the unique transport in 'pubsub' mode AND as
    // a safety net in 'dual' mode (receive-side dedup absorbs the
    // duplicate when the peer path also delivers).
    if (usePubsub) {
      try {
        const p = this._clusterAdapter.pubsub.publish(CLUSTER_TOPIC, msg);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) { /* swallow */ }
    }

    // Wave 6 — peer-messaging unicast to the membership-resolved pod set.
    // Falls back to pubsub-only when either dep is missing (back-compat
    // for tests + single-pod boots that never wire RoomMembership or
    // PeerMessaging).
    if (usePeer && this._roomMembership && this._peerMessaging) {
      this._publishTargeted(arn, msg).catch(() => { /* swallow */ });
    } else if (transport === 'peer' && (!this._roomMembership || !this._peerMessaging)) {
      // Operator chose 'peer' but the wiring isn't complete. Surface the
      // event over pubsub anyway so we don't drop it — this is a
      // defensive belt-and-braces, not a path we expect prod to hit.
      try {
        const p = this._clusterAdapter.pubsub.publish(CLUSTER_TOPIC, msg);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) { /* */ }
    }

    // Wildcard topic — kept narrow so dashboards keep receiving every
    // arn's events without the per-arn pod set. Only published when the
    // peer path is engaged (in pubsub-only mode the legacy CLUSTER_TOPIC
    // already serves wildcard subscribers via _fanOutLocal).
    if (usePeer && this._clusterAdapter.pubsub) {
      try {
        const p = this._clusterAdapter.pubsub.publish(CLUSTER_WILDCARD_TOPIC, msg);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) { /* */ }
    }
  }

  /**
   * Resolve the recipient pod set via RoomMembership and unicast `msg`
   * to each via PeerMessaging. The originating pod (self) is skipped —
   * local fan-out already happened in emit().
   *
   * Errors are swallowed per-recipient: one peer being unreachable can't
   * block the rest of the cluster from receiving the event.
   */
  async _publishTargeted(arn, msg) {
    let pods;
    try {
      pods = await this._roomMembership.getViewerPodsForArn(arn);
    } catch (_) {
      return;
    }
    if (!pods || pods.size === 0) return;

    let metrics = null;
    try { metrics = require('../observability/metrics'); } catch (_) { /* */ }

    for (const peerId of pods) {
      if (!peerId || peerId === this._nodeId) continue;
      try {
        const p = this._peerMessaging.sendToPeer(peerId, PEER_TOPIC, msg);
        if (p && typeof p.catch === 'function') {
          p.catch(() => { /* per-peer failure is non-fatal */ });
        }
        if (metrics && typeof metrics.incStreamEventsTargetedDelivered === 'function') {
          metrics.incStreamEventsTargetedDelivered();
        }
      } catch (_) { /* swallow */ }
    }
  }

  _fanOutLocal(arn, msg, skipWildcard = false) {
    const set = this.subs.get(arn);
    if (set && set.size > 0) {
      for (const sock of set) {
        try { sock.emit('stream-event', msg); } catch (_) {}
      }
    }
    // Wildcard fan-out: every emit reaches dashboards subscribed via
    // subscribeAll regardless of arn. Failure of any single wildcard
    // sub never blocks the per-arn fan-out path. Skipped on the peer
    // delivery path — see _onPeerPayload.
    if (!skipWildcard && this.wildcardSubs.size > 0) {
      for (const sock of this.wildcardSubs) {
        try { sock.emit('stream-event', msg); } catch (_) {}
      }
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
