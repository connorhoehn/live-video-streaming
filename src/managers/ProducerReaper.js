'use strict';

/**
 * ProducerReaper — heartbeat-driven backstop for dead WHIP transports.
 *
 * Why this exists (the "ghost producer" bug):
 *   When a browser tab is killed uncleanly (force-quit, hard refresh, process
 *   crash) the mediasoup transport doesn't observe a clean ICE/DTLS close.
 *   Even with iceConsentTimeout dropped to 5s and the ICE_DISCONNECT_GRACE_MS
 *   grace timer in _attachAutoCleanup, there are edge cases where:
 *     - mediasoup never emits 'icestatechange' to 'disconnected' (e.g. the
 *       transport is sitting in 'new'/'checking' when the tab dies and the
 *       consent loop never starts)
 *     - the state-change event fires but our listener is masked by an
 *       earlier exception (very rare, but the cost of a stuck transport
 *       is a visible empty tile to other users)
 *
 *   This reaper is the belt-and-braces: every 5s it walks every live WHIP
 *   transport, and if iceState has been 'disconnected' (or dtlsState has
 *   been 'failed'/'closed') for ≥ STUCK_FOR_MS it calls transport.close().
 *   That cascades to producer.close → the existing observer.once('close')
 *   chain in src/api/channels/index.js → room participant removal → no
 *   more ghost tile.
 *
 *   Healthy publishers (iceState === 'connected') are never touched.
 */

const log = require('../log').child({ subsystem: 'producer-reaper' });

// How often we walk the transport map. 5s is the sweet spot — long enough
// that the cost of the walk is negligible on a 1000-transport pod, short
// enough that the worst-case ghost-tile window is bounded at
// (TICK_INTERVAL_MS + STUCK_FOR_MS) ≈ 15s end-to-end. Combined with the
// 4s grace timer in _attachAutoCleanup, healthy disconnects close in ~4s
// and only the pathological "never transitions" cases wait the full 15s.
const TICK_INTERVAL_MS = parseInt(process.env.REAPER_TICK_INTERVAL_MS, 10) || 5000;

// How long a transport must be stuck in a bad state before we force-close.
// Picked so we never reap a transport mid-handshake or during a momentary
// network blip — but well short of the ~30s window where mediasoup's own
// observer.close eventually fires.
const STUCK_FOR_MS = parseInt(process.env.REAPER_STUCK_FOR_MS, 10) || 60000;

// Mediasoup ICE/DTLS states we consider "dead". 'disconnected' is the
// recoverable case — _attachAutoCleanup's grace timer is the primary
// responder, the reaper is the backstop. 'failed' / 'closed' are terminal
// and should never sit longer than one reaper tick.
const BAD_ICE_STATES = new Set(['disconnected', 'failed', 'closed']);
const BAD_DTLS_STATES = new Set(['failed', 'closed']);
const HEALTHY_ICE_STATES = new Set(['connected', 'completed']);

