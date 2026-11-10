'use strict';

/**
 * Closes this pod's WHEP transports for a revoked viewer session.
 *
 * Runs on every pod: ViewerRevocations hands it each revoke (made here, heard
 * over the cluster pubsub, or found by the periodic resync) and it closes
 * the local consumer transports in that channel whose playback token named
 * the viewer with a version at or below the revoked one. whep.js records the
 * token's viewer on the transport-map entry as `playbackViewer`.
 */

const log = require('../log').child({ subsystem: 'viewer-revocation-watcher' });

class ViewerRevocationWatcher {
  /**
   * @param {object} opts
   * @param {object} opts.viewerRevocations  exposes subscribe(handler)
   * @param {object} opts.transportManager   exposes `.transports` Map and closeTransport(id)
   */
  constructor({ viewerRevocations, transportManager } = {}) {
    this.viewerRevocations = viewerRevocations || null;
    this.transportManager = transportManager || null;
    this._unsubscribe = null;
    this.stats = { revokes: 0, closed: 0, errors: 0 };
  }

  start() {
    if (this._unsubscribe || !this.viewerRevocations || !this.transportManager) return;
    this._unsubscribe = this.viewerRevocations.subscribe((event) => {
      this.handle(event).catch((err) => {
        this.stats.errors += 1;
        log.warn({ err: err.message }, 'viewer revocation handler threw');
      });
    });
  }

  stop() {
    if (this._unsubscribe) { this._unsubscribe(); this._unsubscribe = null; }
  }

  /** Transport ids in `arn` carrying a token for `viewerId` with version <= maxVersion. */
  matching(arn, viewerId, maxVersion) {
    const out = [];
    const transports = this.transportManager.transports;
    if (!transports || typeof transports.entries !== 'function') return out;
    for (const [id, entry] of transports.entries()) {
      const v = entry && entry.playbackViewer;
      if (!v || entry.roomId !== arn || v.viewerId !== viewerId) continue;
      if (v.viewerSessionVersion <= maxVersion) out.push(id);
    }
    return out;
  }

  async handle({ arn, viewerId, maxVersion } = {}) {
    if (!arn || !viewerId || !Number.isFinite(maxVersion)) return 0;
    this.stats.revokes += 1;
    let closed = 0;
    for (const id of this.matching(arn, viewerId, maxVersion)) {
      try {
        if (await this.transportManager.closeTransport(id)) closed += 1;
      } catch (err) {
        this.stats.errors += 1;
        log.warn({ err: err.message, transportId: id }, 'closing a revoked viewer transport failed');
      }
    }
    this.stats.closed += closed;
    if (closed > 0) log.info({ arn, viewerId, maxVersion, closed }, 'closed WHEP transports of a revoked viewer session');
    return closed;
  }
}

module.exports = ViewerRevocationWatcher;
