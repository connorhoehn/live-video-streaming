'use strict';

/**
 * PublishControlWatcher — closes this pod's producer transports of a
 * participant whose publishing was revoked (src/services/publishControl.js).
 *
 * Runs on every pod (each closes only its own transports). A revoke event
 * names the channel and every identity of the participant; a producer
 * transport in that channel matches when the id it publishes under (with any
 * `:screen` suffix removed) is one of them, or when the verified token
 * identities WHIP stamped on it (`tokenIdentities`) include one. Closing the
 * transport closes its producers, so peers get producer.removed and the
 * publisher's stream session, recording legs and quota slot end as for any
 * other unpublish. Viewer (WHEP) transports and stage sockets are not
 * touched: the participant stays in the stage as a subscriber.
 */

const log = require('../log').child({ subsystem: 'publish-control-watcher' });

function baseId(pid) {
  return typeof pid === 'string' && pid.endsWith(':screen') ? pid.slice(0, -':screen'.length) : pid;
}

class PublishControlWatcher {
  /**
   * @param {object} opts
   * @param {object} opts.publishControl    exposes subscribe(handler)
   * @param {object} opts.transportManager  transports Map + closeTransport(id)
   */
  constructor({ publishControl, transportManager } = {}) {
    this.publishControl = publishControl || null;
    this.transportManager = transportManager || null;
    this._unsubscribe = null;
    this._pending = new Set();
    this.stats = { revokes: 0, closed: 0, errors: 0 };
  }

  start() {
    if (this._unsubscribe || !this.publishControl || !this.transportManager) return;
    this._unsubscribe = this.publishControl.subscribe((event) => {
      if (!event || event.action !== 'revoke') return;
      const p = this.closePublisherTransports(event).catch((err) => {
        this.stats.errors += 1;
        log.warn({ err: err && err.message, arn: event.arn }, 'closing revoked publisher transports failed');
      });
      this._pending.add(p);
      p.finally(() => this._pending.delete(p));
    });
  }

  stop() {
    if (this._unsubscribe) { this._unsubscribe(); this._unsubscribe = null; }
  }

  /** Wait for closes already started (tests, request handlers). */
  async idle() {
    while (this._pending.size) await Promise.all([...this._pending]);
  }

  /** Producer transports on this pod in `arn` that belong to `identities`. */
  matchingTransports(arn, identities) {
    const ids = new Set(identities || []);
    const out = [];
    const tm = this.transportManager;
    if (!tm || !tm.transports || typeof tm.transports.entries !== 'function' || !ids.size) return out;
    for (const [id, entry] of tm.transports.entries()) {
      if (!entry || entry.roomId !== arn || entry.type !== 'producer') continue;
      const tokenIds = Array.isArray(entry.tokenIdentities) ? entry.tokenIdentities : [];
      if (ids.has(baseId(entry.participantId)) || tokenIds.some((t) => ids.has(t))) out.push(id);
    }
    return out;
  }

  async closePublisherTransports({ arn, identities, participantId }) {
    this.stats.revokes += 1;
    if (!arn) return 0;
    const ids = Array.isArray(identities) && identities.length ? identities : [participantId];
    let closed = 0;
    for (const id of this.matchingTransports(arn, ids)) {
      try {
        if (await this.transportManager.closeTransport(id)) closed += 1;
      } catch (err) {
        this.stats.errors += 1;
        log.warn({ err: err && err.message, transportId: id }, 'closing a revoked publisher transport failed');
      }
    }
    this.stats.closed += closed;
    if (closed) log.info({ arn, participantId, closed }, 'publish revoked: closed local publisher transports');
    return closed;
  }
}

module.exports = PublishControlWatcher;
