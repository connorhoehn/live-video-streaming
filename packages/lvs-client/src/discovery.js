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
   * @param {typeof WebSocket} [opts.WebSocketImpl]
   * @param {number} [opts.reconnectMs]
   */
  constructor(opts) {
    super();
    this._httpOrigin = opts.httpOrigin;
    this._channelArn = opts.channelArn;
    this._token = opts.token;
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
  }

  start() {
    if (this._ws || this._stopped) return Promise.resolve();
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
        try {
          ws.send(JSON.stringify({
            type: 'subscribe-channel',
            channelArn: this._channelArn,
            participantId: this._participantId,
            token: this._token,
          }));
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
