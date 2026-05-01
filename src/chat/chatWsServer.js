// IVS Chat-compatible WebSocket server. Path: /api/channels/:arn/chat/socket
const url = require('url');
const { WebSocketServer } = require('ws');
const { verify, hasCapability, hasChatCapability } = require('../auth/participantTokens');
const log = require('../log').child({ subsystem: 'chat-ws' });

const PATH_RE = /^\/api\/channels\/([^/]+)\/chat\/socket\/?$/;

function parseUrl(reqUrl) {
  const u = url.parse(reqUrl, true);
  const m = u.pathname && u.pathname.match(PATH_RE);
  if (!m) return null;
  return { arn: decodeURIComponent(m[1]), query: u.query };
}

function extractToken(req, query) {
  if (query && query.token) return query.token;
  const auth = req.headers['authorization'] || req.headers['Authorization'];
  if (auth && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  return null;
}

function attach(httpServer, { chatHub, secret, historyLimit = 50 }) {
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req, socket, head) => {
    const parsed = parseUrl(req.url);
    if (!parsed) return; // not for us
    const token = extractToken(req, parsed.query);
    let payload;
    try {
      payload = verify(token, secret ? { secret } : undefined);
    } catch (e) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!hasChatCapability(payload)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, { arn: parsed.arn, payload });
    });
  });

  wss.on('connection', async (ws, req, ctx) => {
    const { arn, payload } = ctx;
    const userInfo = {
      userId: payload.sub || payload.userId || payload.UserId || 'anon',
      attributes: payload.attributes || payload.Attributes || {},
      capabilities: payload.capabilities || payload.Capabilities || []
    };
    chatHub.subscribe(arn, ws, userInfo);
    log.info({ arn, userId: userInfo.userId }, 'connect');

    // Send historical messages.
    try {
      const history = await chatHub.getHistory(arn, historyLimit);
      for (const m of history) {
        if (ws.readyState === 1) ws.send(JSON.stringify(m));
      }
    } catch (e) {
      log.warn({ arn, err: e.message }, 'history send failed');
    }

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); }
      catch { return ws.send(JSON.stringify({ Type: 'ERROR', ErrorCode: 400, ErrorMessage: 'invalid json' })); }
      const action = String(msg.Action || '').toUpperCase();
      const requestId = msg.RequestId;
      try {
        if (action === 'SEND_MESSAGE') {
          if (!hasCapability(payload, 'SEND_MESSAGE')) {
            return ws.send(JSON.stringify({ Type: 'ERROR', RequestId: requestId, ErrorCode: 403, ErrorMessage: 'capability denied' }));
          }
          await chatHub.sendMessage({ arn, userInfo, content: String(msg.Content || ''), attributes: msg.Attributes, requestId });
        } else if (action === 'DELETE_MESSAGE') {
          if (!hasCapability(payload, 'DELETE_MESSAGE')) {
            return ws.send(JSON.stringify({ Type: 'ERROR', RequestId: requestId, ErrorCode: 403, ErrorMessage: 'capability denied' }));
          }
          await chatHub.deleteMessage({ arn, messageId: msg.Id, reason: msg.Reason });
        } else if (action === 'DISCONNECT_USER') {
          if (!hasCapability(payload, 'DISCONNECT_USER')) {
            return ws.send(JSON.stringify({ Type: 'ERROR', RequestId: requestId, ErrorCode: 403, ErrorMessage: 'capability denied' }));
          }
          await chatHub.disconnectUser({ arn, userId: msg.UserId, reason: msg.Reason });
        } else {
          ws.send(JSON.stringify({ Type: 'ERROR', RequestId: requestId, ErrorCode: 400, ErrorMessage: `unknown action ${action}` }));
        }
      } catch (e) {
        ws.send(JSON.stringify({ Type: 'ERROR', RequestId: requestId, ErrorCode: 500, ErrorMessage: e.message }));
      }
    });

    ws.on('close', () => {
      chatHub.unsubscribe(arn, ws);
      log.info({ arn, userId: userInfo.userId }, 'disconnect');
    });
    ws.on('error', (e) => log.error({ arn, err: e.message }, 'ws error'));
  });

  return wss;
}

module.exports = { attach, parseUrl };
