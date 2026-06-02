// DenyListWatcher — listens for denylist add events and closes matching
// local transports. The cross-pod half of hub#1249's revocation story.
//
// Runs on every pod (NOT singleton — every pod must close ITS OWN
// local transports). Subscribes to the denylist's local+cluster fan-out
// once at start(). On 'add', iterates the local TransportManager and
// closes every transport owned by the denylisted participantId.
//
// Idempotent: closing an already-closed transport is a no-op.
// Best-effort: a failed close is logged + counted but doesn't halt the
// sweep across other transports on the same pod.

'use strict';

const log = require('../log').child({ subsystem: 'denylist-watcher' });

class DenyListWatcher {
  /**
   * @param {object} opts
   * @param {object} opts.denyList          DenyList service (must expose .subscribe(handler))
   * @param {object} opts.transportManager  Must expose getTransportsByParticipant() + closeTransport(id)
   * @param {object} [opts.streamEventsHub] Optional — when present, fires
   *                                        `participant.disconnected` after closing transports
   *                                        so other channel subscribers learn.
   */
  constructor({ denyList, transportManager, streamEventsHub } = {}) {
    this.denyList = denyList || null;
    this.transportManager = transportManager || null;
    this.streamEventsHub = streamEventsHub || null;
    this._unsubscribe = null;
    this.stats = { adds: 0, removes: 0, closed: 0, errors: 0 };
  }

  _isReady() {
    return Boolean(
      this.denyList && typeof this.denyList.subscribe === 'function' &&
      this.transportManager && typeof this.transportManager.closeTransport === 'function',
    );
  }

  start() {
    if (this._unsubscribe || !this._isReady()) return;
    this._unsubscribe = this.denyList.subscribe((event) => {
      this._handle(event).catch((err) => {
        this.stats.errors += 1;
        log.warn({ err: err.message, event }, 'denylist event handler threw');
      });
    });
    log.info('denylist watcher started');
  }

  stop() {
    if (this._unsubscribe) {
      this._unsubscribe();
      this._unsubscribe = null;
    }
  }

  /**
   * One-shot handler. Public so tests can drive it directly without
   * setting up a real DenyList + pub/sub.
   */
  async _handle(event) {
    if (!event || typeof event !== 'object') return;
    if (event.action === 'add') {
      this.stats.adds += 1;
      await this._closeMatching(event);
    } else if (event.action === 'remove') {
      this.stats.removes += 1;
      // Removes don't trigger transport closes — by the time a remove
      // arrives, the original add already closed them. The participant
      // would need to re-join (mint a fresh token) to come back.
    }
  }

  async _closeMatching({ arn, participantId, reason }) {
    if (!arn || !participantId) return;
    const byPid = this.transportManager.getTransportsByParticipant();
    const transports = byPid[participantId] || [];
    if (transports.length === 0) {
      log.debug({ arn, participantId }, 'denylist add: no local transports to close');
      return;
    }
    let closed = 0;
    for (const t of transports) {
      try {
        const ok = await this.transportManager.closeTransport(t.id);
        if (ok) closed += 1;
      } catch (err) {
        this.stats.errors += 1;
        log.warn({ err: err.message, transportId: t.id }, 'denylist transport-close failed');
      }
    }
    this.stats.closed += closed;
    if (closed > 0) {
      log.info({ arn, participantId, closed, total: transports.length, reason }, 'denylist closed local transports');
      // Fan a participant.disconnected event so other channel subscribers
      // (Wave-5 stage-WS clients) learn the participant is gone. Mirrors
      // the admin-disconnect endpoint's emit.
      if (this.streamEventsHub && typeof this.streamEventsHub.emit === 'function') {
        try {
          this.streamEventsHub.emit(arn, 'participant.disconnected', {
            participantId,
            reason: reason || 'denylist',
            source: 'denylist',
          });
        } catch (_) { /* defensive */ }
      }
    }
  }
}

module.exports = DenyListWatcher;
