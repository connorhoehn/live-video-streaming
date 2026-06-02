import { httpToWs } from './sdp.js';
import { TypedEmitter } from './emitter.js';

/**
 * StageDiscovery — WebSocket bridge to the cluster's per-channel stream-events
 * bus. Surfaces typed events:
 *
 *   producer.added      / participant.published
 *   producer.removed    / participant.unpublished
 *   participant.left
 *   recording.state.changed
 *   audio.level
 *   error
 *
 * Reconnects automatically on transport close until `stop()` is called.
 */
export class StageDiscovery extends TypedEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.httpOrigin
   * @param {string} opts.channelArn
   * @param {string} opts.token
   * @param {string} opts.participantId  Local wire identity (used as `subscribe-channel` hint).
   * @param {() => string | Promise<string>} [opts.getAuthToken]  Async refresh hook.
   *        Called before each subscribe-channel handshake (initial + every
   *        reconnect), so the WS survives stage-token expiry (hub#1249).
   *        When absent, the static `opts.token` is used (back-compat).
   * @param {typeof WebSocket} [opts.WebSocketImpl]
   * @param {number} [opts.reconnectMs]
   */
  constructor(opts) {
    super();
    this._httpOrigin = opts.httpOrigin;
    this._channelArn = opts.channelArn;
    this._token = opts.token;
    this._getAuthToken = typeof opts.getAuthToken === 'function' ? opts.getAuthToken : null;
    this._participantId = opts.participantId;
    const WS = opts.WebSocketImpl
      || (typeof WebSocket !== 'undefined' ? WebSocket : null);
    if (!WS) {
      throw new Error('WebSocket is not available in this environment; pass options.WebSocketImpl');
    }
    this._WS = WS;
    this._reconnectMs = opts.reconnectMs ?? 1000;
    this._ws = null;
    this._reconnectTimer = null;
    this._stopped = false;
    // Most recent server-assigned eventId we've successfully observed. Sent
    // back in subscribe-channel on reconnect so the server can replay any
    // frames we missed during the gap (hub#1245).
    this._lastEventId = null;
  }

  async start() {
    if (this._ws || this._stopped) return;
    // Resolve a fresh token before each connection (including auto-reconnects
    // that call start() again on ws.onclose). Keeps the WS alive across
    // stage-token expiry — see hub#1249.
    let resolvedToken;
    try {
      resolvedToken = await this._resolveToken();
    } catch (err) {
      this.emit('error', err);
      throw err;
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const wsUrl = `${httpToWs(this._httpOrigin)}/api/channels/${encodeURIComponent(this._channelArn)}/ws`;
      let ws;
      try {
        ws = new this._WS(wsUrl);
      } catch (err) {
        reject(err);
        return;
      }
      this._ws = ws;

      ws.onopen = () => {
        const sub = {
          type: 'subscribe-channel',
          channelArn: this._channelArn,
          participantId: this._participantId,
          token: resolvedToken,
        };
        // Carry lastEventId across reconnects so the server can gap-replay
        // any frames we missed while the socket was down. Server tolerates
        // unknown / cross-pod ids gracefully (falls back to producer-state
        // replay), so it's safe to send even on the first connection of a
        // brand-new logical session — though _lastEventId will be null there.
        if (this._lastEventId) sub.lastEventId = this._lastEventId;
        try {
          ws.send(JSON.stringify(sub));
        } catch (err) {
          this.emit('error', err);
        }
        if (!settled) { settled = true; resolve(); }
      };

      ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); }
        catch (err) {
          this.emit('error', err);
          return;
        }
        // Track the most recent eventId we've successfully parsed. Includes
        // replayed frames (server stamps the same eventId on a replay) — that
        // way a second reconnect during the same gap doesn't ask the server
        // to re-replay frames already delivered.
        if (msg && typeof msg.eventId === 'string') {
          this._lastEventId = msg.eventId;
        }
        this._dispatch(msg);
      };

      ws.onerror = (err) => {
        this.emit('error', err && err.error ? err.error : err);
        if (!settled) { settled = true; reject(err); }
      };

      ws.onclose = () => {
        this._ws = null;
        if (this._stopped) return;
        this._reconnectTimer = setTimeout(() => {
          this._reconnectTimer = null;
          this.start().catch((err) => this.emit('error', err));
        }, this._reconnectMs);
      };
    });
  }

  stop() {
    this._stopped = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._ws) {
      try { this._ws.close(); } catch (_e) { /* */ }
      this._ws = null;
    }
    this.removeAllListeners();
  }

  async _resolveToken() {
    if (!this._getAuthToken) return this._token;
    const next = await this._getAuthToken();
    if (typeof next !== 'string' || !next) {
      throw new Error('StageDiscovery: getAuthToken returned an empty token');
    }
    return next;
  }

  _dispatch(msg) {
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
    switch (msg.type) {
      case 'producer.added':
      case 'participant.published':
        this.emit('producer.added', msg);
        break;
      case 'producer.removed':
      case 'participant.unpublished':
        this.emit('producer.removed', msg);
        break;
      case 'participant.left':
        this.emit('participant.left', msg);
        break;
      case 'producer.state-changed':
        // Producer-state envelope update (initial whitelist: { muted }).
        // Forward-compatible — payload.state is opaque to discovery; the
        // client layer maps it onto the right LvsTrack.
        this.emit('producer.state-changed', msg);
        break;
      case 'recording.state.changed':
        this.emit('recording.state.changed', msg);
        break;
      case 'audio.level':
      case 'audioLevel':
        this.emit('audio.level', msg);
        break;
      default:
        this.emit('message', msg);
        break;
    }
  }
}