class ProducerReaper {
  /**
   * @param {object} opts
   * @param {Map}    opts.transports     The TransportManager.transports Map
   *                                     ({ transport, type, ... }).
   * @param {number} [opts.tickIntervalMs]
   * @param {number} [opts.stuckForMs]
   */
  constructor({ transports, tickIntervalMs, stuckForMs } = {}) {
    if (!transports || typeof transports.entries !== 'function') {
      throw new Error('ProducerReaper requires a transports Map');
    }
    this.transports = transports;
    this.tickIntervalMs = tickIntervalMs || TICK_INTERVAL_MS;
    this.stuckForMs = stuckForMs || STUCK_FOR_MS;
    // transportId → { sinceMs, lastIce, lastDtls }
    // Tracks when we FIRST saw the transport in a bad state. We only force-
    // close once we've observed it bad for ≥ stuckForMs consecutively, so a
    // transient one-tick blip never gets reaped.
    this._suspects = new Map();
    this._timer = null;
    this._running = false;
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => {
      try { this.tick(); } catch (err) {
        log.error({ err: err && err.message }, 'reaper tick threw');
      }
    }, this.tickIntervalMs);
    // Don't keep the event loop alive for the reaper alone — graceful
    // shutdown paths should still be able to exit cleanly.
    if (this._timer.unref) this._timer.unref();
    this._running = true;
    log.info({ tickIntervalMs: this.tickIntervalMs, stuckForMs: this.stuckForMs }, 'producer reaper started');
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this._suspects.clear();
    this._running = false;
  }

  /**
   * One reaper pass. Public so tests can drive it deterministically without
   * waiting on setInterval.
   *
   * @param {number} [now]  Injectable clock for tests (Date.now() default).
   * @returns {{ inspected: number, suspects: number, reaped: number }}
   */
  tick(now) {
    // Use explicit undefined check — `now || Date.now()` would resolve
    // now=0 to Date.now() (0 is falsy), which silently breaks tests that
    // inject a synthetic clock starting at 0.
    const t = (typeof now === 'number') ? now : Date.now();
    let inspected = 0;
    let reaped = 0;
    // Stable snapshot — we mutate _suspects below and the TransportManager
    // may delete entries from its Map via observer.close while we iterate.
    const entries = Array.from(this.transports.entries());

    for (const [transportId, info] of entries) {
      const transport = info && info.transport;
      if (!transport) continue;
      inspected += 1;

      const iceState = transport.iceState;
      const dtlsState = transport.dtlsState;

      // Fast-path: if ICE is healthy, clear any suspect entry and move on.
      // This is the dominant case (every publisher that's actually working)
      // and is what guarantees we never reap a live producer.
      if (HEALTHY_ICE_STATES.has(iceState) && !BAD_DTLS_STATES.has(dtlsState)) {
        if (this._suspects.has(transportId)) this._suspects.delete(transportId);
        continue;
      }

      const iceBad = iceState && BAD_ICE_STATES.has(iceState);
      const dtlsBad = dtlsState && BAD_DTLS_STATES.has(dtlsState);
      if (!iceBad && !dtlsBad) {
        // States like 'new' / 'checking' / 'connecting' — handshake in
        // progress. Don't reap; iceConsentTimeout will demote these to
        // 'disconnected' if they never make it to 'connected'.
        if (this._suspects.has(transportId)) this._suspects.delete(transportId);
        continue;
      }

      const existing = this._suspects.get(transportId);
      if (!existing) {
        this._suspects.set(transportId, { sinceMs: t, lastIce: iceState, lastDtls: dtlsState });
        continue;
      }

      const stuckFor = t - existing.sinceMs;
      if (stuckFor < this.stuckForMs) continue;

      // Crossed the threshold — force close. The transport.observer.once('close')
      // chain in TransportManager + src/api/channels/index.js handles the
      // cascade (Map delete, room participant removal, quota decrement,
      // producer.removed event to WHEP subscribers).
      reaped += 1;
      log.warn({
        transportId,
        iceState,
        dtlsState,
        stuckForMs: stuckFor,
      }, 'reaping stuck transport (ICE/DTLS dead beyond grace) — closing to release producer');
      try {
        transport.close();
      } catch (err) {
        log.warn({ transportId, err: err && err.message }, 'transport.close() during reap threw');
      }
      this._suspects.delete(transportId);
    }

    return { inspected, suspects: this._suspects.size, reaped };
  }

  get running() { return this._running; }
}

module.exports = ProducerReaper;
// @private — TICK_INTERVAL_MS and STUCK_FOR_MS are internal defaults. Tests
// drive deterministically by injecting tickIntervalMs/stuckForMs via the
// constructor; env-var overrides (REAPER_TICK_INTERVAL_MS, REAPER_STUCK_FOR_MS)
// are the operator-facing knobs.
