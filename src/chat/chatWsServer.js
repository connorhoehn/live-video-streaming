// IVS Chat-compatible WebSocket server. Path: /api/channels/:arn/chat/socket
//
// Auth: a chat token (`aud: chat`) for the channel in the path, from (in
// order) the `Authorization: Bearer` header, the WebSocket subprotocol, or
// `?token=` when LVS_LEGACY_QUERY_TOKEN_ENABLED=true. Browsers cannot set
// headers on a WebSocket, so they offer two subprotocols:
//
//   new WebSocket(url, ['lvs.chat.v1', 'lvs.bearer.<chat token>'])
//
// The server selects (echoes) only `lvs.chat.v1`; the token entry is never
// echoed and the Sec-WebSocket-Protocol header is never logged. A token
// entry without `lvs.chat.v1` is refused with 400, because a browser fails
// a handshake whose response selects none of the offered protocols.
//
// Pod drain (wired from src/server.js through src/cluster/lifecycle.js, at
// the same points as the stage socket): notifyGoingAway() sends every chat
// socket an EVENT `server:going-away`; closeAllForDrain() then closes them
// with 1001.

const crypto = require('crypto');
const url = require('url');
const { WebSocketServer } = require('ws');
const { verify, hasCapability } = require('../auth/participantTokens');
const { chatUserIdError } = require('./chatLimits');
const { CLOSE_BANNED } = require('./ChatHub');
const { closeChatSocket } = require('./wsClose');
const {
  ChatLimitError,
  MAX_IDENTIFIER_LENGTH,
  errorFrame,
  readChatLimits,
  validateDeleteInput,
  validateDisconnectInput,
} = require('./chatLimits');
const log = require('../log').child({ subsystem: 'chat-ws' });
const { traceContextFromHeader } = require('../middleware/traceContext');
const { incAuthQueryToken, incChatLimitViolation } = require('../observability/metrics');
const flags = require('../config/flags');

const PATH_RE = /^\/api\/channels\/([^/]+)\/chat\/socket\/?$/;

// Subprotocol token delivery (see the header comment).
const CHAT_SUBPROTOCOL = 'lvs.chat.v1';
const CHAT_TOKEN_SUBPROTOCOL_PREFIX = 'lvs.bearer.';

// Drain notice, an IVS-shaped EVENT frame (Attributes are strings):
//   { Type: 'EVENT', Id, EventName: 'server:going-away',
//     Attributes: { Reason: 'draining', Reconnect: 'true', RetryAfterMs },
//     SendTime }
const EVENT_GOING_AWAY = 'server:going-away';
// The channel's audience size, pushed by this pod from
// src/services/viewerCounts.js: Attributes { ViewerCount, Approximate }.
const EVENT_VIEWER_COUNT = 'viewer-count:changed';

function viewerCountEventFrame(update) {
  return JSON.stringify({
    Type: 'EVENT',
    Id: crypto.randomBytes(12).toString('hex'),
    EventName: EVENT_VIEWER_COUNT,
    Attributes: {
      ViewerCount: String(update.viewerCount),
      Approximate: update.approximate ? 'true' : 'false',
    },
    SendTime: update.occurredAt || new Date().toISOString(),
  });
}
const CLOSE_GOING_AWAY = 1001;

// Frames a client sends before the history replay has finished are held
// and handled, in order, once it has. More than this many is a client that
// is not waiting for anything; the extra frames get an ERROR 429.
const MAX_FRAMES_BEFORE_READY = 32;

// Every WebSocketServer attach() has built in this process, so the pod
// drain reaches all chat sockets without threading the wss through app.js.
const attachedServers = new Set();

// Pre-built frozen Buffer constants for static error responses.
// At 1K concurrent users, per-message JSON.stringify fires 50-250 times/sec;
// building these once at module load eliminates that allocation on every
// malformed or unauthorized message (AUDIT-PERFORMANCE-2026-06-13 win-1).
const ERR_MALFORMED = Buffer.from(JSON.stringify({ Type: 'ERROR', ErrorCode: 400, ErrorMessage: 'invalid json' }));
// Unknown-action and capability-denied responses are dynamic (they include
// the action name or RequestId), so they stay as inline stringify calls.
// Only the truly static shape is pre-built.

