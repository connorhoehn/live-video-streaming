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
const { whepRateLimit } = require('../../middleware/rateLimiter');

async function findProducerOfKind(deps, arn, kind, source) {
  // Tier 1: check local room producers
  const room = deps.roomManager.getRoom(arn);
  if (room && room.participants) {
    for (const part of Object.values(room.participants)) {
      const prods = part.producers instanceof Map ? part.producers.values() : Object.values(part.producers || {});
      for (const p of prods) {
        if (p.kind === kind) {
          const pSource = (p.appData && p.appData.source) || p.source;
          if (source && pSource && pSource !== source) continue;
          return p.id;
        }
      }
    }
  }
  // Tier 2: piped producers from other nodes (registered in meshPipeManager).
  if (deps.meshPipeManager) {
    for (const [id, info] of deps.meshPipeManager.pipedProducers) {
      if (info.roomId === arn && info.kind === kind) {
        if (source && info.source && info.source !== source) continue;
        return id;
      }
    }
  }
  // Tier 3: on-demand pipe-pull via PeerMessaging (cross-pod pull)
  if (deps.clusterAdapter && deps.clusterAdapter.peer && deps.clusterAdapter.sourceProducerScope) {
    try {
      const prefix = source
        ? `srcproducers:${arn}:${kind}:${source}:`
        : `srcproducers:${arn}:${kind}:`;
      const entities = deps.clusterAdapter.registry.getEntitiesByPrefix(prefix);
      for (const entity of entities) {
        const meta = entity.metadata;
        if (!meta || meta.ownerNodeId === deps.nodeId) continue;
        if (source && meta.source && meta.source !== source) continue;
        try {
          const result = await deps.clusterAdapter.peer.requestPeer(
            meta.ownerNodeId,
            'sfu:pipe:pull',
            {
              producerId: meta.producerId,
              channelArn: arn,
              kind,
              requesterNodeId: deps.nodeId,
            },
            { timeoutMs: 4000 }
          );
          if (result && deps.meshPipeManager) {
            const produced = await deps.meshPipeManager.handleRemoteProduce({
              sourceNodeId: result.sourceNodeId,
              originalProducerId: result.originalProducerId,
              id: result.id,
              kind: result.kind,
              rtpParameters: result.rtpParameters,
              paused: result.paused,
              roomId: arn,
              participantId: result.participantId,
            });
            return produced.id;
          }
        } catch (pullErr) {
          log.warn({ err: pullErr.message, ownerNodeId: meta.ownerNodeId, producerId: meta.producerId }, 'pipe-pull request failed');
        }
      }
    } catch (err) {
      log.warn({ err: err.message }, 'Tier 3 pipe-pull discovery failed');
    }
  }
  return null;
}

module.exports = (deps) => {
  const requireAuth = flags.WHEP_REQUIRE_AUTH;
  const auth = requireAuth
    ? bearerAuthFactory(deps.channelStore)({ allowStreamKey: true, allowJwt: true, requireRole: 'subscriber' })
    : (req, res, next) => next();
  const rateLimit = whepRateLimit();
  return [rateLimit, auth, async (req, res) => {
  // Drain guard: don't bind new viewers to a pod that's about to exit —
  // the WHEP session would die seconds later. 503 + Retry-After bumps the
  // client to whichever pod replaces this one in the StatefulSet.
  if (lifecycle.isDraining()) {
    return res.status(503)
      .set('Retry-After', '5')
      .type('application/json')
      .send(JSON.stringify({ error: 'pod draining', retryAfter: 5 }));
  }

  // Connection limit guard: prevent single-pod overload. If the pod is at
  // capacity, return 503 so the load balancer routes to other pods.
  const currentConnections = deps.getTotalTransportCount
    ? deps.getTotalTransportCount()
    : (deps.transportManager ? deps.transportManager.getTransportCount() : 0);
  if (currentConnections >= flags.MAX_CONNECTIONS) {
    log.warn({ currentConnections, maxConnections: flags.MAX_CONNECTIONS }, 'WHEP connection limit reached');
    return res.status(503)
      .set('Retry-After', '10')
      .type('application/json')
      .send(JSON.stringify({ error: 'connection limit reached', retryAfter: 10 }));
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

    // Round-robin across workers for load distribution
    const { transportManager: tm, router: workerRouter } = deps.getNextTransportManager
      ? deps.getNextTransportManager()
      : { transportManager: deps.transportManager, router: deps.router };

    const tInfo = await tm.createConsumerTransport({
      roomId: arn, participantId: `whep-${Date.now()}`
    });
    await tm.connectTransport(tInfo.id, dtlsParameters);

    // Optional source filter: ?source=camera|screen|all (default: all)
    const sourceFilter = req.query.source || null;

    // For each m-line in the offer, find a matching producer and consume.
    const consumers = [];
    const producerSurrogates = []; // shape buildAnswer expects
    for (const m of parsed.media) {
      if (m.type !== 'audio' && m.type !== 'video') continue;
      const wantSource = (m.type === 'video' && sourceFilter && sourceFilter !== 'all')
        ? sourceFilter : undefined;
      const producerId = await findProducerOfKind(deps, arn, m.type, wantSource);
      if (!producerId) {
        producerSurrogates.push(null);
        continue;
      }
      if (!tm.canConsume(tInfo.id, {
        producerId, rtpCapabilities: workerRouter.rtpCapabilities
      })) {
        producerSurrogates.push(null);
        continue;
      }
      const c = await tm.createConsumer(tInfo.id, {
        producerId,
        rtpCapabilities: workerRouter.rtpCapabilities,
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

    // ── WHEP session cleanup ──────────────────────────────────────────────────
    // Monitor transport DTLS state. When it goes to 'closed' or 'failed',
    // close all consumers and decrement the viewer counter. Also set a 60s
    // timeout for transports stuck in 'connecting' that never complete.
    const transport = tInfo.transport;
    let sessionCleaned = false;
    const cleanupSession = () => {
      if (sessionCleaned) return;
      sessionCleaned = true;
      for (const c of consumers) {
        try { c.close(); } catch (_) {}
      }
      if (deps.quotaEnforcer) {
        deps.quotaEnforcer.decrementViewers(arn).catch(() => {});
      }
      try { transport.close(); } catch (_) {}
      log.info({ arn, transportId: tInfo.id }, 'WHEP session cleaned up');
    };

    if (transport && typeof transport.on === 'function') {
      transport.on('dtlsstatechange', (state) => {
        if (state === 'closed' || state === 'failed') {
          cleanupSession();
        }
      });
    }

    // 60s timeout: if transport is stuck in 'connecting', forcibly close it.
    const connectingTimeout = setTimeout(() => {
      if (sessionCleaned) return;
      // Check if transport is still in a non-connected state
      const dtlsState = transport && transport.dtlsState;
      if (dtlsState === 'connecting' || dtlsState === 'new') {
        log.warn({ arn, transportId: tInfo.id, dtlsState }, 'WHEP transport stuck in connecting, cleaning up');
        cleanupSession();
      }
    }, 60000);
    if (connectingTimeout.unref) connectingTimeout.unref();

    res.status(201)
      .set('Content-Type', 'application/sdp')
      .set('Location', `/api/channels/${encodeURIComponent(arn)}/whep/${tInfo.id}`)
      .send(answerSdp);
  } catch (err) {
    // SDP validation errors → 400
    if (err.code && err.code.startsWith('SDP_')) {
      return res.status(400).type('text/plain').send(err.message);
    }
    log.error({ err: err.message }, 'WHEP failed');
    res.status(500).type('text/plain').send(err.message);
  }
  }];
};
