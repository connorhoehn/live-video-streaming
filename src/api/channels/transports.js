const log = require('../../log').child({ subsystem: 'api-channels' });
// Channel-aware mediasoup transport API.
// Mounts under /api/channels/:arn/* - delegates to TransportManager / MeshPipeManager.
//
// Auth: every route except GET /rtpCapabilities needs a Bearer credential
// scoped to :arn — the channel's stream key, a participant JWT minted for
// this arn, or ADMIN_TOKEN. Producer paths additionally need the publisher
// role. connect/produce/consume also refuse a transport that belongs to a
// different channel, and consume refuses a producer that is not in this
// channel, so neither a transport id nor a producer id is a credential.
// (Consumer paths used to be open, which let anyone holding a producer id
// receive that producer's media — security review 2026-11-06.)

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
  const participantAuth = bearerAuthFactory(channelStore)({ allowStreamKey: true, allowJwt: true });

  // The transport must exist and belong to :arn.
  function transportInChannel(req, res, next) {
    const arn = decodeURIComponent(req.params.arn);
    const info = transportManager.getTransport ? transportManager.getTransport(req.params.tid) : null;
    if (!info || info.roomId !== arn) {
      return res.status(403).json({ error: 'transport does not belong to this channel' });
    }
    return next();
  }

  r.get('/rtpCapabilities', (req, res) => {
    res.json(router.rtpCapabilities);
  });

  r.get('/producers', participantAuth, (req, res) => {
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
    return participantAuth(req, res, () => createTransport(req, res, role));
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

  r.post('/transports/:tid/connect', participantAuth, transportInChannel, async (req, res) => {
    try {
      await transportManager.connectTransport(req.params.tid, req.body.dtlsParameters);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.post('/transports/:tid/produce', producerAuth, transportInChannel, async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const { kind, rtpParameters } = req.body;
      // participantId: the body is the client's *stated* identity, but the
      // transport already knows whose it is — POST /transports resolved it
      // (defaulting to `anon-…`), called ensureRoomParticipant with it, and
      // returned it to this same caller. Falling back to the transport's copy
      // is what keeps `stream.started` / `stream.ended` / `producer.added` /
      // `producer.removed` carrying a participant at all when the client
      // omits it from the produce body.
      //
      // Deliberately NOT a freshly-minted id the way the WHIP path defaults
      // to `whip-<Date.now()>` (index.js:348). WHIP is one request per
      // publisher, so a per-request id IS the publisher; this route is called
      // once per TRACK, so a per-request id would file a peer's audio and
      // video under two different phantom participants — splitting the
      // per-peer recording legs and the roster. The transport is the correct
      // identity scope here.
      const transportInfo = transportManager.getTransport(req.params.tid);
      const participantId = req.body.participantId
        || (transportInfo && transportInfo.participantId)
        || undefined;
      if (!participantId) {
        // Unreachable through POST /transports (which always assigns one).
        // Logged rather than rejected so an oddly-created transport still
        // produces media — the declared schema marks participantId optional.
        log.warn({ arn, transportId: req.params.tid },
          'produce: no participantId on body or transport — emitting unattributed producer events');
      }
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

  r.post('/transports/:tid/consume', participantAuth, transportInChannel, async (req, res) => {
    try {
      const { producerId, rtpCapabilities } = req.body;
      if (!producerInChannel(deps, decodeURIComponent(req.params.arn), producerId)) {
        return res.status(403).json({ error: 'producer does not belong to this channel' });
      }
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

// Is `producerId` one of :arn's producers — local (room roster) or piped in
// from another pod (MeshPipeManager)?
function producerInChannel(deps, arn, producerId) {
  if (!producerId) return false;
  const room = deps.roomManager && deps.roomManager.getRoom(arn);
  if (room && room.participants) {
    for (const part of room.participants.values()) {
      if (part.producers && part.producers.has(producerId)) return true;
    }
  }
  const piped = deps.meshPipeManager && deps.meshPipeManager.pipedProducers;
  if (piped && typeof piped.get === 'function') {
    const info = piped.get(producerId);
    if (info && info.roomId === arn) return true;
  }
  return false;
}

module.exports._internal = { ensureRoomParticipant, producerInChannel };
