// Channel-reaper singleton worker.
//
// Periodically prunes ephemeral channels that no live pod has claimed
// ownership of for longer than `olderThanMs`.
//
// Only channels created through the sessions API (POST /api/sessions —
// hangouts and DMs) are ever deleted. They are identified positively by
// their SessionStore record (`session:<arn>`), which that route writes next
// to the channel and which is only deleted together with the channel
// (session hard-end, or this reaper). A channel without a session record —
// anything created by POST /api/channels, e.g. a broadcast channel whose ARN
// and stream key were handed to an encoder days before its first publish —
// is never deleted here, however old and idle it is. So are channels whose
// provenance cannot be read (SessionStore not wired or disconnected, read
// error). The admin endpoint at src/api/admin/channels.js stays available
// for deliberate operator pruning.
//
// Ownership signal: ChannelRouter.readLeaseOwner(arn), which reads the
// fenced channel-owner lease (FencedLeaseStore). No lease ⇒ no pod owns
// the channel. Without a channelRouter ownership cannot be confirmed, so
// every channel is kept. Combined with `channel.createdAt > olderThan` it's a strong
// "ghost" signal.
//
// Zombie-sweep (state-machine P0 / AUDIT-STATE-MACHINES-2026-06-13 #3):
// On each tick, also walks ChannelRouter._claims for any locally-owned
// channel that has been CLAIMED for > ZOMBIE_TIMEOUT_MS with no active
// producer in that room. Those are zombie leases left by WHIP clients
// that dropped the connection before SDP negotiation completed. Without
// this sweep, the lease heartbeats indefinitely and placement continues
// to 307 new WHIPs to the owning pod, which replies NO_PRODUCERS.
//
// Run model: the ghost-channel tick is registered with SingletonManager
// alongside RecordingGc — only the elected leader runs it; on leader change
// the worker stops on the old leader and starts on the new one. The
// zombie-sweep is different: it walks THIS pod's in-memory claims, so it
// must run on every pod. It is armed at construction (whenever a
// channelRouter is wired) on its own timer, independent of start()/stop(),
// and cleared only by shutdown().

'use strict';

const log = require('../log').child({ subsystem: 'channel-reaper' });

const DEFAULT_OLDER_THAN_MS = parseInt(process.env.CHANNEL_REAPER_OLDER_THAN_MS || String(4 * 60 * 60 * 1000), 10); // 4h
const DEFAULT_TICK_MS       = parseInt(process.env.CHANNEL_REAPER_TICK_MS       || String(5 * 60 * 1000), 10);      // 5m
const DEFAULT_LIMIT         = parseInt(process.env.CHANNEL_REAPER_LIMIT         || '500', 10);

// Zombie-sweep constants. Override via env vars for testing / tuning.
// ZOMBIE_TIMEOUT_MS must be > the WHIP SDP round-trip P99 (empirically
// <5s) so healthy slow negotiators are not swept. 60s is conservative.
const DEFAULT_ZOMBIE_SWEEP_INTERVAL_MS = parseInt(
  process.env.CHANNEL_REAPER_ZOMBIE_SWEEP_INTERVAL_MS || '30000', 10); // 30s
const DEFAULT_ZOMBIE_TIMEOUT_MS = parseInt(
  process.env.CHANNEL_REAPER_ZOMBIE_TIMEOUT_MS || '60000', 10);        // 60s

class ChannelReaper {
  /**
   * @param {object} opts
   * @param {object} opts.channelStore      - must expose .list(), .delete(arn), .redis.client
   * @param {object} [opts.sessionStore]    - SessionStore. Required for any deletion: only channels
   *                                          with a session record are candidates, and then only
   *                                          when sessionStore.isReapable(sid) — sessions with live
   *                                          participants OR recent activity are preserved.
   * @param {object} [opts.channelRouter]   - optional; ChannelRouter instance. When present, the
   *                                          zombie-sweep walks channelRouter._claims and calls
   *                                          channelRouter.release(arn) for zombie leases.
   * @param {object} [opts.roomManager]     - optional; RoomManager instance. When present, used
   *                                          by the zombie-sweep to confirm no active producer
   *                                          exists before releasing a zombie lease.
   * @param {number} [opts.olderThanMs]     - age threshold; default 4h
   * @param {number} [opts.tickMs]          - sweep cadence; default 5m
   * @param {number} [opts.limit]           - max deletions per tick; default 500
   * @param {number} [opts.zombieSweepIntervalMs] - how often to run the zombie-sweep; default 30s
   * @param {number} [opts.zombieTimeoutMs] - how long a claim must be held without a producer
   *                                          before it is considered a zombie; default 60s
   * @param {boolean} [opts.localZombieSweep=true] - arm the per-pod zombie-sweep timer at
   *                                          construction when a channelRouter is wired
   * @param {function} [opts.now]           - test seam; defaults to Date.now
   */
  constructor({
    channelStore,
    sessionStore,
    channelRouter,
    roomManager,
    olderThanMs,
    tickMs,
    limit,
    zombieSweepIntervalMs,
    zombieTimeoutMs,
    localZombieSweep = true,
    now = () => Date.now(),
  } = {}) {
    this.channelStore = channelStore || null;
    this.sessionStore = sessionStore || null;
    this.channelRouter = channelRouter || null;
    this.roomManager = roomManager || null;
    this.olderThanMs = Number.isFinite(olderThanMs) ? olderThanMs : DEFAULT_OLDER_THAN_MS;
    this.tickMs = Number.isFinite(tickMs) ? tickMs : DEFAULT_TICK_MS;
    this.limit = Number.isFinite(limit) ? limit : DEFAULT_LIMIT;
    this.zombieSweepIntervalMs = Number.isFinite(zombieSweepIntervalMs)
      ? zombieSweepIntervalMs : DEFAULT_ZOMBIE_SWEEP_INTERVAL_MS;
    this.zombieTimeoutMs = Number.isFinite(zombieTimeoutMs)
      ? zombieTimeoutMs : DEFAULT_ZOMBIE_TIMEOUT_MS;
    this.now = now;
    this.timer = null;
    this._zombieTimer = null;
    this.stats = {
      runs: 0, deleted: 0, kept: 0, errors: 0, sessionKept: 0, provenanceKept: 0, zombiesReleased: 0,
    };
    if (localZombieSweep) this.startZombieSweep();
  }

