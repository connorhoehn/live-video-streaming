// DenyListWatcher — listens for denylist add events and closes matching
// local transports. The cross-pod half of hub#1249's revocation story.
//
// Runs on every pod (NOT singleton — every pod must close ITS OWN
// local transports). Subscribes to the denylist's local+cluster fan-out
// once at start(). On 'add', iterates the local TransportManager and
// closes every transport in the entry's channel owned by the denylisted
// participantId (publisher and viewer; see _matchingTransports).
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

  /**
   * Local transports in `arn` that belong to the denied id: transports keyed
   * under it (and its `:screen` sub-publisher, when the id is a person rather
   * than a screen share), plus transports whose verified token identities
   * (`tokenIdentities`, stamped by WHIP/WHEP for participant-JWT callers —
   * viewers included) contain it. Other channels are never touched.
   */
  _matchingTransports(arn, participantId) {
    const tm = this.transportManager;
    const isScreen = participantId.endsWith(':screen');
    const ownsPid = (pid) => pid === participantId || (!isScreen && pid === `${participantId}:screen`);
    const out = [];
    if (tm.transports && typeof tm.transports.entries === 'function') {
      for (const [id, entry] of tm.transports.entries()) {
        if (!entry || entry.roomId !== arn) continue;
        const identities = Array.isArray(entry.tokenIdentities) ? entry.tokenIdentities : [];
        if (ownsPid(entry.participantId) || (!isScreen && identities.includes(participantId))) {
          out.push({ id, tokenIdentities: identities });
        }
      }
      return out;
    }
    const byPid = typeof tm.getTransportsByParticipant === 'function' ? tm.getTransportsByParticipant() : {};
    for (const [pid, list] of Object.entries(byPid || {})) {
      if (!ownsPid(pid)) continue;
      for (const t of list || []) {
        if (t && t.roomId === arn) out.push({ id: t.id, tokenIdentities: [] });
      }
    }
    return out;
  }

  /**
   * The denylist store is keyed by participant id, and a participant JWT
   * carries several (mid, per-call participantId, sub). When a denied id
   * matched a token-authenticated transport here, deny the token's other
   * identities too, so the same user cannot return with a re-minted token
   * under a new participantId. Entries are written NX, so the add events
   * they raise stop at the first round. A `:screen` kick stays scoped to the
   * screen share and is not extended.
   */
  async _extendToTokenIdentities(arn, participantId, matches, reason) {
    if (participantId.endsWith(':screen') || typeof this.denyList.add !== 'function') return;
    const extra = new Set();
    for (const t of matches) {
      for (const id of t.tokenIdentities) if (id && id !== participantId) extra.add(id);
    }
    for (const id of extra) {
      try {
        await this.denyList.add(arn, id, { reason: reason || 'denylist' });
      } catch (err) {
        this.stats.errors += 1;
        log.warn({ err: err.message, arn, id }, 'denylist identity extension failed');
      }
    }
  }

  async _closeMatching({ arn, participantId, reason }) {
    if (!arn || !participantId) return;
    const transports = this._matchingTransports(arn, participantId);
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
    // After the closes, so the cascaded add events find nothing left here.
    await this._extendToTokenIdentities(arn, participantId, transports, reason);
  }
}

module.exports = DenyListWatcher;
