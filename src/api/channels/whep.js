const log = require('../../log').child({ subsystem: 'api-channels' });
// POST /api/channels/:arn/whep   Content-Type: application/sdp
// Body = SDP offer (recvonly). Returns 201 with SDP answer body and Location header.
// V1: consumes the first available producer of each kind in the channel.
// Multi-stream consumption = open multiple WHEP sessions (one per producer).

const sdpTransform = require('sdp-transform');
const { parseOffer, buildAnswer } = require('../../whip/sdpUtils');
const bearerAuthFactory = require('../../auth/bearerAuth');
const lifecycle = require('../../cluster/lifecycle');
const flags = require('../../config/flags');

function findProducerOfKind(deps, arn, kind) {
  const room = deps.roomManager.getRoom(arn);
  if (room) {
    for (const part of room.participants.values()) {
      for (const p of part.producers.values()) {
        if (p.kind !== kind) continue;
        const live = deps.transportManager && deps.transportManager.getProducer(p.id);
        if (live && !live.closed) return p.id;
      }
    }
  }
  // Fallback: piped producers from other nodes (registered in meshPipeManager).
  if (deps.meshPipeManager) {
    for (const [id, info] of deps.meshPipeManager.pipedProducers) {
      if (info.roomId === arn && info.kind === kind) return id;
    }
  }
  return null;
}

