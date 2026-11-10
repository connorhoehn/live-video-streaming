// IVS Chat-compatible WebSocket server. Path: /api/channels/:arn/chat/socket
const url = require('url');
const { WebSocketServer } = require('ws');
const { verify, hasCapability, hasChatCapability } = require('../auth/participantTokens');
const { CLOSE_BANNED } = require('./ChatHub');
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

// Pre-built frozen Buffer constants for static error responses.
// At 1K concurrent users, per-message JSON.stringify fires 50-250 times/sec;
// building these once at module load eliminates that allocation on every
// malformed or unauthorized message (AUDIT-PERFORMANCE-2026-06-13 win-1).
const ERR_MALFORMED = Buffer.from(JSON.stringify({ Type: 'ERROR', ErrorCode: 400, ErrorMessage: 'invalid json' }));
const ERR_UNKNOWN_ACTION = null; // dynamic — includes the action name, built inline
// Capability-denied responses are also dynamic (include RequestId), so they
// stay as inline stringify calls. Only the truly static shape is pre-built.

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

/**
 * Extract token from request. Preferred source is Authorization: Bearer header.
 * Falls back to ?token= query param when LVS_LEGACY_QUERY_TOKEN_ENABLED=true,
 * incrementing the deprecation counter and emitting a rate-limited warn log.
 * Returns { token, queryParamDisabled } — queryParamDisabled=true means the
 * query param was present but the flag has been flipped off.
 */
function extractToken(req, query) {
  // Preferred: Authorization: Bearer header
  const auth = req.headers['authorization'] || req.headers['Authorization'];
  if (auth && /^Bearer\s+/i.test(auth)) {
    const t = auth.replace(/^Bearer\s+/i, '').trim();
    if (t) return { token: t, queryParamDisabled: false };
  }

  // Legacy fallback: ?token= query param
  if (query && query.token) {
    if (!flags.LVS_LEGACY_QUERY_TOKEN_ENABLED) {
      return { token: null, queryParamDisabled: true };
    }
    incAuthQueryToken('chat_ws');
    _maybeWarnQueryToken(req);
    return { token: query.token, queryParamDisabled: false };
  }

  return { token: null, queryParamDisabled: false };
}

// ws's own default, used when CHAT_MAX_PAYLOAD_BYTES is set to "no limit":
// ws treats 0 as truly unbounded, which is never wanted on a public socket.
const WS_DEFAULT_MAX_PAYLOAD = 100 * 1024 * 1024;

function attach(httpServer, { chatHub, secret, historyLimit = 50, limits }) {
  const chatLimits = limits || (chatHub && chatHub.limits) || readChatLimits();
  // A frame larger than this is refused by ws itself: the socket is closed
  // with 1009 (message too big) before the frame is buffered or parsed.
  const maxPayload = Number.isFinite(chatLimits.maxPayloadBytes)
    ? chatLimits.maxPayloadBytes
    : WS_DEFAULT_MAX_PAYLOAD;
  const wss = new WebSocketServer({ noServer: true, maxPayload });

  httpServer.on('upgrade', (req, socket, head) => {
    const parsed = parseUrl(req.url);
    if (!parsed) return; // not for us
    const { token, queryParamDisabled } = extractToken(req, parsed.query);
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
      // A validly signed token of the wrong type is forbidden, not unauthenticated.
      const wrongType = e && e.code === 'TOKEN_TYPE_MISMATCH';
      socket.write(wrongType ? 'HTTP/1.1 403 Forbidden\r\n\r\n' : 'HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!hasChatCapability(payload)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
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
    try {
      await chatHub.subscribe(arn, ws, userInfo);
    } catch (e) {
      if (e && e.code === 'USER_BANNED') {
        connLog.info('banned user refused');
        ws.close(CLOSE_BANNED, 'banned');
      } else {
        connLog.error({ err: e && e.message }, 'subscribe failed');
        ws.close(1011, 'subscribe failed');
      }
      return;
    }
    // The client may have gone away during the ban lookup; the close
    // listener below is not attached yet, so drop the subscription here.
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
    // Who the moderation log records for this socket's DELETE_MESSAGE /
    // DISCONNECT_USER.
    const moderatorActor = { userId: userInfo.userId, credential: 'chatToken' };

    ws.on('message', async (raw) => {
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
    });

    ws.on('close', () => {
      chatHub.unsubscribe(arn, ws);
      connLog.info('disconnect');
    });
    ws.on('error', (e) => connLog.error({ err: e.message }, 'ws error'));
  });

  return wss;
}

module.exports = { attach, parseUrl };
