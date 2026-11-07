'use strict';
/**
 * Socket.IO server for the operator dashboard's cluster event stream.
 *
 * This used to be the pre-WHIP signalling server: any origin, no auth, room /
 * webrtc / call events that created transports and consumers for whoever
 * asked, and a `dashboard:subscribe` that replayed every room's producer ids.
 * Together that let anyone with no login listen to any call. All signalling
 * now goes through WHIP/WHEP and the token-gated /api/channels routes, so the
 * only thing left here is the dashboard feed, and it requires ADMIN_TOKEN.
 *
 * Clients pass the token at connect time, either as
 *   io(url, { auth: { token } })                      (browser)
 * or as an `Authorization: Bearer <token>` handshake header (server tools).
 * Without a matching token the handshake is refused before any event runs.
 *
 * No CORS is configured: the dashboard is served from the SFU's own origin
 * and connects over the websocket transport.
 */

const crypto = require('crypto');
const socketIo = require('socket.io');
const log = require('../log').child({ subsystem: 'dashboard-socket' });

function sameSecret(presented, expected) {
  if (!presented || !expected) return false;
  const a = crypto.createHash('sha256').update(String(presented)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function handshakeToken(handshake) {
  const fromAuth = handshake && handshake.auth && handshake.auth.token;
  if (typeof fromAuth === 'string' && fromAuth.trim()) return fromAuth.trim();
  const header = (handshake && handshake.headers && handshake.headers.authorization) || '';
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

/** Socket.IO middleware: admit only a caller presenting ADMIN_TOKEN. */
function requireAdminToken(socket, next) {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) {
    log.warn('dashboard socket refused: ADMIN_TOKEN is unset');
    return next(new Error('server misconfigured: ADMIN_TOKEN unset'));
  }
  if (!sameSecret(handshakeToken(socket.handshake), expected)) {
    return next(new Error('admin token required'));
  }
  socket.data.isAdmin = true;
  return next();
}

class WebSocketHandler {
  constructor(server, dependencies) {
    this.server = server;
    this.dependencies = dependencies || {};
    this.io = null;
  }

  initialize() {
    this.io = socketIo(this.server);
    this.io.use(requireAdminToken);
    this.setupEventHandlers();
    log.info('dashboard socket initialized (admin token required)');
    return this.io;
  }

  setupEventHandlers() {
    this.io.on('connection', (socket) => {
      // Dashboard event stream subscription (supports scoped filtering).
      socket.on('dashboard:subscribe', (opts) => {
        if (!socket.data.isAdmin) return;
        opts = opts || {};
        socket.join('dashboard');
        if (opts.scope === 'channel' && opts.id) {
          socket.join(`dashboard:channel:${opts.id}`);
        }
        if (opts.scope === 'node' && opts.id) {
          socket.join(`dashboard:node:${opts.id}`);
        }
        const clusterEventStream = this.dependencies.clusterEventStream;
        if (clusterEventStream) {
          let recent = clusterEventStream.getRecentEvents();
          if (opts.scope === 'channel' && opts.id) {
            recent = recent.filter(e => e.data && (e.data.roomId === opts.id || e.data.channelArn === opts.id));
          } else if (opts.scope === 'node' && opts.id) {
            recent = recent.filter(e => e.nodeId === opts.id);
          }
          socket.emit('cluster:replay', recent);
        }
      });

      socket.on('dashboard:unsubscribe', (opts) => {
        opts = opts || {};
        if (opts.scope === 'channel' && opts.id) {
          socket.leave(`dashboard:channel:${opts.id}`);
        }
        if (opts.scope === 'node' && opts.id) {
          socket.leave(`dashboard:node:${opts.id}`);
        }
      });

      socket.on('error', (error) => {
        log.warn({ err: error && error.message, socketId: socket.id }, 'dashboard socket error');
      });
    });
  }

  broadcastToAll(event, data) {
    this.io.emit(event, data);
  }

  getClientCount() {
    return this.io ? this.io.sockets.sockets.size : 0;
  }
}

module.exports = WebSocketHandler;
module.exports.requireAdminToken = requireAdminToken;