module.exports = (deps) => {
  const requireAuth = flags.WHEP_REQUIRE_AUTH;
  const auth = requireAuth
    ? bearerAuthFactory(deps.channelStore)({ allowStreamKey: true, allowJwt: true, requireRole: 'subscriber' })
    : (req, res, next) => next();
  return [auth, async (req, res) => {
  // Drain guard: don't bind new viewers to a pod that's about to exit —
  // the WHEP session would die seconds later. 503 + Retry-After bumps the
  // client to whichever pod replaces this one in the StatefulSet.
  if (lifecycle.isDraining()) {
    return res.status(503)
      .set('Retry-After', '5')
      .type('application/json')
      .send(JSON.stringify({ error: 'pod draining', retryAfter: 5 }));
  }
  try {
    const arn = decodeURIComponent(req.params.arn);
    const ch = await deps.channelStore.get(arn);
    if (!ch) return res.status(404).type('text/plain').send('channel not found');

    // Phase 2: If distributed-core is active, redirect to owner if channel is on another node
    if (deps.clusterAdapter) {
      const entity = deps.clusterAdapter.roomScope.getEntity(arn);
      if (entity && !deps.clusterAdapter.roomScope.isLocal(arn)) {
        log.info({ arn, ownerNodeId: entity.ownerNodeId }, 'WHEP redirecting to owner');
        return res.status(307).json({
          redirect: true,
          nodeId: entity.ownerNodeId,
          channelArn: arn
        });
      }
    }

    const sdp = req.body;
    if (typeof sdp !== 'string' || !sdp.includes('v=0')) {
      return res.status(415).type('text/plain').send('expected application/sdp body');
    }

    const { parsed, dtlsParameters } = parseOffer(sdp);

    const tInfo = await deps.transportManager.createConsumerTransport({
      roomId: arn, participantId: `whep-${Date.now()}`
    });
    await deps.transportManager.connectTransport(tInfo.id, dtlsParameters);

    // For each m-line in the offer, find a matching producer and consume.
    const consumers = [];
    const producerSurrogates = []; // shape buildAnswer expects
    for (const m of parsed.media) {
      if (m.type !== 'audio' && m.type !== 'video') continue;
      const producerId = findProducerOfKind(deps, arn, m.type);
      if (!producerId) {
        producerSurrogates.push(null);
        continue;
      }
      if (!deps.transportManager.canConsume(tInfo.id, {
        producerId, rtpCapabilities: deps.router.rtpCapabilities
      })) {
        producerSurrogates.push(null);
        continue;
      }
      const c = await deps.transportManager.createConsumer(tInfo.id, {
        producerId,
        rtpCapabilities: deps.router.rtpCapabilities,
        paused: false
      });
      consumers.push(c.consumer);
      // Use the offer's mid so Chrome maps RTP to the correct transceiver.
      // mediasoup's consumer.rtpParameters.mid is an internal value that won't
      // match the browser's transceiver mid from the offer.
      const offerMid = m.mid != null ? String(m.mid) : String(producerSurrogates.length);
      producerSurrogates.push({
        rtpParameters: {
          mid: offerMid,
          codecs: c.consumer.rtpParameters.codecs,
          headerExtensions: c.consumer.rtpParameters.headerExtensions,
          encodings: c.consumer.rtpParameters.encodings,
          rtcp: c.consumer.rtpParameters.rtcp
        }
      });
    }

    if (consumers.length === 0) {
      return res.status(409).type('text/plain').send('no producers available in channel');
    }

    // Filter parsed offer to only m-lines we answered (drop nulls)
    const offerForAnswer = {
      ...parsed,
      media: parsed.media.filter((_, i) => producerSurrogates[i])
    };
    const compactProducers = producerSurrogates.filter(Boolean);
    // Patch direction in answer to sendonly via post-process below
    let answerSdp = buildAnswer({
      transport: tInfo,
      producers: compactProducers,
      parsedOffer: offerForAnswer
    });
    // sdpUtils marks recvonly (it was built for WHIP); flip to sendonly for WHEP.
    answerSdp = answerSdp.replace(/a=recvonly/g, 'a=sendonly');

    // Increment viewer counter on successful WHEP connection (hub#798)
    if (deps.quotaEnforcer) {
      await deps.quotaEnforcer.incrementViewers(arn);
    }

    // Session cleanup on transport disconnect/timeout (hub#1033)
    const cleanupSession = () => {
      log.info({ arn, transportId: tInfo.id }, 'WHEP session cleanup triggered');
      // Tear down consumers
      for (const c of consumers) {
        try { c.close(); } catch (_) {}
      }
      // Decrement viewer counter
      if (deps.quotaEnforcer) {
        deps.quotaEnforcer.decrementViewers(arn).catch(() => {});
      }
      // Remove transport from manager
      if (deps.transportManager) {
        deps.transportManager.transports.delete(tInfo.id);
      }
    };

    // Listen for transport state changes (hub#1033)
    if (tInfo.transport && tInfo.transport.observer) {
      tInfo.transport.observer.on('dtlsstatechange', (state) => {
        if (state === 'closed' || state === 'failed') {
          log.info({ arn, transportId: tInfo.id, dtlsState: state }, 'WHEP transport closed/failed');
          cleanupSession();
        }
      });
    }

    // Watchdog: cleanup if transport stuck in 'connecting' for >60s (hub#1033)
    const watchdogTimer = setTimeout(() => {
      if (tInfo.transport && tInfo.transport.dtlsState === 'connecting') {
        log.warn({ arn, transportId: tInfo.id }, 'WHEP transport stuck in connecting state, cleaning up');
        try { tInfo.transport.close(); } catch (_) {}
        cleanupSession();
      }
    }, 60000);

    // Clear watchdog if session closes normally
    if (tInfo.transport && tInfo.transport.observer) {
      tInfo.transport.observer.once('close', () => {
        clearTimeout(watchdogTimer);
      });
    }

    // Request keyframes after DTLS completes. mediasoup sends an initial PLI
    // on consumer creation but the transport may not be connected yet (DTLS
    // handshake happens after the browser processes the answer). Fire additional
    // PLIs to ensure the decoder starts.
    const videoConsumers = consumers.filter(c => c.kind === 'video');
    if (videoConsumers.length) {
      const requestKeyFrames = () => {
        for (const c of videoConsumers) {
          try { c.requestKeyFrame(); } catch (_) {}
        }
      };
      setTimeout(requestKeyFrames, 500);
      setTimeout(requestKeyFrames, 1500);
      setTimeout(requestKeyFrames, 3000);
    }

    res.status(201)
      .set('Content-Type', 'application/sdp')
      .set('Location', `/api/channels/${encodeURIComponent(arn)}/whep/${tInfo.id}`)
      .send(answerSdp);
  } catch (err) {
    log.error({ err: err.message }, 'WHEP failed');
    res.status(500).type('text/plain').send(err.message);
  }
  }];
};
