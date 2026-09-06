const log = require('../../log').child({ subsystem: 'api-channels' });
// Channel-aware mediasoup transport API.
// Mounts under /api/channels/:arn/* - delegates to TransportManager / MeshPipeManager.
// Stream-key Bearer auth required on producer paths; consumer paths are open.

const express = require('express');
const bearerAuthFactory = require('../../auth/bearerAuth');

async function ensureRoomParticipant(roomManager, arn, participantId) {
  let room = roomManager.getRoom(arn);
  if (!room) room = await roomManager.createRoom({ roomId: arn });
  if (!room.participants.has(participantId)) {
    room.participants.set(participantId, {
      id: participantId,
      transports: new Map(),
      producers: new Map(),
      consumers: new Map(),
      metadata: {}
    });
  }
  return room;
}

module.exports = (deps) => {
  const r = express.Router({ mergeParams: true });
  const { router, transportManager, roomManager, meshPipeManager, channelStore, webhookDispatcher, streamEventsHub } = deps;
  const producerAuth = bearerAuthFactory(channelStore)({ allowStreamKey: true, allowJwt: true, requireRole: 'publisher' });

  r.get('/rtpCapabilities', (req, res) => {
    res.json(router.rtpCapabilities);
  });

  r.get('/producers', (req, res) => {
    const arn = decodeURIComponent(req.params.arn);
    const out = [];
    const room = roomManager.getRoom(arn);
    if (room) {
      for (const part of room.participants.values()) {
        for (const p of part.producers.values()) {
          out.push({
            id: p.id,
            kind: p.kind,
            participantId: part.id,
            isPiped: !!p.isPiped,
            sourceNode: p.sourceNode || null
          });
        }
      }
    }
    res.json(out);
  });

  // All four signaling routes below read JSON bodies (rtpParameters /
  // rtpCapabilities run 10–20KB for full simulcast permutations). 32kb
  // matches the jsonBody cap in src/handlers/api/index.js. There is no
  // app-level parser — this mount is what makes req.body exist here.
  r.use(express.json({ limit: '32kb' }));

  // POST /transports {role, participantId?}
  r.post('/transports', async (req, res, next) => {
    const role = (req.body && req.body.role) || (req.query.role || 'consumer').toString();
    if (role === 'producer') {
      return producerAuth(req, res, () => createTransport(req, res, role));
    }
    return createTransport(req, res, role);
  });

  async function createTransport(req, res, role) {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const participantId = (req.body && req.body.participantId) || `anon-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
      await ensureRoomParticipant(roomManager, arn, participantId);
      const tr = role === 'producer'
        ? await transportManager.createProducerTransport({ roomId: arn, participantId })
        : await transportManager.createConsumerTransport({ roomId: arn, participantId });
      res.json({
        id: tr.id,
        role,
        participantId,
        iceParameters: tr.iceParameters,
        iceCandidates: tr.iceCandidates,
        dtlsParameters: tr.dtlsParameters
      });
    } catch (e) { res.status(500).json({ error: e.message }); }
  }

  r.post('/transports/:tid/connect', async (req, res) => {
    try {
      await transportManager.connectTransport(req.params.tid, req.body.dtlsParameters);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.post('/transports/:tid/produce', producerAuth, async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const { kind, rtpParameters, participantId } = req.body;
      const displayName = (req.token && typeof req.token.displayName === 'string' && req.token.displayName)
        || undefined;
      const producer = await transportManager.createProducer(req.params.tid, { kind, rtpParameters });
      if (participantId) {
        await roomManager.addProducerToParticipant(arn, participantId, producer.id, { kind, ...(displayName ? { displayName } : {}) });
      }
      const live = transportManager.getProducer(producer.id);
      if (meshPipeManager) {
        meshPipeManager.fanOutProducer({ producer: live, roomId: arn, participantId })
          .catch(err => log.error({ err: err.message }, 'channel fan-out failed'));
      }
      if (streamEventsHub) {
        streamEventsHub.emit(arn, 'producer.added', {
          producerId: producer.id, kind: producer.kind, participantId, displayName, isPiped: false
        });
        if (live && live.observer) {
          live.observer.once('close', () => {
            streamEventsHub.emit(arn, 'producer.removed', {
              producerId: producer.id, kind: producer.kind, participantId
            });
          });
        }
      }
      if (deps.recordingManager) {
        deps.recordingManager.startRecording(arn)
          .catch(err => {
            // Both are expected, self-resolving states rather than failures:
            // NO_PRODUCERS = DTLS still handshaking; AWAITING_PARTICIPANTS =
            // a conversation channel with only one person publishing so far.
            // The K14 tick re-drives both.
            const expected = err && (err.code === 'NO_PRODUCERS' || err.code === 'AWAITING_PARTICIPANTS');
            if (!expected) log.error({ err: err.message }, 'channel recording start failed');
          });
      }
      if (deps.thumbnailManager && producer.kind === 'video') {
        deps.thumbnailManager.ensureChannel(arn)
          .catch(err => { if (err && err.code !== 'NO_PRODUCERS') log.error({ err: err.message }, 'channel thumbnail start failed'); });
      }
      if (webhookDispatcher) {
        webhookDispatcher.emit(arn, 'stream.started', {
          participantId, kind: producer.kind, producerId: producer.id
        }).catch(() => {});
        if (live && live.observer) {
          live.observer.once('close', () => {
            webhookDispatcher.emit(arn, 'stream.ended', {
              participantId, kind: producer.kind, producerId: producer.id
            }).catch(() => {});
          });
        }
      }
      res.json({ id: producer.id, kind: producer.kind });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.post('/transports/:tid/consume', async (req, res) => {
    try {
      const { producerId, rtpCapabilities } = req.body;
      if (!transportManager.canConsume(req.params.tid, { producerId, rtpCapabilities })) {
        return res.status(400).json({ error: 'cannot consume' });
      }
      const consumer = await transportManager.createConsumer(req.params.tid, {
        producerId, rtpCapabilities, paused: false
      });
      res.json({
        id: consumer.id,
        producerId,
        kind: consumer.kind,
        rtpParameters: consumer.rtpParameters,
        type: consumer.type
      });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  return r;
};

module.exports._internal = { ensureRoomParticipant };
