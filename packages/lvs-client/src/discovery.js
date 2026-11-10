import { httpToWs } from './sdp.js';
import { TypedEmitter } from './emitter.js';
import { SDK_VERSION } from './version.js';

/**
 * StageDiscovery — WebSocket bridge to the cluster's per-channel stream-events
 * bus. Surfaces typed events:
 *
 *   producer.added      / participant.published
 *   producer.removed    / participant.unpublished
 *   participant.left
 *   recording.state.changed
 *   audio.level
 *   active-speaker.changed
 *   viewer-count.changed
 *   timed.metadata
 *   participant.publish-revoked / participant.publish-granted
 *   error
 *
 * The socket URL carries `?sdkVersion=` (the SDK's version; browsers cannot
 * set headers on a WebSocket) for the participant resource's `sdkVersion`.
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
 *
 * A draining pod sends `server.going-away` (`{ reason, reconnect: true,
 * retryAfterMs }`) before it closes its sockets. That is a planned move,
 * not an outage: discovery emits `going-away` with the delay it chose,
 * waits `retryAfterMs` plus jitter (so every socket on the pod does not
 * land on the next one in the same instant), closes the old socket itself
 * and re-subscribes at once — the load balancer has already taken the
 * draining pod out of rotation, so the new socket lands elsewhere. Neither
 * `transport: 'down'` nor `error` fires for the move; if the replacement
 * socket then fails, that IS an outage and is reported as one.
 *
 * Some closes are final (src/ws/stageWsServer.js close codes): 4403 (token
 * for another channel, or a denylisted participant, on subscribe) and 4410
 * (kicked while connected) end the session — no reconnect, a `terminated`
 * event `{ outcome: 'forbidden' | 'kicked', code, reason }`, and a pending
 * start() rejects with `code: 'LVS_STAGE_FORBIDDEN' | 'LVS_KICKED'`. 4401
 * (missing or invalid token) is retried once with a token from
 * `getAuthToken`; a second 4401 before a successful subscribe, or any 4401
 * without a token provider, ends the session as `unauthorized`
 * (`LVS_AUTH_REJECTED`).
 */

/** Close codes the stage socket server uses. */
export const STAGE_CLOSE_CODES = Object.freeze({
  GOING_AWAY: 1001,
  UNAUTHORIZED: 4401,
  FORBIDDEN: 4403,
  KICKED: 4410,
});

const FINAL_OUTCOMES = Object.freeze({
  [STAGE_CLOSE_CODES.UNAUTHORIZED]: { outcome: 'unauthorized', errorCode: 'LVS_AUTH_REJECTED', status: 401 },
  [STAGE_CLOSE_CODES.FORBIDDEN]: { outcome: 'forbidden', errorCode: 'LVS_STAGE_FORBIDDEN', status: 403 },
  [STAGE_CLOSE_CODES.KICKED]: { outcome: 'kicked', errorCode: 'LVS_KICKED', status: 403 },
});

/** The Error a final close is reported with (internal to the package). */
export function stageTerminationError(info) {
  const f = FINAL_OUTCOMES[info.code];
  const err = new Error(`LVS ended the stage socket: ${info.outcome} (close ${info.code}${info.reason ? `, ${info.reason}` : ''})`);
  err.code = f.errorCode;
  err.closeCode = info.code;
  err.status = f.status;
  err.outcome = info.outcome;
  return err;
}

/** Upper bound on a server-suggested going-away delay. */
const GOING_AWAY_MAX_DELAY_MS = 30000;
/** Delay used when the frame carries no usable `retryAfterMs`. */
const GOING_AWAY_DEFAULT_DELAY_MS = 1000;
/** Smallest jitter window, so a `retryAfterMs: 0` still spreads the herd. */
const GOING_AWAY_MIN_JITTER_MS = 250;

/**
 * How long to wait before moving off a draining pod: the server's
 * `retryAfterMs` (sanitized, capped) plus up to half of it again — at
 * least GOING_AWAY_MIN_JITTER_MS — of random jitter.
 *
 * @param {unknown} retryAfterMs
 * @param {() => number} [random=Math.random]
 * @returns {number}
 */
