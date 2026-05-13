// Stage discovery WebSocket endpoint (hub#146 G1 follow-up).
// Path: /api/channels/:arn/ws
//
// Consumed by @local-ivs/web-broadcast Stage SDK (web-broadcast-shim/) for
// participant discovery push. The shim opens this socket after join() and
// expects producer.added / producer.removed / participant.left frames.
//
// Wire shape (JSON frames, one per ws.send):
//   client -> { type: 'subscribe-channel', channelArn, participantId, token }
//   server -> { type: 'subscribed', channelArn }
//   server -> { type: 'producer.added',  channelArn, producerId, participantId, kind, ... }
//   server -> { type: 'producer.removed', channelArn, producerId, participantId, kind, ... }
//   server -> { type: 'participant.left', channelArn, participantId, ... }
//
// Auth: bearer JWT (RS256 via participantTokens / JWKS / HS256 fallback).
// Token's `arn` claim must match the channel arn in the URL path. Role is
// not gated here — both publishers and subscribers need discovery push.
//
// Internally this attaches itself as a "socket"-shaped subscriber on
// StreamEventsHub. The hub calls subscriber.emit('stream-event', msg);
// the adapter flattens msg.data into the top-level frame so the shim's
// normalizeParticipant() can read participantId/producerId at the root.

const url = require('url');
const { WebSocketServer } = require('ws');
const { verifyAny } = require('../auth/bearerAuth');
const log = require('../log').child({ subsystem: 'stage-ws' });

const PATH_RE = /^\/api\/channels\/([^/]+)\/ws\/?$/;

function parseUrl(reqUrl) {
  const u = url.parse(reqUrl, true);
  const m = u.pathname && u.pathname.match(PATH_RE);
  if (!m) return null;
  return { arn: decodeURIComponent(m[1]), query: u.query };
}

// Adapt a raw `ws` connection to the socket.io-shaped interface that
// StreamEventsHub.emit() expects (sock.emit('stream-event', msg)).
// Flattens msg.data into the top-level JSON frame.
function makeHubSubscriber(ws, arn) {
  return {
    arn,
    emit(_event, msg) {
      if (ws.readyState !== 1) return; // OPEN
      // Flatten msg.data into the top-level frame so the shim's
      // normalizeParticipant() reads producerId/participantId at the root.
      // Preserve sourceNodeId at top level — set by streamEventsHub on
      // cross-pod fan-out so operators can trace event provenance across
      // pods. Without this, all events appear sourceless when arriving
      // via cluster pubsub.
      const flat = Object.assign(
        {
          type: msg.type,
          channelArn: msg.channelArn,
          occurredAt: msg.occurredAt,
          ...(msg.sourceNodeId ? { sourceNodeId: msg.sourceNodeId } : {}),
        },
        msg.data || {}
      );
      try { ws.send(JSON.stringify(flat)); } catch (_) { /* */ }
    },
  };
}

function attach(httpServer, { streamEventsHub, roomManager }) {
  if (!streamEventsHub) {
    throw new Error('stageWsServer.attach: streamEventsHub is required');
  }
  if (!roomManager) {
    log.warn('stageWsServer.attach: roomManager not provided — late-joiner replay disabled');
  }

  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req, socket, head) => {
    const parsed = parseUrl(req.url);
    if (!parsed) return; // not for us — let other upgrade handlers (chat) try
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, { arn: parsed.arn });
    });
  });

  wss.on('connection', (ws, req, ctx) => {
    const { arn } = ctx;
    let subscriber = null;
    let subscribedArn = null;
    let authed = false;

    const closeWith = (code, reason) => {
      try { ws.close(code, reason); } catch (_) { /* */ }
    };

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); }
      catch { return; }

      if (msg.type !== 'subscribe-channel') {
        // Future-proof: ignore unknown frames rather than dropping the connection.
        return;
      }

      if (authed) {
        // Idempotent re-subscribe to the same arn is a no-op; cross-arn
        // re-subscribes are not supported on a single socket.
        return;
      }

      const token = msg.token;
      if (!token) {
        try { ws.send(JSON.stringify({ type: 'error', code: 401, message: 'missing token' })); } catch (_) {}
        return closeWith(4401, 'unauthorized');
      }

      let payload;
      try {
        payload = await verifyAny(token);
      } catch (e) {
        try { ws.send(JSON.stringify({ type: 'error', code: 401, message: 'invalid token' })); } catch (_) {}
        return closeWith(4401, 'unauthorized');
      }

      if (payload.arn !== arn) {
        try { ws.send(JSON.stringify({ type: 'error', code: 403, message: 'arn mismatch' })); } catch (_) {}
        return closeWith(4403, 'forbidden');
      }

      authed = true;
      subscribedArn = arn;
      subscriber = makeHubSubscriber(ws, arn);
      streamEventsHub.subscribe(arn, subscriber);

      log.info({ arn, participantId: msg.participantId, role: payload.role }, 'subscribed');
      try {
        ws.send(JSON.stringify({ type: 'subscribed', channelArn: arn }));
      } catch (_) { /* */ }

      // Replay existing producer state so late joiners discover publishers
      // that started BEFORE their subscribe. Without this, the second-to-join
      // browser sees "1 in call" (only itself) while the first-to-join
      // correctly sees "2 in call" — asymmetric because the SFU only
      // delivered events post-subscribe by default.
      if (roomManager && typeof roomManager.getRoomProducers === 'function') {
        try {
          const selfId = msg.participantId || null;
          const existing = roomManager.getRoomProducers(arn, selfId);
          for (const p of existing) {
            try {
              ws.send(JSON.stringify({
                type: 'producer.added',
                channelArn: arn,
                occurredAt: new Date().toISOString(),
                producerId: p.id,
                participantId: p.participantId,
                kind: p.kind,
                isPiped: false,
              }));
            } catch (_) { /* */ }
          }
          if (existing.length > 0) {
            log.info({ arn, replayed: existing.length }, 'replayed existing producers to late joiner');
          }
        } catch (e) {
          log.warn({ arn, err: e.message }, 'producer replay failed');
        }
      }
    });

    ws.on('close', () => {
      if (subscriber && subscribedArn) {
        streamEventsHub.unsubscribe(subscribedArn, subscriber);
      }
      log.info({ arn }, 'disconnect');
    });
    ws.on('error', (e) => log.error({ arn, err: e.message }, 'ws error'));
  });

  return wss;
}

module.exports = { attach, parseUrl };
