'use strict';

const log = require('../log').child({ subsystem: 'channel-ownership-router' });

/**
 * ChannelOwnershipRouter — ResourceRouter-backed replacement for the Redis
 * ChannelOwnership service. Same interface (claim/release/resolve/list/etc.)
 * so callers don't change.
 *
 * Backed by distributed-core's ResourceRouter which uses Raft consensus for
 * ownership — no more Redis TTL races or stale-leader problems.
 *
 * Phase 2 of distributed-core integration (hub#2159).
 */
class ChannelOwnershipRouter {
  /**
   * @param {object} opts
   * @param {object} opts.router - distributed-core ResourceRouter instance
   * @param {string} opts.nodeId - this node's ID
   */
  constructor({ router, nodeId }) {
    if (!router) throw new Error('ChannelOwnershipRouter requires a ResourceRouter');
    if (!nodeId) throw new Error('ChannelOwnershipRouter requires a nodeId');
    this.router = router;
    this.nodeId = nodeId;
  }

  _resourceId(arn) {
    return `channels:${arn}`;
  }

  _arnFromResourceId(resourceId) {
    return resourceId.startsWith('channels:') ? resourceId.slice(9) : resourceId;
  }

  /**
   * Claim ownership of `arn` on this node.
   * Returns { ok, epoch } matching the Redis ChannelOwnership contract.
   */
  async claim(arn) {
    const resourceId = this._resourceId(arn);
    try {
      // If already owned locally, just return current handle info
      if (this.router.isLocal(resourceId)) {
        const owned = this.router.getOwnedResources();
        const handle = owned.find(h => (h.resourceId || h.entityId) === resourceId);
        const epoch = handle ? handle.version : 0;
        return { ok: true, epoch };
      }

      const handle = await this.router.claim(resourceId, {
        metadata: { nodeId: this.nodeId, claimedAt: Date.now() }
      });
      return { ok: true, epoch: handle.version };
    } catch (err) {
      // Already owned by another node — not an error, just can't claim
      if (err.message && err.message.includes('already')) {
        log.debug({ arn, err: err.message }, 'claim conflict (owned elsewhere)');
        return { ok: false, epoch: null };
      }
      log.warn({ arn, err: err.message }, 'claim failed');
      return { ok: false, epoch: null };
    }
  }

  /**
   * Release ownership. No-op if this node doesn't own it.
   */
  async release(arn) {
    const resourceId = this._resourceId(arn);
    try {
      if (!this.router.isLocal(resourceId)) return true;
      await this.router.release(resourceId);
      return true;
    } catch (err) {
      log.warn({ arn, err: err.message }, 'release failed');
      return false;
    }
  }

  /**
   * Resolve current owner. Returns { nodeId, expires, epoch } or null.
   * Compatible with Redis ChannelOwnership.resolve() shape.
   */
  async resolve(arn) {
    const resourceId = this._resourceId(arn);
    try {
      const target = await this.router.route(resourceId);
      if (!target) return null;
      return {
        nodeId: target.nodeId,
        expires: null, // ResourceRouter doesn't use TTL-based expiry
        epoch: 0       // caller can get epoch from handle if needed
      };
    } catch (err) {
      log.warn({ arn, err: err.message }, 'resolve failed');
      return null;
    }
  }

  /**
   * Refresh is a no-op — ResourceRouter doesn't use TTL.
   * Ownership persists until explicit release or node failure.
   */
  async refresh(arn) {
    const resourceId = this._resourceId(arn);
    return this.router.isLocal(resourceId);
  }

  /**
   * Current epoch (fencing token) for an ARN.
   * Uses ResourceHandle.version as the monotonic epoch.
   */
  async currentEpoch(arn) {
    const resourceId = this._resourceId(arn);
    try {
      const all = this.router.getAllResources();
      const handle = all.find(h => (h.resourceId || h.entityId) === resourceId);
      return handle ? handle.version : 0;
    } catch (err) {
      log.warn({ arn, err: err.message }, 'currentEpoch failed');
      return null;
    }
  }

  /**
   * Validate that a presented epoch is still current.
   * Stale if presented < current version.
   */
  async validateEpoch(arn, presentedEpoch) {
    const current = await this.currentEpoch(arn);
    if (current == null) return true; // can't validate, assume ok
    const presented = Number(presentedEpoch);
    if (!Number.isFinite(presented) || presented <= 0) return false;
    if (presented < current) {
      try {
        const m = require('../observability/cluster-metrics');
        if (m && typeof m.incDuplicateClaim === 'function') m.incDuplicateClaim();
      } catch (_) {}
      return false;
    }
    return true;
  }

  /**
   * List ARNs owned by this node. Replaces the refresh-timer-based list
   * from Redis ChannelOwnership.
   */
  list() {
    try {
      const owned = this.router.getOwnedResources();
      return owned
        .filter(h => {
          const id = h.resourceId || h.entityId;
          return id && id.startsWith('channels:');
        })
        .map(h => this._arnFromResourceId(h.resourceId || h.entityId));
    } catch (err) {
      log.warn({ err: err.message }, 'list failed');
      return [];
    }
  }

  /**
   * Stop — no-op since ResourceRouter lifecycle is managed by ClusterAdapter.
   */
  stopAll() {}
}

module.exports = ChannelOwnershipRouter;
