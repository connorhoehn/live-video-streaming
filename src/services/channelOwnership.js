/**
 * ChannelOwnership — Redis-backed ARN → nodeId ownership map with TTL,
 * plus monotonic claim-epoch fencing (TD-6).
 *
 * Tracks which SFU pod currently owns a channel's live WHIP publish so that
 * other pods can 307-redirect ARN-scoped requests (WHIP DELETE, WHEP POST,
 * recording-config, etc.) to the owning pod.
 *
 * Key layout:
 *   channel:owner:<arn>  STRING = "<nodeId>",   EX <ttlSec>   ownership claim
 *   channel:epoch:<arn>  STRING = "<int>",      no-TTL        monotonic epoch
 *
 * Every successful claim() does an INCR on the epoch key; the returned
 * integer is the fencing token for the new claim. Mesh fan-out, recording
 * stamps, and any other ARN-scoped write should include the epoch in their
 * persisted state. A reader that observes a stamp with epoch < currentEpoch
 * has detected a stale-leader write — TD-6 enforcement is rough today
 * (counter increments via incDuplicateClaim) and tightens in phase 2 once
 * upstream fencing tokens land.
 *
 * Flow:
 *   - WHIP POST handler calls claim(arn) before creating the producer transport.
 *   - A per-arn refresh timer re-extends the TTL every ttlSec/2 seconds.
 *   - WHIP DELETE (or producer close) calls release(arn) + stops the timer.
 *   - A crashed pod's claim auto-expires within ttlSec.
 */
const log = require('../log').child({ subsystem: 'channel-ownership' });

class ChannelOwnership {
  constructor({ redisMesh, nodeId, ttlSec = 60 }) {
    this.redisMesh = redisMesh;
    this.nodeId = nodeId;
    this.ttlSec = ttlSec;
    // Per-arn refresh timers so release() can cancel them.
    this._refreshTimers = new Map();
  }

  _client() {
    if (!this.redisMesh || !this.redisMesh.connected) return null;
    return this.redisMesh.client;
  }

  _key(arn) {
    return `channel:owner:${arn}`;
  }

  _epochKey(arn) {
    return `channel:epoch:${arn}`;
  }

  /**
   * Claim ownership of `arn` for this node and start auto-refreshing.
   * Idempotent: re-calling extends the TTL and restarts the refresh timer.
   * Returns { ok, epoch } where epoch is the monotonic fencing token for
   * this claim (INCR'd on every claim across the cluster).
   */
  async claim(arn) {
    const client = this._client();
    if (!client) return { ok: false, epoch: null };
    try {
      // INCR first so a claim always advances the fence, even if SET fails.
      const epoch = await client.incr(this._epochKey(arn));
      await client.set(this._key(arn), this.nodeId, { EX: this.ttlSec });
      this._startRefresh(arn);
      return { ok: true, epoch };
    } catch (err) {
      log.warn({ arn, err: err.message }, 'claim failed');
      return { ok: false, epoch: null };
    }
  }

  /**
   * Read the current monotonic epoch for `arn`. Returns null if Redis is
   * unavailable. Returns 0 if no claim has ever been made.
   */
  async currentEpoch(arn) {
    const client = this._client();
    if (!client) return null;
    try {
      const v = await client.get(this._epochKey(arn));
      return v ? Number(v) : 0;
    } catch (err) {
      log.warn({ arn, err: err.message }, 'currentEpoch failed');
      return null;
    }
  }

  /** Re-extend the TTL. No-op if another node now owns the key. */
  async refresh(arn) {
    const client = this._client();
    if (!client) return false;
    try {
      // Only refresh if still owned by this node; otherwise stop refreshing.
      const owner = await client.get(this._key(arn));
      if (owner !== this.nodeId) {
        this._stopRefresh(arn);
        return false;
      }
      await client.expire(this._key(arn), this.ttlSec);
      return true;
    } catch (err) {
      log.warn({ arn, err: err.message }, 'refresh failed');
      return false;
    }
  }

