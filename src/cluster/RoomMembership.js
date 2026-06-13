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
const SCAN_PATTERN = `${KEY_SET_PREFIX}*`;
const SCAN_COUNT = 100;
// Default cadence for the cluster-wide dead-pod sweep. Tombstone TTL
// (ttlSec*2 = 120s by default) is the conservative upper bound; the
// sweep is meant to shrink that window down to ~one tick after
// FailureDetector marks a peer DEAD (~6s). 30s keeps the SREM
// volume cheap on a million-arn deployment while still being well
// inside the gateway's tolerance for mid-call fan-out drift.
const DEFAULT_SWEEP_INTERVAL_MS = 30 * 1000;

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
   * @param {object} [opts.coordination] Cluster coordination façade exposing
   *                                `getMembers()` for the dead-pod sweep.
   *                                Optional — the sweep is a no-op without it.
   * @param {number} [opts.sweepIntervalMs] Cluster-sweep cadence. Defaults
   *                                to 30s.
   */
  constructor({ redis, nodeId, ttlSec = 60, log, coordination, sweepIntervalMs } = {}) {
    this.redis = redis || null;
    this.nodeId = nodeId || null;
    this.ttlSec = Number.isFinite(ttlSec) && ttlSec > 0 ? ttlSec : 60;
    this.log = log || defaultLog;
    this.coordination = coordination || null;
    this.sweepIntervalMs = Number.isFinite(sweepIntervalMs) && sweepIntervalMs > 0
      ? sweepIntervalMs
      : DEFAULT_SWEEP_INTERVAL_MS;
    this._closed = false;
    // Track arns this pod has self-marked so the periodic sweep can
    // refresh tombstones for long-lived WHEP sessions. Without this,
    // a session that outlives ttlSec*2 (the tombstone EX) gets lazy-
    // GC'd from the viewer SET while the viewer is still live, and
    // the mesh layer stops fan-out to this pod mid-call.
    this._selfMarks = new Set();
    this._refreshTimer = null;
    this._sweepTimer = null;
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

  /**
   * Begin the cluster-wide dead-pod sweep. This MUST only be started on
   * the leader pod (via SingletonManager) so we don't have N pods
   * SCANning the same key space.
   *
   * Idempotent — safe to call repeatedly.
   *
   * @returns {void}
   */
  startClusterSweep() {
    if (this._sweepTimer || this._closed) return;
    const intervalMs = Math.max(1000, this.sweepIntervalMs);
    this._sweepTimer = setInterval(() => {
      this._runClusterSweep().catch((err) => {
        this.log.warn({ err: err && err.message }, 'cluster sweep tick threw');
      });
    }, intervalMs);
    if (typeof this._sweepTimer.unref === 'function') {
      this._sweepTimer.unref();
    }
    this.log.info({ intervalMs }, 'cluster sweep started');
  }

  /**
   * Stop the cluster-wide dead-pod sweep. Idempotent.
   *
   * @returns {void}
   */
  stopClusterSweep() {
    if (this._sweepTimer) {
      clearInterval(this._sweepTimer);
      this._sweepTimer = null;
      this.log.info('cluster sweep stopped');
    }
  }

  /**
   * Cluster-wide dead-pod sweep. Runs on the leader pod only.
   *
   *   1. Snapshot the ALIVE pod IDs via `coordination.getMembers()`.
   *   2. SCAN `lvs:room-viewers:*` (cursor-paged, COUNT=100) for every
   *      per-arn viewer SET in the cluster.
   *   3. For each SET, `sMembers` and compute the set of pod IDs that
   *      aren't in the ALIVE snapshot — those are evicted via SREM.
   *
   * Redis-unavailable, coordination-missing, or alive-snapshot-empty
   * are all no-ops (we never SREM with an empty ALIVE set — that would
   * wipe every viewer entry during a transient gossip blip).
   *
   * Returns the per-tick stats delta for diagnostics + tests.
   *   { scanned, evicted, errors, completed }
   */
  async _runClusterSweep() {
    const delta = { scanned: 0, evicted: 0, errors: 0, completed: false };
    if (!this._ready()) return delta;
    if (!this.coordination || typeof this.coordination.getMembers !== 'function') {
      return delta;
    }

    let members;
    try {
      members = await this.coordination.getMembers();
    } catch (err) {
      this.log.warn({ err: err && err.message }, 'cluster sweep: getMembers failed');
      delta.errors += 1;
      return delta;
    }
    if (!Array.isArray(members) || members.length === 0) {
      // Empty member list means gossip is uninitialized or fully
      // partitioned. Either way, treating "everyone is dead" would be
      // wrong — bail out, the next tick will retry.
      return delta;
    }
    const aliveIds = new Set();
    for (const m of members) {
      if (m && typeof m.id === 'string' && m.id) aliveIds.add(m.id);
    }
    if (aliveIds.size === 0) return delta;

    const client = this.redis.client;
    let cursor = '0';
    do {
      let reply;
      try {
        reply = await this._scan(client, cursor);
      } catch (err) {
        this.log.warn({ err: err && err.message, cursor }, 'cluster sweep: SCAN failed');
        delta.errors += 1;
        return delta;
      }
      cursor = reply.cursor;
      const keys = reply.keys || [];
      for (const setKey of keys) {
        delta.scanned += 1;
        const arn = setKey.startsWith(KEY_SET_PREFIX)
          ? setKey.slice(KEY_SET_PREFIX.length)
          : null;
        if (!arn) continue;
        let podIds;
        try {
          podIds = await client.sMembers(setKey);
        } catch (err) {
          this.log.warn({ err: err && err.message, setKey }, 'cluster sweep: sMembers failed');
          delta.errors += 1;
          continue;
        }
        if (!podIds || podIds.length === 0) continue;

        const stale = [];
        for (const pod of podIds) {
          if (!aliveIds.has(pod)) stale.push(pod);
        }
        if (stale.length === 0) continue;

        for (const pod of stale) {
          try {
            await client.sRem(setKey, pod);
            // Also clear the tombstone so a slow-to-die pod whose
            // tombstone hasn't expired yet doesn't get re-added by a
            // stale getViewerPodsForArn read between sweeps.
            try { await client.del(this._tombKey(arn, pod)); } catch (_) { /* */ }
            delta.evicted += 1;
            this._incEvictedMetric();
            this.log.info({ arn, podId: pod, reason: 'dead-pod-sweep' }, 'evicted dead pod from viewer SET');
          } catch (err) {
            this.log.warn({ err: err && err.message, arn, pod }, 'cluster sweep: sRem failed');
            delta.errors += 1;
          }
        }
      }
    } while (cursor !== '0' && !this._closed);

    delta.completed = cursor === '0';
    return delta;
  }

  /**
   * SCAN one cursor page. Supports node-redis v5
   * (`scan(cursor, { MATCH, COUNT })` → `{ cursor, keys }`) and the
   * ioredis-style positional-arg fallback used in other sweepers in
   * this repo (recording-gc, webhookDispatcher).
   */
  async _scan(client, cursor) {
    if (typeof client.scan !== 'function') {
      throw new Error('redis client missing SCAN support');
    }
    let reply;
    try {
      reply = await client.scan(cursor, { MATCH: SCAN_PATTERN, COUNT: SCAN_COUNT });
    } catch (err) {
      try {
        reply = await client.scan(cursor, 'MATCH', SCAN_PATTERN, 'COUNT', SCAN_COUNT);
      } catch (_) {
        throw err;
      }
    }
    if (Array.isArray(reply)) {
      return { cursor: String(reply[0]), keys: reply[1] || [] };
    }
    return { cursor: String(reply.cursor), keys: reply.keys || [] };
  }

  // Defensive metric increment — observability module may not be loaded
  // (e.g. in unit tests using the fake redis). Swallow load/lookup
  // failures so the sweep never crashes on metric wiring.
  _incEvictedMetric() {
    try {
      const cm = require('../observability/cluster-metrics');
      if (cm && typeof cm.incRoomMembershipDeadPodEvicted === 'function') {
        cm.incRoomMembershipDeadPodEvicted(this.nodeId);
      }
    } catch (_) { /* */ }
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
      //
      // Pipelined EXISTS — 1 round-trip instead of N sequential. At
      // P=1000 pods this turns a per-producer-event 1s blocker into
      // single-digit ms.
      let existsResults;
      try {
        const pipe = client.multi();
        for (const pod of members) pipe.exists(this._tombKey(arn, pod));
        existsResults = await pipe.exec();
      } catch (err) {
        // Pipeline-level failure (connection drop, etc). Treat all as
        // alive — better to over-fan than to strand pods on a Redis blip.
        this.log.warn({ err: err && err.message, arn, count: members.length },
          'tombstone pipeline EXISTS failed; assuming all alive');
        for (const pod of members) alive.add(pod);
        return alive;
      }
      for (let i = 0; i < members.length; i++) {
        const pod = members[i];
        // node-redis v4 multi().exec() returns the raw reply array;
        // EXISTS returns 0/1 (number) per entry.
        const reply = existsResults[i];
        const exists = typeof reply === 'number' ? reply : Number(reply) || 0;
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
    if (this._sweepTimer) {
      clearInterval(this._sweepTimer);
      this._sweepTimer = null;
    }
    this._selfMarks.clear();
  }
}

module.exports = RoomMembership;
// @private — SCAN_PATTERN, SCAN_COUNT, DEFAULT_SWEEP_INTERVAL_MS are internal
// defaults. Tests tune sweep cadence via constructor opts.sweepIntervalMs.
