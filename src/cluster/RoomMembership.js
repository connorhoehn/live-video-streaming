/**
 * RoomMembership — per-channel viewer-presence registry, used as the data
 * source for selective producer fan-out in MeshPipeManager.
 *
 * Purpose
 * -------
 * `MeshPipeManager.fanOutProducer` historically piped every published
 * producer to every other pod in the cluster regardless of viewer
 * presence. The goal of this service is to give the mesh layer a
 * cheap lookup of "which pods currently have at least one WHEP
 * subscriber for <arn>?" so it can skip pods that hold zero viewers
 * and avoid wasting an inter-pod transport per-producer-per-pod.
 *
 * Storage layout (Redis)
 * ----------------------
 *   Set  `lvs:room-viewers:<arn>`              → pod IDs with >=1 viewer
 *   Key  `lvs:room-viewer:<arn>:<podId>`       → tombstone, EX = ttlSec*2
 *
 * Each `markPodHasViewerForArn` adds the pod to the SET and writes a
 * per-pod tombstone with `EX = ttlSec * 2`. The SET itself is NOT
 * TTL'd per member (Redis sets are all-or-nothing); we lazily GC stale
 * members on read by intersecting the SET with the surviving
 * tombstones inside `getViewerPodsForArn`. The 2× headroom means a
 * single missed refresh (e.g. a brief Redis blip mid-WHEP) doesn't
 * evict the pod, but a crashed pod whose tombstones expire really
 * does fall out within ~`ttlSec` of the second missed refresh.
 *
 * Caller contract (kept stable for agent A2 / MeshPipeManager):
 *   - markPodHasViewerForArn(arn, podId)   refreshes TTL on each call
 *   - unmarkPodHasViewerForArn(arn, podId) idempotent removal
 *   - getViewerPodsForArn(arn)             returns Set<podId>
 *   - close()                              best-effort cleanup hook
 *
 * Resilience
 * ----------
 * All methods tolerate redis being unavailable / not yet connected.
 * In that state writes become no-ops and reads return an empty Set —
 * the mesh layer's behavior must fall back to "fan out everywhere"
 * when this service can't answer, which is exactly the pre-existing
 * behavior. Errors are warn-logged once at call site, never thrown.
 */

'use strict';

const defaultLog = require('../log').child({ subsystem: 'room-membership' });

const KEY_SET_PREFIX = 'lvs:room-viewers:';      // SET of pod IDs per arn
const KEY_TOMB_PREFIX = 'lvs:room-viewer:';      // per-pod tombstone

class RoomMembership {
  /**
   * @param {object}  opts
   * @param {object}  opts.redis   RedisMeshState-style wrapper exposing
   *                                `.client` (node-redis) and `.connected`.
   * @param {string}  opts.nodeId  Local pod identifier (cached but the
   *                                public API takes podId explicitly so
   *                                MeshPipeManager can also query peers).
   * @param {number} [opts.ttlSec=60] Tombstone half-life. The Redis key
   *                                gets EX = ttlSec*2 so a single missed
   *                                refresh doesn't evict the pod.
   * @param {object} [opts.log]    Pino-style child logger.
   */
  constructor({ redis, nodeId, ttlSec = 60, log } = {}) {
    this.redis = redis || null;
    this.nodeId = nodeId || null;
    this.ttlSec = Number.isFinite(ttlSec) && ttlSec > 0 ? ttlSec : 60;
    this.log = log || defaultLog;
    this._closed = false;
    // Track arns this pod has self-marked so the periodic sweep can
    // refresh tombstones for long-lived WHEP sessions. Without this,
    // a session that outlives ttlSec*2 (the tombstone EX) gets lazy-
    // GC'd from the viewer SET while the viewer is still live, and
    // the mesh layer stops fan-out to this pod mid-call.
    this._selfMarks = new Set();
    this._refreshTimer = null;
  }

  /**
   * Begin periodic self-mark refresh. The sweep iterates this pod's
   * tracked self-marks every `ttlSec` ms and re-issues mark to refresh
   * the tombstone TTL — keeping long-running WHEP sessions visible to
   * the mesh layer past the initial 2× ttlSec window.
   *
   * Idempotent: calling start() twice is a no-op.
   */
  start() {
    if (this._refreshTimer || this._closed) return;
    const intervalMs = Math.max(1000, this.ttlSec * 1000);
    this._refreshTimer = setInterval(() => {
      this._refreshSelfMarks().catch(() => { /* swallowed at call site */ });
    }, intervalMs);
    if (typeof this._refreshTimer.unref === 'function') {
      this._refreshTimer.unref();
    }
  }