  /** Release the claim (called on graceful stop). */
  async release(arn) {
    this._stopRefresh(arn);
    const client = this._client();
    if (!client) return false;
    try {
      // Only delete if still owned by us (avoid clobbering a successor's claim).
      const owner = await client.get(this._key(arn));
      if (owner === this.nodeId) {
        await client.del(this._key(arn));
      }
      return true;
    } catch (err) {
      log.warn({ arn, err: err.message }, 'release failed');
      return false;
    }
  }

  /**
   * Resolve current owner. Returns { nodeId, expires, epoch } or null if
   * unowned / Redis unavailable. The epoch is the most recently issued
   * fencing token for this ARN; callers writing ARN-scoped state should
   * stamp it so stale-leader writes can be detected later.
   */
  async resolve(arn) {
    const client = this._client();
    if (!client) return null;
    try {
      const [owner, ttl, epochStr] = await Promise.all([
        client.get(this._key(arn)),
        client.ttl(this._key(arn)),
        client.get(this._epochKey(arn)),
      ]);
      if (!owner) return null;
      const expires = ttl > 0 ? Date.now() + ttl * 1000 : null;
      const epoch = epochStr ? Number(epochStr) : 0;
      return { nodeId: owner, expires, epoch };
    } catch (err) {
      log.warn({ arn, err: err.message }, 'resolve failed');
      return null;
    }
  }

  /**
   * Validate that a write claiming epoch `presentedEpoch` for `arn` is not
   * stale. Returns true if the write is current; false if it's stale (and
   * increments the dcore_router_duplicate_claim_total counter so the
   * split-brain canary is visible in /metrics).
   *
   * Callers (recording lookup, mesh receive, etc.) should call this before
   * trusting a stamped value. A null `presentedEpoch` means "no epoch
   * stamped" — treat as stale by default to flush legacy un-stamped data.
   */
  async validateEpoch(arn, presentedEpoch) {
    const current = await this.currentEpoch(arn);
    if (current == null) return true; // Redis unreachable; cannot judge.
    const presented = Number(presentedEpoch);
    if (!Number.isFinite(presented) || presented <= 0) {
      // No stamp / invalid stamp: not necessarily duplicate, but log so
      // operators see legacy data. Don't increment the metric — that's
      // reserved for genuine epoch mismatch.
      return false;
    }
    if (presented < current) {
      try {
        const m = require('../observability/cluster-metrics');
        if (m && typeof m.incDuplicateClaim === 'function') m.incDuplicateClaim();
      } catch (_) {}
      return false;
    }
    return true;
  }

  _startRefresh(arn) {
    this._stopRefresh(arn);
    // Refresh at half the TTL so a missed tick still leaves one more window.
    const intervalMs = Math.max(5000, Math.floor((this.ttlSec * 1000) / 2));
    const t = setInterval(() => {
      this.refresh(arn).catch(() => {});
    }, intervalMs);
    if (t.unref) t.unref();
    this._refreshTimers.set(arn, t);
  }

  _stopRefresh(arn) {
    const t = this._refreshTimers.get(arn);
    if (t) {
      clearInterval(t);
      this._refreshTimers.delete(arn);
    }
  }

  /** Stop all refresh timers (called on shutdown). */
  stopAll() {
    for (const t of this._refreshTimers.values()) clearInterval(t);
    this._refreshTimers.clear();
  }

  /**
   * List the ARNs this node currently owns. Source of truth is the per-arn
   * refresh-timer Map: every successful claim() registers a timer, every
   * release() removes it, so the keys here mirror the channels we're
   * keeping alive in Redis. Used by graceful-drain to release on SIGTERM.
   */
  list() {
    return Array.from(this._refreshTimers.keys());
  }
}

module.exports = ChannelOwnership;