// Rate-limit deprecation warnings to at most one log per minute per
// (caller IP, path) tuple. Key: `${ip}` → expiry timestamp.
const _deprecWarnSeen = new Map();
const DEPREC_WARN_TTL_MS = 60_000;
const MAX_DEPREC_WARN_CACHE = 1024;

function _maybeWarnQueryToken(req) {
  const ip = (req.headers && req.headers['x-forwarded-for']) || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  const expiry = _deprecWarnSeen.get(ip);
  if (expiry && now < expiry) return; // already warned recently
  if (_deprecWarnSeen.size >= MAX_DEPREC_WARN_CACHE) _deprecWarnSeen.clear();
  _deprecWarnSeen.set(ip, now + DEPREC_WARN_TTL_MS);
  log.warn({ path: 'chat_ws', caller: ip }, '[SECURITY] Deprecated ?token= query param used — migrate to Authorization: Bearer header (AUDIT-SECURITY-2026-06-13 #1)');
}

function parseUrl(reqUrl) {
  const u = url.parse(reqUrl, true);
  const m = u.pathname && u.pathname.match(PATH_RE);
  if (!m) return null;
  return { arn: decodeURIComponent(m[1]), query: u.query };
}

/** The entries of a Sec-WebSocket-Protocol header (comma separated, trimmed). */
function offeredProtocols(req) {
  const raw = req.headers && req.headers['sec-websocket-protocol'];
  if (typeof raw !== 'string' || !raw) return [];
  return raw.split(',').map((p) => p.trim()).filter(Boolean);
}

/**
 * Extract the token from the request: Authorization: Bearer header first,
 * then the subprotocol token entry, then (with LVS_LEGACY_QUERY_TOKEN_ENABLED)
 * ?token=, which increments the deprecation counter and emits a
 * rate-limited warn log.
 * Returns { token, queryParamDisabled, protocolMissing }:
 *   queryParamDisabled — ?token= was present but the flag is off;
 *   protocolMissing    — a subprotocol token entry was offered without
 *                        CHAT_SUBPROTOCOL.
 */
function extractToken(req, query) {
  const auth = req.headers['authorization'] || req.headers['Authorization'];
  if (auth && /^Bearer\s+/i.test(auth)) {
    const t = auth.replace(/^Bearer\s+/i, '').trim();
    if (t) return { token: t, queryParamDisabled: false, protocolMissing: false };
  }

  const protocols = offeredProtocols(req);
  const entry = protocols.find((p) => p.startsWith(CHAT_TOKEN_SUBPROTOCOL_PREFIX));
  if (entry !== undefined) {
    if (!protocols.includes(CHAT_SUBPROTOCOL)) return { token: null, queryParamDisabled: false, protocolMissing: true };
    const t = entry.slice(CHAT_TOKEN_SUBPROTOCOL_PREFIX.length);
    if (t) return { token: t, queryParamDisabled: false, protocolMissing: false };
  }

  if (query && query.token) {
    if (!flags.LVS_LEGACY_QUERY_TOKEN_ENABLED) {
      return { token: null, queryParamDisabled: true, protocolMissing: false };
    }
    incAuthQueryToken('chat_ws');
    _maybeWarnQueryToken(req);
    return { token: query.token, queryParamDisabled: false, protocolMissing: false };
  }

  return { token: null, queryParamDisabled: false, protocolMissing: false };
}

/** ws `handleProtocols`: select CHAT_SUBPROTOCOL when offered, never a token entry. */
function selectProtocol(protocols) {
  return protocols && protocols.has(CHAT_SUBPROTOCOL) ? CHAT_SUBPROTOCOL : false;
}

// ws's own default, used when CHAT_MAX_PAYLOAD_BYTES is set to "no limit":
// ws treats 0 as truly unbounded, which is never wanted on a public socket.
const WS_DEFAULT_MAX_PAYLOAD = 100 * 1024 * 1024;