  async _refreshSelfMarks() {
    if (!this._ready() || !this.nodeId) return;
    // Snapshot to a list so we don't iterate a Set that may mutate via
    // unmark calls during the await chain. Stale entries (removed after
    // snapshot) refresh a tombstone for a doomed entry — harmless, the
    // next teardown unmark or natural TTL expiry resolves it.
    const arns = Array.from(this._selfMarks);
    for (const arn of arns) {
      // Don't re-add to _selfMarks if it was unmarked since snapshot.
      if (!this._selfMarks.has(arn)) continue;
      await this.markPodHasViewerForArn(arn, this.nodeId, { _internal: true });
    }
  }

  _ready() {
    return !this._closed
      && this.redis
      && this.redis.connected
      && this.redis.client;
  }

  _setKey(arn) {
    return `${KEY_SET_PREFIX}${arn}`;
  }

  _tombKey(arn, podId) {
    return `${KEY_TOMB_PREFIX}${arn}:${podId}`;
  }

  /**
   * Mark `podId` as having at least one WHEP viewer for `arn`. Refreshes
   * the per-pod tombstone TTL on every call — callers should invoke this
   * on every successful WHEP open AND on any later viewer-add event
   * (re-call is cheap; a single Redis SADD + SETEX round-trip).
   *
   * @param {string} arn
   * @param {string} podId
   * @returns {Promise<void>}
   */
  async markPodHasViewerForArn(arn, podId, _opts) {
    if (!arn || !podId) return;
    if (podId === this.nodeId) this._selfMarks.add(arn);
    if (!this._ready()) return;
    try {
      const client = this.redis.client;
      await client.sAdd(this._setKey(arn), podId);
      await client.setEx(this._tombKey(arn, podId), this.ttlSec * 2, '1');
    } catch (err) {
      this.log.warn({ err: err && err.message, arn, podId }, 'markPodHasViewerForArn failed');
    }
  }

  /**
   * Remove `podId` from the viewer set for `arn`. Idempotent — safe to
   * call multiple times (e.g. from both the WHEP DELETE handler and the
   * transport.observer.close path). Drops both the SET membership and
   * the tombstone so the lazy-GC pass on read won't keep resurrecting it.
   *
   * @param {string} arn
   * @param {string} podId
   * @returns {Promise<void>}
   */
  async unmarkPodHasViewerForArn(arn, podId) {
    if (!arn || !podId) return;
    if (podId === this.nodeId) this._selfMarks.delete(arn);
    if (!this._ready()) return;
    try {
      const client = this.redis.client;
      await client.sRem(this._setKey(arn), podId);
      await client.del(this._tombKey(arn, podId));
    } catch (err) {
      this.log.warn({ err: err && err.message, arn, podId }, 'unmarkPodHasViewerForArn failed');
    }
  }

  /**
   * Return the set of pod IDs currently believed to have at least one
   * WHEP viewer for `arn`. Performs lazy GC: any pod ID in the SET that
   * has no surviving tombstone is dropped (and SREM'd in the background)
   * before being returned.
   *
   * @param {string} arn
   * @returns {Promise<Set<string>>}
   */
  async getViewerPodsForArn(arn) {
    const empty = new Set();
    if (!arn) return empty;
    if (!this._ready()) return empty;
    try {
      const client = this.redis.client;
      const setKey = this._setKey(arn);
      const members = await client.sMembers(setKey);
      if (!members || members.length === 0) return empty;

      const alive = new Set();
      const stale = [];
      // Lazy GC: a tombstone EXPIREd means the pod missed two consecutive
      // refresh windows (TTL is ttlSec*2, refresh cadence is ttlSec).
      // Drop the SET membership so the next caller doesn't see the ghost.
      for (const pod of members) {
        let exists = 0;
        try {
          exists = await client.exists(this._tombKey(arn, pod));
        } catch (err) {
          // Treat probe failure as "still alive" — better to over-fan than
          // to silently strand a pod due to a per-key Redis error.
          this.log.warn({ err: err && err.message, arn, pod }, 'tombstone probe failed; assuming alive');
          alive.add(pod);
          continue;
        }
        if (exists) alive.add(pod);
        else stale.push(pod);
      }

      if (stale.length) {
        // Fire-and-forget the SREM cleanup. The caller already has the
        // truth in `alive`; we just don't want the ghosts to accumulate.
        client.sRem(setKey, stale).catch((err) => {
          this.log.warn({ err: err && err.message, arn, count: stale.length }, 'lazy GC sRem failed');
        });
      }

      return alive;
    } catch (err) {
      this.log.warn({ err: err && err.message, arn }, 'getViewerPodsForArn failed');
      return empty;
    }
  }

  /**
   * Best-effort cleanup. Marks the service closed so further mark/unmark
   * calls become no-ops. Does NOT scrub Redis state — that's handled by
   * tombstone expiry + the lazy-GC pass on read. Safe to call multiple
   * times.
   *
   * @returns {Promise<void>}
   */
  async close() {
    this._closed = true;
    if (this._refreshTimer) {
      clearInterval(this._refreshTimer);
      this._refreshTimer = null;
    }
    this._selfMarks.clear();
  }
}

module.exports = RoomMembership;