  _isReady() {
    const cs = this.channelStore;
    return Boolean(cs && cs.redis && cs.redis.client && typeof cs.list === 'function' && typeof cs.delete === 'function');
  }

  /** Lease owner for `arn` through the router; throws when unknowable. */
  async _readOwner(arn) {
    const cr = this.channelRouter;
    if (!cr || typeof cr.readLeaseOwner !== 'function') {
      throw new Error('channel-reaper: no channelRouter to read ownership from');
    }
    return cr.readLeaseOwner(arn);
  }

  /**
   * One sweep. Returns the per-tick delta. Idempotent: safe to call
   * concurrently across pods — SingletonManager guarantees only one
   * leader pod actually invokes us, so we don't need our own lock.
   */
  async runOnce() {
    const delta = { deleted: 0, kept: 0, errors: 0 };
    if (!this._isReady()) return delta;

    const cutoff = this.now() - this.olderThanMs;

    let channels;
    try { channels = await this.channelStore.list(); }
    catch (e) {
      log.warn({ err: e.message }, 'channelStore.list failed');
      delta.errors += 1;
      this.stats.errors += 1;
      return delta;
    }

    const candidates = [];
    for (const ch of channels) {
      const arn = ch && ch.arn;
      if (!arn) continue;
      const createdAtMs = ch.createdAt ? Date.parse(ch.createdAt) : NaN;
      if (!Number.isFinite(createdAtMs) || createdAtMs >= cutoff) {
        delta.kept += 1;
        continue;
      }
      let owner = null;
      try { owner = await this._readOwner(arn); }
      catch (_) { delta.kept += 1; continue; } // fail-safe: keep when ownership is unknowable
      if (owner) { delta.kept += 1; continue; }

      // Provenance gate: only a channel with a session record is known to
      // be ephemeral. No record, no SessionStore, or an unreadable record
      // means the channel may be pre-provisioned — keep it.
      const ss = this.sessionStore;
      if (!ss || !ss.connected || typeof ss.read !== 'function') {
        delta.kept += 1;
        this.stats.provenanceKept += 1;
        continue;
      }
      let session = null;
      try { session = await ss.read(arn); }
      catch (_) { delta.kept += 1; this.stats.provenanceKept += 1; continue; }
      if (!session) {
        delta.kept += 1;
        this.stats.provenanceKept += 1;
        continue;
      }

      // Liveness gate: a session with participants OR lastActiveAt within
      // idleTtl is kept even if the publisher's owner lease expired — a
      // brief WHIP stall after a publisher rejoin must not race the reaper.
      let reapable;
      try { reapable = await ss.isReapable(arn, { now: this.now() }); }
      catch (_) { reapable = false; } // fail-safe: keep when liveness is unknowable
      if (!reapable) {
        delta.kept += 1;
        this.stats.sessionKept += 1;
        continue;
      }

      candidates.push({ arn, createdAt: ch.createdAt });
      if (candidates.length >= this.limit) break;
    }

    for (const c of candidates) {
      try {
        await this.sessionStore.end(c.arn).catch(() => undefined);
        await this.channelStore.delete(c.arn);
        delta.deleted += 1;
      } catch (e) {
        log.warn({ arn: c.arn, err: e.message }, 'channel delete failed');
        delta.errors += 1;
      }
    }

    if (delta.deleted > 0 || delta.errors > 0) {
      log.info({ delta, olderThanMs: this.olderThanMs }, 'reap tick complete');
    }
    this.stats.runs += 1;
    this.stats.deleted += delta.deleted;
    this.stats.kept   += delta.kept;
    this.stats.errors += delta.errors;
    return delta;
  }

