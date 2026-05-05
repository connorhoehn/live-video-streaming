const log = require('../../log').child({ subsystem: 'api-channels' });
// POST /api/channels/:arn/whip   Content-Type: application/sdp   Authorization: Bearer <streamKey>
// Body = SDP offer. Returns 201 with SDP answer body and Location header.
// Implements minimum-viable WHIP (RFC 9725 / draft-ietf-wish-whip).

const { parseOffer, buildAnswer } = require('../../whip/sdpUtils');
const bearerAuthFactory = require('../../auth/bearerAuth');
const lifecycle = require('../../cluster/lifecycle');
const { MAX_CONNECTIONS } = require('../../config/flags');
const { whipRateLimit } = require('../../middleware/rateLimiter');

module.exports = (deps) => {
  const auth = bearerAuthFactory(deps.channelStore)({ allowStreamKey: true, allowJwt: true, requireRole: 'publisher' });
  const rateLimit = whipRateLimit();
  return [rateLimit, auth, async (req, res) => {
  // Drain guard: once SIGTERM has fired we stop accepting new publishes so
  // existing recordings can flush. Client should retry against another pod.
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
  if (currentConnections >= MAX_CONNECTIONS) {
    log.warn({ currentConnections, maxConnections: MAX_CONNECTIONS }, 'WHIP connection limit reached');
    return res.status(503)
      .set('Retry-After', '10')
      .type('application/json')
      .send(JSON.stringify({ error: 'connection limit reached', retryAfter: 10 }));
  }
  try {
    const arn = decodeURIComponent(req.params.arn);

    const sdp = req.body;
    if (typeof sdp !== 'string' || !sdp.includes('v=0')) {
      return res.status(415).type('text/plain').send('expected application/sdp body');
    }

    // Phase 2: If distributed-core is active, check room ownership and redirect if needed
    if (deps.clusterAdapter) {
      const existingEntity = deps.clusterAdapter.roomScope.getEntity(arn);
      if (existingEntity && !deps.clusterAdapter.roomScope.isLocal(arn)) {
        // Channel exists on another node - redirect there
        log.info({ arn, ownerNodeId: existingEntity.ownerNodeId }, 'WHIP redirecting to owner');
        return res.status(307).json({
          redirect: true,
          nodeId: existingEntity.ownerNodeId,
          channelArn: arn
        });
      }
    }

    const { parsed, dtlsParameters, mediaPlans } = parseOffer(sdp);

    const participantId = req.query.participantId || `whip-${Date.now()}`;
    const sourceHint = req.query.source; // 'camera', 'screen', or undefined
    let room = deps.roomManager.getRoom(arn);
    const isNewRoom = !room;
    if (!room) {
      room = await deps.roomManager.createRoom({ roomId: arn });
      // Claim ownership in distributed-core if available
      if (deps.clusterAdapter) {
        try {
          await deps.clusterAdapter.roomScope.claim(arn, {
            metadata: { createdAt: Date.now(), source: 'whip' }
          });
          log.info({ arn }, 'claimed channel ownership');
        } catch (claimError) {
          log.warn({ err: claimError.message }, 'could not claim channel in cluster');
        }
      }
    }
    if (!room.participants.has(participantId)) {
      room.participants.set(participantId, {
        id: participantId,
        transports: new Map(),
        producers: new Map(),
        consumers: new Map(),
        metadata: { isPiped: false }
      });
    }

    // Round-robin across workers for load distribution
    const { transportManager: tm } = deps.getNextTransportManager
      ? deps.getNextTransportManager()
      : { transportManager: deps.transportManager };

    const tInfo = await tm.createProducerTransport({
      roomId: arn, participantId
    });
    await tm.connectTransport(tInfo.id, dtlsParameters);

    const producers = [];
    let videoIndex = 0;
    for (const plan of mediaPlans) {
      // Determine source: query param override, SDP content attribute, or positional
      let source = plan.source || 'camera';
      if (plan.kind === 'video') {
        if (sourceHint) {
          source = videoIndex === 0 ? sourceHint : (sourceHint === 'screen' ? 'camera' : 'screen');
        }
        videoIndex++;
      } else {
        source = 'microphone';
      }

      const p = await tm.createProducer(tInfo.id, {
        kind: plan.kind, rtpParameters: plan.rtpParameters, appData: { source }
      });
      const live = tm.getProducer(p.id);
      producers.push(live);
      await deps.roomManager.addProducerToParticipant(arn, participantId, p.id, { kind: plan.kind, source });
      if (deps.meshPipeManager) {
        deps.meshPipeManager.fanOutProducer({ producer: live, roomId: arn, participantId })
          .catch(err => log.error({ err: err.message }, 'WHIP fan-out failed'));
      }
      // Register source producer in distributed-core for cross-pod pipe-pull discovery
      if (deps.clusterAdapter && deps.clusterAdapter.sourceProducerScope) {
        const srcEntityId = `${arn}:${plan.kind}:${source}:${p.id}`;
        deps.clusterAdapter.sourceProducerScope.claim(srcEntityId, {
          metadata: {
            producerId: p.id,
            channelArn: arn,
            kind: plan.kind,
            source,
            participantId,
            ownerNodeId: deps.nodeId,
            createdAt: Date.now(),
          }
        }).catch(err => log.warn({ err: err.message }, 'source producer claim failed'));
        // Release entity when producer closes
        if (live && live.observer) {
          live.observer.once('close', () => {
            deps.clusterAdapter.sourceProducerScope.release(srcEntityId)
              .catch(() => {});
          });
        }
      }
      if (deps.streamEventsHub) {
        deps.streamEventsHub.emit(arn, 'producer.added', {
          producerId: p.id, kind: plan.kind, participantId, isPiped: false
        });
        if (live && live.observer) {
          live.observer.once('close', () => {
            deps.streamEventsHub.emit(arn, 'producer.removed', {
              producerId: p.id, kind: plan.kind, participantId
            });
          });
        }
      }
      if (deps.recordingManager) {
        deps.recordingManager.startRecording(arn)
          .catch(err => { if (err && err.code !== 'NO_PRODUCERS') log.error({ err: err.message }, 'WHIP recording start failed'); });
      }
      if (deps.thumbnailManager && plan.kind === 'video') {
        deps.thumbnailManager.ensureChannel(arn)
          .catch(err => { if (err && err.code !== 'NO_PRODUCERS') log.error({ err: err.message }, 'WHIP thumbnail start failed'); });
      }
      if (deps.webhookDispatcher) {
        deps.webhookDispatcher.emit(arn, 'stream.started', {
          participantId, kind: plan.kind, producerId: p.id
        }).catch(() => {});
        if (live && live.observer) {
          live.observer.once('close', () => {
            deps.webhookDispatcher.emit(arn, 'stream.ended', {
              participantId, kind: plan.kind, producerId: p.id
            }).catch(() => {});
          });
        }
      }
    }

    const answerSdp = buildAnswer({ transport: tInfo, producers, parsedOffer: parsed });

    res.status(201)
      .set('Content-Type', 'application/sdp')
      .set('Location', `/api/channels/${encodeURIComponent(arn)}/whip/${tInfo.id}`)
      .send(answerSdp);
  } catch (err) {
    // SDP validation errors → 400
    if (err.code && err.code.startsWith('SDP_')) {
      return res.status(400).type('text/plain').send(err.message);
    }
    log.error({ err: err.message }, 'WHIP failed');
    res.status(500).type('text/plain').send(err.message);
  }
  }];
};
