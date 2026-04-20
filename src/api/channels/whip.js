// POST /api/channels/:arn/whip   Content-Type: application/sdp   Authorization: Bearer <streamKey>
// Body = SDP offer. Returns 201 with SDP answer body and Location header.
// Implements minimum-viable WHIP (RFC 9725 / draft-ietf-wish-whip).

const { parseOffer, buildAnswer } = require('../../whip/sdpUtils');

module.exports = (deps) => async (req, res) => {
  try {
    const arn = decodeURIComponent(req.params.arn);
    const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
    if (!m) return res.status(401).type('text/plain').send('missing bearer stream key');
    const ch = await deps.channelStore.resolveByKey(m[1].trim());
    if (!ch || ch.arn !== arn) return res.status(403).type('text/plain').send('invalid stream key');

    const sdp = req.body;
    if (typeof sdp !== 'string' || !sdp.includes('v=0')) {
      return res.status(415).type('text/plain').send('expected application/sdp body');
    }

    const { parsed, dtlsParameters, mediaPlans } = parseOffer(sdp);

    const participantId = req.query.participantId || `whip-${Date.now()}`;
    const room = deps.roomManager.getRoom(arn) || await deps.roomManager.createRoom({ roomId: arn });
    if (!room.participants.has(participantId)) {
      room.participants.set(participantId, {
        id: participantId,
        transports: new Map(),
        producers: new Map(),
        consumers: new Map(),
        metadata: { isPiped: false }
      });
    }

    const tInfo = await deps.transportManager.createProducerTransport({
      roomId: arn, participantId
    });
    await deps.transportManager.connectTransport(tInfo.id, dtlsParameters);

    const producers = [];
    for (const plan of mediaPlans) {
      const p = await deps.transportManager.createProducer(tInfo.id, {
        kind: plan.kind, rtpParameters: plan.rtpParameters
      });
      const live = deps.transportManager.getProducer(p.id);
      producers.push(live);
      await deps.roomManager.addProducerToParticipant(arn, participantId, p.id, { kind: plan.kind });
      if (deps.meshPipeManager) {
        deps.meshPipeManager.fanOutProducer({ producer: live, roomId: arn, participantId })
          .catch(err => console.error('[WHIP] fan-out failed:', err.message));
      }
    }

    const answerSdp = buildAnswer({ transport: tInfo, producers, parsedOffer: parsed });

    res.status(201)
      .set('Content-Type', 'application/sdp')
      .set('Location', `/api/channels/${encodeURIComponent(arn)}/whip/${tInfo.id}`)
      .send(answerSdp);
  } catch (err) {
    console.error('[WHIP] failed:', err);
    res.status(500).type('text/plain').send(err.message);
  }
};
