// Token/participant denylist — cross-pod revocation primitive (hub#1249
// third quarter; SDK refresh + admin-disconnect were the first two).
//
// What this closes: the admin-disconnect endpoint shipped at e2f256c
// closes a specific transport on the pod it lands on. If the publisher
// is on a different pod, the endpoint returns 404 with an "X-SFU-Node
// hint" — the operator has to route to the right pod. The denylist
// turns one POST into cluster-wide closure: every pod's
// DenyListWatcher sees the entry via pub/sub and closes any matching
// local transport.
//
// Schema (Redis):
//   denylist:participant:<arn>:<participantId>  STRING   reason (TTL = 24h default)
//   pub/sub channel "deny-list"                 broadcasts adds/removes
//
// Storage model: a participant is on the denylist for the lifetime of
// the entry (default 24h). Within that window:
//   - WHIP/WHEP requests for the participantId can be rejected upstream
//     (future Wave 7 enforcement at the admission gate; today this is
//     watcher-driven close-only).
//   - Live transports for the participantId get force-closed by the
//     watcher on every pod (the participant might have N transports
//     across N pods after a multi-WHIP fan-out).
//
// Why not just rely on JWT exp? The JWT TTL is 1h (hub#1249 first
// quarter shipped getAuthToken refresh, so tokens can survive past 1h).
// Revocation needs to be immediate — within ~1 RTT — and JWT exp can't
// shrink retroactively. The denylist is the immediate-revocation path.

'use strict';

const DEFAULT_TTL_SEC = 24 * 60 * 60;

const PUBSUB_TOPIC = 'deny-list';

function denyKey(arn, participantId) {
  return `denylist:participant:${arn}:${participantId}`;
}

class DenyList {
  /**
   * @param {object} opts
   * @param {object} opts.redisMesh    Redis client wrapper (channelStore-shape)
   * @param {object} [opts.clusterAdapter]  ClusterAdapter exposing .pubsub.publish/subscribe
   * @param {string} [opts.nodeId]     pod id (suppresses echo on own publishes)
   * @param {number} [opts.ttlSec]     default entry TTL (24h)
   */
  constructor({ redisMesh, clusterAdapter, nodeId, ttlSec } = {}) {
    this.redis = redisMesh;
    this.clusterAdapter = clusterAdapter || null;
    this.nodeId = nodeId || null;
    this.ttlSec = ttlSec || DEFAULT_TTL_SEC;
    this._localSubs = new Set();
    this._clusterSubId = null;
  }

  get connected() { return Boolean(this.redis && this.redis.connected); }
  get client() { return this.redis.client; }

  /**
   * Subscribe to denylist add/remove events. Fires for BOTH cluster-wide
   * pubsub messages AND local writes (the writing pod's own listeners
   * fire — same as streamEventsHub's emit/_fanOutLocal pattern).
   *
   * Handler signature: ({ action, arn, participantId, reason?, sourceNodeId? }) => void
   * action ∈ 'add' | 'remove'
   *
   * @returns {function} unsubscribe
   */
  subscribe(handler) {
    if (typeof handler !== 'function') return () => undefined;
    this._localSubs.add(handler);
    this._wireClusterSubscriber();
    return () => { this._localSubs.delete(handler); };
  }

  _wireClusterSubscriber() {
    if (this._clusterSubId || !this.clusterAdapter || !this.clusterAdapter.pubsub) return;
    this._clusterSubId = this.clusterAdapter.pubsub.subscribe(PUBSUB_TOPIC, (_topic, payload) => {
      if (!payload || typeof payload !== 'object') return;
      // Don't loop back our own publishes — local fanout already ran.
      if (payload.sourceNodeId && payload.sourceNodeId === this.nodeId) return;
      this._fanOutLocal(payload);
    });
  }

  _fanOutLocal(event) {
    for (const handler of this._localSubs) {
      try { handler(event); } catch (_) { /* swallow listener errors */ }
    }
  }

  /**
   * Add a (arn, participantId) to the denylist. Optionally cluster-publish
   * so every pod's watcher closes matching transports.
   *
   * @returns {Promise<boolean>} true if a new entry was written; false if
   *   already present (idempotent).
   */
  async add(arn, participantId, { reason, ttlSec, broadcast = true } = {}) {
    if (!this.connected || !arn || !participantId) return false;
    const ttl = ttlSec || this.ttlSec;
    const created = await this.client.set(
      denyKey(arn, participantId),
      reason || 'denied',
      { NX: true, EX: ttl },
    );
    if (!created) return false;
    const event = {
      action: 'add',
      arn,
      participantId,
      reason: reason || null,
      sourceNodeId: this.nodeId,
      at: Date.now(),
    };
    this._fanOutLocal(event);
    if (broadcast && this.clusterAdapter && this.clusterAdapter.pubsub) {
      try {
        const p = this.clusterAdapter.pubsub.publish(PUBSUB_TOPIC, event);
        if (p && typeof p.catch === 'function') p.catch(() => undefined);
      } catch (_) { /* swallow */ }
    }
    return true;
  }

  async remove(arn, participantId, { broadcast = true } = {}) {
    if (!this.connected || !arn || !participantId) return false;
    const n = await this.client.del(denyKey(arn, participantId));
    if (n === 0) return false;
    const event = {
      action: 'remove',
      arn,
      participantId,
      sourceNodeId: this.nodeId,
      at: Date.now(),
    };
    this._fanOutLocal(event);
    if (broadcast && this.clusterAdapter && this.clusterAdapter.pubsub) {
      try {
        const p = this.clusterAdapter.pubsub.publish(PUBSUB_TOPIC, event);
        if (p && typeof p.catch === 'function') p.catch(() => undefined);
      } catch (_) { /* swallow */ }
    }
    return true;
  }

  /** Read the denylist entry for an (arn, participantId). Null if absent. */
  async read(arn, participantId) {
    if (!this.connected || !arn || !participantId) return null;
    return this.client.get(denyKey(arn, participantId));
  }

  /** Boolean variant of `read` — convenience for the WHIP/WHEP admission-gate path. */
  async isDenied(arn, participantId) {
    return Boolean(await this.read(arn, participantId));
  }
}

DenyList.PUBSUB_TOPIC = PUBSUB_TOPIC;
DenyList.denyKey = denyKey;

module.exports = DenyList;
