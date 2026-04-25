/**
 * ChannelOwnership — Redis-backed ARN → nodeId ownership map with TTL.
 *
 * Tracks which SFU pod currently owns a channel's live WHIP publish so that
 * other pods can 307-redirect ARN-scoped requests (WHIP DELETE, WHEP POST,
 * recording-config, etc.) to the owning pod.
 *
 * Key layout:  channel:owner:<arn>  STRING = "<nodeId>", EX <ttlSec>
 *
 * Flow:
 *   - WHIP POST handler calls claim(arn) before creating the producer transport.
 *   - A per-arn refresh timer re-extends the TTL every ttlSec/2 seconds.
 *   - WHIP DELETE (or producer close) calls release(arn) + stops the timer.
 *   - A crashed pod's claim auto-expires within ttlSec.
 */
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

  /**
   * Claim ownership of `arn` for this node and start auto-refreshing.
   * Idempotent: re-calling extends the TTL and restarts the refresh timer.
   */
  async claim(arn) {
    const client = this._client();
    if (!client) return false;
    try {
      await client.set(this._key(arn), this.nodeId, { EX: this.ttlSec });
      this._startRefresh(arn);
      return true;
    } catch (err) {
      console.warn(`[OWNER] claim(${arn}) failed:`, err.message);
      return false;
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
      console.warn(`[OWNER] refresh(${arn}) failed:`, err.message);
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
      console.warn(`[OWNER] release(${arn}) failed:`, err.message);
      return false;
    }
  }

  /**
   * Resolve current owner. Returns { nodeId, expires } or null if unowned /
   * Redis unavailable.
   */
  async resolve(arn) {
    const client = this._client();
    if (!client) return null;
    try {
      const [owner, ttl] = await Promise.all([
        client.get(this._key(arn)),
        client.ttl(this._key(arn)),
      ]);
      if (!owner) return null;
      const expires = ttl > 0 ? Date.now() + ttl * 1000 : null;
      return { nodeId: owner, expires };
    } catch (err) {
      console.warn(`[OWNER] resolve(${arn}) failed:`, err.message);
      return null;
    }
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