function attach(httpServer, { chatHub, secret, historyLimit = 50, limits, viewerCounts }) {
  const chatLimits = limits || (chatHub && chatHub.limits) || readChatLimits();
  // A frame larger than this is refused by ws itself: the socket is closed
  // with 1009 (message too big) before the frame is buffered or parsed.
  const maxPayload = Number.isFinite(chatLimits.maxPayloadBytes)
    ? chatLimits.maxPayloadBytes
    : WS_DEFAULT_MAX_PAYLOAD;
  const wss = new WebSocketServer({ noServer: true, maxPayload, handleProtocols: selectProtocol });
  attachedServers.add(wss);
  wss.on('close', () => attachedServers.delete(wss));

  // arn -> Set<ws> of sockets past the history replay, for the viewer-count push.
  const readyByArn = new Map();
  const dropReady = (arn, ws) => {
    const sockets = readyByArn.get(arn);
    if (!sockets) return;
    sockets.delete(ws);
    if (sockets.size === 0) readyByArn.delete(arn);
  };
  if (viewerCounts && typeof viewerCounts.addSink === 'function') {
    const removeSink = viewerCounts.addSink({
      arns: () => readyByArn.keys(),
      push: (arn, update) => {
        const sockets = readyByArn.get(arn);
        if (!sockets || sockets.size === 0) return;
        const frame = viewerCountEventFrame(update);
        for (const ws of sockets) {
          if (ws.readyState !== 1) continue;
          try { ws.send(frame); } catch (_) { /* closing */ }
        }
      },
    });
    wss.on('close', () => removeSink());
  }

  httpServer.on('upgrade', (req, socket, head) => {
    const parsed = parseUrl(req.url);
    if (!parsed) return; // not for us
    const { token, queryParamDisabled, protocolMissing } = extractToken(req, parsed.query);
    if (protocolMissing) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    if (queryParamDisabled) {
      log.warn({ arn: parsed.arn }, '[SECURITY] ?token= query param rejected — LVS_LEGACY_QUERY_TOKEN_ENABLED=false');
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    let payload;
    try {
      // Only chat tokens open the chat socket; a stage token is refused here.
      payload = verify(token, { ...(secret ? { secret } : {}), tokenType: 'chat' });
    } catch (e) {
      // A validly signed token of the wrong type is forbidden, not
      // unauthenticated. A token with no chat capability is not a chat
      // token at all (TOKEN_TYPE_UNKNOWN), so it lands on 401 here; there is
      // no separate capability check after verify().
      const wrongType = e && e.code === 'TOKEN_TYPE_MISMATCH';
      socket.write(wrongType ? 'HTTP/1.1 403 Forbidden\r\n\r\n' : 'HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    // A chat token is minted for exactly one channel (signChat requires
    // `arn`). Without this check a token for channel A could read, post and
    // moderate in any channel by changing the URL.
    if (typeof payload.arn !== 'string' || payload.arn !== parsed.arn) {
      log.warn({ arn: parsed.arn, tokenArn: payload.arn }, 'chat token channel mismatch');
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    // A user id over 128 characters could chat but never be disconnected
    // or banned (those take at most 128); refuse it at the door.
    if (payload.sub !== undefined && chatUserIdError(String(payload.sub))) {
      log.warn({ arn: parsed.arn, subLength: String(payload.sub).length }, 'chat token user id refused');
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    // hub#1233 — bind a per-connection child logger at upgrade time so the
    // traceparent / requestId arrive with the very first connect log line,
    // not after the first chat frame. WSG injects `traceparent` on its
    // outbound upgrade headers; for direct callers we synthesize one.
    const trace = traceContextFromHeader(
      req.headers && req.headers.traceparent,
      { baseLog: log, fields: { arn: parsed.arn } }
    );
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, {
        arn: parsed.arn,
        payload,
        traceparent: trace.traceparent,
        requestId: trace.requestId,
        connLog: trace.log,
      });
    });
  });

  wss.on('connection', async (ws, req, ctx) => {
    const { arn, payload } = ctx;
    const userInfo = {
      userId: payload.sub || payload.userId || payload.UserId || 'anon',
      attributes: payload.attributes || payload.Attributes || {},
      capabilities: payload.capabilities || payload.Capabilities || []
    };
    // hub#1233 — fold userId into the connection log once identity is
    // established so every chat record carries {traceparent, requestId,
    // arn, userId} without re-passing fields on each call.
    const connLog = (ctx.connLog || log.child({ arn })).child({ userId: userInfo.userId });
    // Who the moderation log records for this socket's DELETE_MESSAGE /
    // DISCONNECT_USER.
    const moderatorActor = { userId: userInfo.userId, credential: 'chatToken' };

    // Listeners go on before the first await: a close during the ban lookup
    // or the history replay must drop the subscription, and frames the
    // client sends in that window are held until the replay is done.
    let ready = false;
    let early = [];
    ws.on('close', () => {
      early = null;
      dropReady(arn, ws);
      chatHub.unsubscribe(arn, ws);
      connLog.info('disconnect');
    });
    ws.on('error', (e) => connLog.error({ err: e.message }, 'ws error'));
    ws.on('message', (raw) => {
      if (ready) { handleFrame(raw); return; }
      if (!early) return;
      if (early.length >= MAX_FRAMES_BEFORE_READY) {
        incChatLimitViolation('rate');
        try {
          ws.send(JSON.stringify(errorFrame({ errorCode: 429, errorMessage: 'too many frames before the history replay finished' })));
        } catch (_) { /* closing */ }
        return;
      }
      early.push(raw);
    });

    try {
      await chatHub.subscribe(arn, ws, userInfo);
    } catch (e) {
      if (e && e.code === 'USER_BANNED') {
        connLog.info('banned user refused');
        closeChatSocket(ws, CLOSE_BANNED, 'banned');
      } else {
        connLog.error({ err: e && e.message }, 'subscribe failed');
        closeChatSocket(ws, 1011, 'subscribe failed');
      }
      return;
    }
    // The client may have gone away during the ban lookup, before
    // subscribe() added the socket; the close listener ran too early to
    // remove it.
    if (ws.readyState !== 1) {
      chatHub.unsubscribe(arn, ws);
      return;
    }
    connLog.info('connect');

    // Send historical messages.
    try {
      const history = await chatHub.getHistory(arn, historyLimit);
      for (const m of history) {
        if (ws.readyState === 1) ws.send(JSON.stringify(m));
      }
    } catch (e) {
      connLog.warn({ err: e.message }, 'history send failed');
    }
    // Then the current pin, if any, as the same EVENT frame connected
    // clients got when it was pinned.
    try {
      const pinFrame = typeof chatHub.getPinnedEventFrame === 'function'
        ? await chatHub.getPinnedEventFrame(arn) : null;
      if (pinFrame && ws.readyState === 1) ws.send(JSON.stringify(pinFrame));
    } catch (e) {
      connLog.warn({ err: e && e.message }, 'pin send failed');
    }

    // Then the audience size, when this pod already knows it; later changes
    // arrive as they happen.
    const viewerCount = viewerCounts && typeof viewerCounts.current === 'function'
      ? viewerCounts.current(arn) : null;
    if (viewerCount && ws.readyState === 1) {
      try { ws.send(viewerCountEventFrame(viewerCount)); } catch (_) { /* closing */ }
    }
    if (ws.readyState === 1) {
      if (!readyByArn.has(arn)) readyByArn.set(arn, new Set());
      readyByArn.get(arn).add(ws);
    }

    // Frames held during the replay, in arrival order, then live.
    const held = early;
    early = null;
    ready = true;
    if (held && ws.readyState === 1) for (const raw of held) handleFrame(raw);

    async function handleFrame(raw) {
      let msg;
      try { msg = JSON.parse(raw.toString()); }
      catch { return ws.send(ERR_MALFORMED); }
      // Valid JSON that is not an object (`null`, `42`, `[]`) is as
      // malformed as invalid JSON; reading msg.Action off null would throw
      // outside the try below.
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return ws.send(ERR_MALFORMED);
      // Only a short string RequestId is echoed back; anything else is
      // rejected by the per-action validation.
      const requestId = (typeof msg.RequestId === 'string' && msg.RequestId.length <= MAX_IDENTIFIER_LENGTH) ? msg.RequestId : undefined;
      const action = typeof msg.Action === 'string' && msg.Action.length <= 64 ? msg.Action.toUpperCase() : '';
      try {
        if (action === 'SEND_MESSAGE') {
          if (!hasCapability(payload, 'SEND_MESSAGE')) {
            return ws.send(JSON.stringify({ Type: 'ERROR', RequestId: requestId, ErrorCode: 403, ErrorMessage: 'capability denied' }));
          }
          const content = msg.Content === undefined || msg.Content === null ? '' : msg.Content;
          await chatHub.sendMessage({ arn, userInfo, content, attributes: msg.Attributes, requestId: msg.RequestId });
        } else if (action === 'DELETE_MESSAGE') {
          if (!hasCapability(payload, 'DELETE_MESSAGE')) {
            return ws.send(JSON.stringify({ Type: 'ERROR', RequestId: requestId, ErrorCode: 403, ErrorMessage: 'capability denied' }));
          }
          validateDeleteInput({ messageId: msg.Id, reason: msg.Reason, requestId: msg.RequestId }, chatLimits);
          await chatHub.deleteMessage({ arn, messageId: msg.Id, reason: msg.Reason, actor: moderatorActor });
        } else if (action === 'DISCONNECT_USER') {
          if (!hasCapability(payload, 'DISCONNECT_USER')) {
            return ws.send(JSON.stringify({ Type: 'ERROR', RequestId: requestId, ErrorCode: 403, ErrorMessage: 'capability denied' }));
          }
          validateDisconnectInput({ userId: msg.UserId, reason: msg.Reason, requestId: msg.RequestId }, chatLimits);
          await chatHub.disconnectUser({ arn, userId: msg.UserId, reason: msg.Reason, actor: moderatorActor });
        } else {
          ws.send(JSON.stringify({ Type: 'ERROR', RequestId: requestId, ErrorCode: 400, ErrorMessage: `unknown action ${action}` }));
        }
      } catch (e) {
        if (e instanceof ChatLimitError) {
          connLog.debug({ action, violation: e.violation, errorCode: e.errorCode }, 'chat limit violation');
          incChatLimitViolation(e.violation);
          return ws.send(JSON.stringify(errorFrame({
            requestId, errorCode: e.errorCode, errorMessage: e.message, retryAfterMs: e.retryAfterMs,
          })));
        }
        ws.send(JSON.stringify({ Type: 'ERROR', RequestId: requestId, ErrorCode: 500, ErrorMessage: e.message }));
      }
    }
  });

  return wss;
}

/**
 * Tell every chat socket on this pod that the pod is draining. Sockets stay
 * open (live frames keep flowing) until closeAllForDrain().
 *
 * @param {object} [opts]
 * @param {number} [opts.retryAfterMs=1000] - Hint for the client's reconnect delay.
 * @returns {number} sockets notified
 */
function notifyGoingAway({ retryAfterMs = 1000 } = {}) {
  const frame = JSON.stringify({
    Type: 'EVENT',
    Id: crypto.randomBytes(12).toString('hex'),
    EventName: EVENT_GOING_AWAY,
    Attributes: { Reason: 'draining', Reconnect: 'true', RetryAfterMs: String(Math.max(0, Math.round(Number(retryAfterMs) || 0))) },
    SendTime: new Date().toISOString(),
  });
  let sent = 0;
  for (const wss of attachedServers) {
    for (const ws of wss.clients || []) {
      if (ws.readyState !== 1) continue;
      try { ws.send(frame); sent += 1; } catch (_) { /* socket going away anyway */ }
    }
  }
  if (sent > 0) log.info({ sockets: sent }, 'drain: sent server:going-away to chat sockets');
  return sent;
}

/**
 * Close every chat socket on this pod with 1001 (Going Away). Called at the
 * end of the drain wait, with the stage sockets; server.close() does not
 * end upgraded sockets.
 *
 * @returns {number} sockets closed
 */
function closeAllForDrain() {
  let closed = 0;
  for (const wss of attachedServers) {
    for (const ws of wss.clients || []) {
      if (ws.readyState > 1) continue;
      closeChatSocket(ws, CLOSE_GOING_AWAY, 'server going away');
      closed += 1;
    }
  }
  return closed;
}

module.exports = {
  attach,
  parseUrl,
  notifyGoingAway,
  closeAllForDrain,
  CHAT_SUBPROTOCOL,
  CHAT_TOKEN_SUBPROTOCOL_PREFIX,
  EVENT_GOING_AWAY,
  EVENT_VIEWER_COUNT,
  CLOSE_GOING_AWAY,
  MAX_FRAMES_BEFORE_READY,
};