export function goingAwayDelayMs(retryAfterMs, random = Math.random) {
  const n = Number(retryAfterMs);
  const base = Number.isFinite(n) && n >= 0
    ? Math.min(n, GOING_AWAY_MAX_DELAY_MS)
    : GOING_AWAY_DEFAULT_DELAY_MS;
  const span = Math.max(GOING_AWAY_MIN_JITTER_MS, base / 2);
  const r = Math.min(Math.max(Number(random()) || 0, 0), 1);
  return Math.round(base + r * span);
}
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
   * @param {() => number} [opts.random]  Jitter source for the going-away
   *        move (default Math.random); injectable for tests.
   * @param {string} [opts.sdkVersion]  Sent as `?sdkVersion=` (default
   *        `lvs-client/<VERSION>`).
   */
  constructor(opts) {
    super();
    this._httpOrigin = opts.httpOrigin;
    this._channelArn = opts.channelArn;
    this._token = opts.token;
    this._getAuthToken = typeof opts.getAuthToken === 'function' ? opts.getAuthToken : null;
    this._participantId = opts.participantId;
    this._sdkVersion = typeof opts.sdkVersion === 'string' && opts.sdkVersion ? opts.sdkVersion : SDK_VERSION;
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
    this._random = typeof opts.random === 'function' ? opts.random : Math.random;
    // Planned move off a draining pod (`server.going-away`): while set, a
    // socket close is part of the move, not an outage.
    this._moving = false;
    this._moveTimer = null;
    // A 4401 has been answered with one token-refresh retry; cleared by
    // the next successful subscribe.
    this._authRetried = false;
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
      const wsUrl = `${httpToWs(this._httpOrigin)}/api/channels/${encodeURIComponent(this._channelArn)}/ws`
        + `?sdkVersion=${encodeURIComponent(this._sdkVersion)}`;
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
          this._moving = false;
          this._authRetried = false;
          if (this._transportDown) {
            this._transportDown = false;
            this.emit('transport', 'up');
          }
          resolve(msg);
        }
        this._dispatch(msg);
      };

      ws.onerror = (err) => {
        // Browsers hand onerror a bare Event; callers get an Error either way.
        const cause = err && err.error ? err.error : err;
        const error = cause instanceof Error ? cause : new Error('stage socket error');
        if (!this._subscribedOnce) this.emit('error', error);
        if (!settled) { settled = true; reject(error); }
      };

      ws.onclose = (ev) => {
        if (this._ws === ws) this._ws = null;
        const code = ev && Number.isFinite(ev.code) ? ev.code : null;
        const reason = ev && typeof ev.reason === 'string' ? ev.reason : '';
        const final = !this._stopped && FINAL_OUTCOMES[code] !== undefined
          && !(code === STAGE_CLOSE_CODES.UNAUTHORIZED && this._getAuthToken && !this._authRetried);
        if (final) {
          const info = { outcome: FINAL_OUTCOMES[code].outcome, code, reason };
          this._terminate(info);
          if (!settled) { settled = true; reject(stageTerminationError(info)); }
          return;
        }
        // A close that beat both the ack and an error (the server hung up
        // mid-handshake) must still settle the start.
        if (!settled) { settled = true; reject(new Error('stage socket closed before subscribed')); }
        if (this._stopped) return;
        if (code === STAGE_CLOSE_CODES.UNAUTHORIZED) {
          // One retry with a fresh token from getAuthToken (start() calls it).
          this._authRetried = true;
          this._scheduleReconnect();
          return;
        }
        if (this._moving) {
          // Part of a going-away move: either we closed it (the move timer
          // fired) or the draining pod closed it first (1001). No outage;
          // reconnect now, or when the pending move timer fires.
          if (!this._moveTimer) this._scheduleReconnect(0);
          return;
        }
        if (this._subscribedOnce && !this._transportDown) {
          this._transportDown = true;
          this.emit('transport', 'down');
        }
        this._scheduleReconnect();
      };
    });
  }

  /** A final close: stop for good and tell the owner. */
  _terminate(info) {
    this._stopped = true;
    this._moving = false;
    if (this._moveTimer) { clearTimeout(this._moveTimer); this._moveTimer = null; }
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    this.emit('terminated', info);
  }

  _scheduleReconnect(delayMs = this._reconnectMs) {
    if (this._stopped || this._reconnectTimer) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      // The move gets ONE free reconnect. If it fails, the close that
      // follows is a real outage (transport 'down', normal retry cadence),
      // not another zero-delay planned reconnect.
      this._moving = false;
      this.start().catch((err) => {
        if (!this._subscribedOnce) { this.emit('error', err); return; }
        // A failure before the socket even opened (the token refresh
        // threw) has no onclose to retry from — keep trying from here.
        if (!this._ws) this._scheduleReconnect();
      });
    }, delayMs);
  }

  /**
   * `server.going-away`: the pod is draining. Tell the app, then move the
   * subscription to another pod after the server's hint plus jitter.
   * `reconnect: false` is reported but not acted on — the socket's normal
   * close handling still applies.
   */
  _handleGoingAway(msg) {
    const reconnect = msg.reconnect !== false;
    const retryAfterMs = Number.isFinite(Number(msg.retryAfterMs)) ? Number(msg.retryAfterMs) : null;
    const delayMs = reconnect ? goingAwayDelayMs(msg.retryAfterMs, this._random) : null;
    this.emit('going-away', {
      reason: typeof msg.reason === 'string' ? msg.reason : 'unknown',
      reconnect,
      retryAfterMs,
      reconnectInMs: delayMs,
    });
    if (!reconnect || this._stopped || this._moveTimer) return;
    this._moving = true;
    this._moveTimer = setTimeout(() => {
      this._moveTimer = null;
      if (this._stopped) return;
      const ws = this._ws;
      if (ws) {
        // onclose sees _moving and reconnects immediately.
        try { ws.close(1000, 'server going away'); } catch (_e) { /* */ }
        if (this._ws === ws) {
          // A close() that did not synchronously or eventually fire
          // onclose must not strand the subscription.
          this._ws = null;
          this._scheduleReconnect(0);
        }
      } else {
        this._scheduleReconnect(0);
      }
    }, delayMs);
    if (typeof this._moveTimer.unref === 'function') this._moveTimer.unref();
  }

  stop() {
    this._stopped = true;
    if (this._moveTimer) {
      clearTimeout(this._moveTimer);
      this._moveTimer = null;
    }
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
              ...(p.attributes ? { attributes: p.attributes } : {}),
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
      case 'server.going-away':
        this._handleGoingAway(msg);
        break;
      case 'audio.level':
      case 'audioLevel':
        this.emit('audio.level', msg);
        break;
      case 'active-speaker.changed':
        this.emit('active-speaker.changed', msg);
        break;
      case 'viewer-count.changed':
        this.emit('viewer-count.changed', msg);
        break;
      case 'timed.metadata':
        this.emit('timed.metadata', msg);
        break;
      case 'participant.publish-revoked':
      case 'participant.publish-granted':
        // Publish control (POST /:arn/participants/:id/revoke-publish |
        // grant-publish): `{ participantId, userId?, reason? }`. LVS sends
        // these to the affected participant's own socket too.
        this.emit(msg.type, msg);
        break;
      default:
        this.emit('message', msg);
        break;
    }
  }
}
