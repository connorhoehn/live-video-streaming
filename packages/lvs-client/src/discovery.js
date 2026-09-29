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
 *
 * Once the first `subscribed` ack has landed, the socket's own failures are
 * a transport condition, not an error: a close emits `transport` with
 * `'down'`, and the re-subscribe that ends the outage emits `'up'`. The
 * reconnect attempts in between (refused while the SFU restarts, a token
 * refresh that fails because platform-api is down with it) do not emit
 * `error` — the client folds the outage into its connection state instead
 * of apps reading a dropped socket as a fatal session error.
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
    // True once a `subscribed` ack has arrived: from then on a socket
    // failure is an outage (`transport`), not a start-up error.
    this._subscribedOnce = false;
    this._transportDown = false;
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
      if (!this._subscribedOnce) this.emit('error', err);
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
        // v3.1 (Agent 2 audit) — connect() no longer resolves on
        // onopen. It resolves on the `subscribed` ack so callers
        // (LvsClient.connect) treat the discovery WS as a true
        // barrier: any code that runs after `await connect()` can
        // safely assume the atomic producer snapshot has been
        // delivered. Previously, `connect()` resolved on onopen and
        // publishCamera() raced the per-frame replay, causing tab 4+
        // of a hangout to issue WHEPs against a not-yet-replayed
        // peer list.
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
        // v3.1 — resolve connect() on the `subscribed` ack. Even if
        // the server's producer snapshot is empty, the ack itself
        // proves the WS handshake (incl. JWT verify + room lookup)
        // completed. Per-frame producer.added still drives the
        // existing dispatch path; the snapshot is dispatched first
        // so callers see a complete view.
        if (msg && msg.type === 'subscribed' && !settled) {
          settled = true;
          this._subscribedOnce = true;
          if (this._transportDown) {
            this._transportDown = false;
            this.emit('transport', 'up');
          }
          resolve(msg);
        }
        this._dispatch(msg);
      };

      ws.onerror = (err) => {
        if (!this._subscribedOnce) this.emit('error', err && err.error ? err.error : err);
        if (!settled) { settled = true; reject(err); }
      };

      ws.onclose = () => {
        // A close that beat both the ack and an error (the server hung up
        // mid-handshake) must still settle the start.
        if (!settled) { settled = true; reject(new Error('stage socket closed before subscribed')); }
        if (this._ws === ws) this._ws = null;
        if (this._stopped) return;
        if (this._subscribedOnce && !this._transportDown) {
          this._transportDown = true;
          this.emit('transport', 'down');
        }
        this._scheduleReconnect();
      };
    });
  }

  _scheduleReconnect() {
    if (this._stopped || this._reconnectTimer) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this.start().catch((err) => {
        if (!this._subscribedOnce) { this.emit('error', err); return; }
        // A failure before the socket even opened (the token refresh
        // threw) has no onclose to retry from — keep trying from here.
        if (!this._ws) this._scheduleReconnect();
      });
    }, this._reconnectMs);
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
      case 'subscribed':
        // v3.1 — atomic ProducerSet snapshot folded into the
        // subscribed ack. Replay each entry as a synthetic
        // `producer.added` so existing client code paths (LvsClient
        // `_handleProducerAdded`) build the initial peer view without
        // a separate code path. Older servers omit `producers`; the
        // for-loop is then a no-op and the per-frame replay handles
        // discovery the legacy way.
        if (Array.isArray(msg.producers)) {
          for (const p of msg.producers) {
            if (!p || !p.producerId) continue;
            this.emit('producer.added', {
              type: 'producer.added',
              channelArn: msg.channelArn,
              producerId: p.producerId,
              participantId: p.participantId,
              kind: p.kind,
              isPiped: false,
              ...(p.displayName ? { displayName: p.displayName } : {}),
              ...(p.userId ? { userId: p.userId } : {}),
              ...(p.state ? { state: p.state } : {}),
              ...(p.dtlsState ? { dtlsState: p.dtlsState } : {}),
            });
          }
        }
        this.emit('subscribed', msg);
        break;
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
