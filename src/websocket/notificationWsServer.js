'use strict';

// WebSocket server for per-user live notification push.
// Path: /api/me/notifications/ws?token=<JWT>
//
// On connect: subscribes to Redis pub/sub channel `user:<userId>:notifications`.
// On message: ignores (read/ack flow is REST-only).

const url = require('url');
const { WebSocketServer } = require('ws');
const { verify } = require('../auth/participantTokens');
const log = require('../log').child({ subsystem: 'notif-ws' });

const PATH = '/api/me/notifications/ws';

function attach(httpServer, { redisMesh, secret }) {
  const wss = new WebSocketServer({ noServer: true });
  // Map userId -> Set<ws> for local fan-out without extra sub
  const userSockets = new Map();

  httpServer.on('upgrade', (req, socket, head) => {
    const u = url.parse(req.url, true);
    if (u.pathname !== PATH) return;
    const token = u.query.token || (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
    let payload;
    try { payload = verify(token, secret ? { secret } : undefined); }
    catch {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, { payload });
    });
  });

  wss.on('connection', async (ws, _req, { payload }) => {
    const userId = payload.sub || payload.userId || null;
    if (!userId) { ws.close(4001, 'no userId'); return; }
    log.info({ userId }, 'notif-ws connect');

    let s = userSockets.get(userId);
    if (!s) { s = new Set(); userSockets.set(userId, s); }
    s.add(ws);

    // Subscribe via Redis pub/sub if we have redisMesh
    let subClient = null;
    const channel = `user:${userId}:notifications`;
    if (redisMesh && redisMesh.connected && typeof redisMesh.duplicateForPubSub === 'function') {
      try {
        subClient = redisMesh.duplicateForPubSub();
        if (typeof subClient.connect === 'function' && !subClient.isOpen) {
          await subClient.connect();
        }
        await subClient.subscribe(channel, (raw) => {
          if (ws.readyState === 1) ws.send(raw);
        });
      } catch (e) {
        log.warn({ err: e.message, userId }, 'notif sub failed');
        subClient = null;
      }
    }

    ws.on('close', () => {
      const set = userSockets.get(userId);
      if (set) { set.delete(ws); if (!set.size) userSockets.delete(userId); }
      if (subClient) { try { subClient.quit(); } catch (_) {} }
    });
  });

  return wss;
}

module.exports = { attach };