  /**
   * Zombie-sweep: walk locally-owned channel claims and release any that
   * have been held for > zombieTimeoutMs without an active producer in
   * the corresponding room. Safe to run concurrently with runOnce().
   *
   * Returns a summary delta for unit tests:
   *   { released: number, skipped: number }
   *
   * Invariants:
   *   - No-op when channelRouter or channelRouter._claims is absent.
   *   - A claim WITH at least one participant holding at least one producer
   *     is never released, regardless of age.
   *   - A claim younger than zombieTimeoutMs is never released.
   *   - Running the sweep twice in a row is safe (second pass sees no
   *     eligible claims because the first already released them).
   */
  async runZombieSweep() {
    const delta = { released: 0, skipped: 0 };
    const cr = this.channelRouter;
    if (!cr || !(cr._claims instanceof Map) || cr._claims.size === 0) return delta;

    const nowMs = this.now();
    const cutoff = nowMs - this.zombieTimeoutMs;

    // Snapshot the claim keys so mutations inside the loop (release() deletes
    // from _claims) don't upset the iterator.
    const claimEntries = [...cr._claims.entries()];

    for (const [arn, claim] of claimEntries) {
      // Must be held for at least zombieTimeoutMs.
      if (!claim || !Number.isFinite(claim.claimedAt) || claim.claimedAt > cutoff) {
        delta.skipped += 1;
        continue;
      }

      // Check whether the room has any active producer.
      if (this._hasActiveProducer(arn)) {
        delta.skipped += 1;
        continue;
      }

      // This is a zombie — release and tick the metric.
      const heldMs = nowMs - claim.claimedAt;
      log.warn({ arn, heldMs, zombieTimeoutMs: this.zombieTimeoutMs },
        'zombie-sweep: releasing CLAIMED lease with no producer');
      try {
        await cr.release(arn);
        delta.released += 1;
        this.stats.zombiesReleased += 1;
        try {
          const metrics = require('../observability/metrics');
          if (typeof metrics.incZombieChannelReleased === 'function') {
            metrics.incZombieChannelReleased();
          }
        } catch (_) { /* metrics best-effort */ }
      } catch (err) {
        log.warn({ arn, err: err && err.message }, 'zombie-sweep: release failed');
      }
    }

    if (delta.released > 0) {
      log.info({ delta }, 'zombie-sweep tick complete');
    }
    return delta;
  }

  /**
   * Returns true iff `arn` has at least one active producer in the room —
   * meaning a participant with a non-empty `producers` Map.
   *
   * Uses `roomManager.getRoom(arn)` which is the authoritative in-process
   * view (no Redis round-trip needed). Fails safe: if the roomManager is
   * absent or throws, we assume a producer MAY exist and return true so
   * the sweep never races a legitimate WHIP negotiation.
   *
   * @param {string} arn
   * @returns {boolean}
   */
  _hasActiveProducer(arn) {
    const rm = this.roomManager;
    if (!rm || typeof rm.getRoom !== 'function') {
      // No roomManager wired — fail safe; do not release.
      return true;
    }
    let room;
    try { room = rm.getRoom(arn); }
    catch (_) { return true; } // defensive
    if (!room) return false;  // room doesn't exist → no producers
    // Walk participants; any with at least one producer → not a zombie.
    if (room.participants && typeof room.participants.values === 'function') {
      for (const p of room.participants.values()) {
        if (p && p.producers && p.producers.size > 0) return true;
      }
    }
    return false;
  }

  /**
   * Arm the per-pod zombie-sweep timer. Runs on every pod regardless of
   * singleton leadership, because each pod can only see its own claims.
   * Idempotent; a no-op without a channelRouter.
   */
  startZombieSweep() {
    if (this._zombieTimer || !this.channelRouter) return;
    this._zombieTimer = setInterval(
      () => this.runZombieSweep().catch(() => {}),
      this.zombieSweepIntervalMs
    );
    if (typeof this._zombieTimer.unref === 'function') this._zombieTimer.unref();
  }

  stopZombieSweep() {
    if (this._zombieTimer) {
      clearInterval(this._zombieTimer);
      this._zombieTimer = null;
    }
  }

  // Leader-only ghost-channel tick (SingletonManager calls start/stop).
  start() {
    if (this.timer) return;
    if (!this._isReady()) {
      log.warn('channelStore.redis absent — start() is a no-op');
      return;
    }
    log.info({
      tickMs: this.tickMs,
      olderThanMs: this.olderThanMs,
    }, 'reaper start');
    // Don't fire immediately — pods need to settle. First tick fires after tickMs.
    this.timer = setInterval(
      () => this.runOnce().catch(() => {}),
      this.tickMs
    );
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  // Leadership lost: stop the ghost tick only. The per-pod zombie-sweep
  // keeps running — this pod still owns its claims.
  async stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      log.info('reaper stop');
    }
  }

  /** Process shutdown: stop both timers. */
  async shutdown() {
    this.stopZombieSweep();
    await this.stop();
  }
}

module.exports = ChannelReaper;
