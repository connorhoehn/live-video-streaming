const log = require('../../log').child({ subsystem: 'api-channels' });
// POST /api/channels/:arn/whip   Content-Type: application/sdp   Authorization: Bearer <streamKey>
// Body = SDP offer. Returns 201 with SDP answer body and Location header.
// Implements minimum-viable WHIP (RFC 9725 / draft-ietf-wish-whip).

const { parseOffer, buildAnswer } = require('../../whip/sdpUtils');
const bearerAuthFactory = require('../../auth/bearerAuth');
const lifecycle = require('../../cluster/lifecycle');
const { proxySignalingRequest } = require('../../services/signaling-proxy');

const channelLocks = new Map();
async function withChannelLock(arn, fn) {
  while (channelLocks.has(arn)) {
    await channelLocks.get(arn);
  }
  const p = fn().finally(() => channelLocks.delete(arn));
  channelLocks.set(arn, p);
  return p;
}

module.exports = (deps) => {
  const auth = bearerAuthFactory(deps.channelStore)({ allowStreamKey: true, allowJwt: true, requireRole: 'publisher' });
  return [auth, async (req, res) => {
  // Drain guard: once SIGTERM has fired we stop accepting new publishes so
  // existing recordings can flush. Client should retry against another pod.
  if (lifecycle.isDraining()) {
    log.warn('WHIP request rejected — pod draining');
    return res.status(503)
      .set('Retry-After', '5')
      .type('application/json')
      .send(JSON.stringify({ error: 'pod draining', retryAfter: 5 }));
  }
  try {
    const arn = decodeURIComponent(req.params.arn);
    const clientIp = req.headers['x-forwarded-for'] || req.socket?.remoteAddress;
    log.info({ arn, clientIp }, 'WHIP request received');

    const sdp = req.body;
    if (typeof sdp !== 'string' || !sdp.includes('v=0')) {
      log.warn({ arn }, 'WHIP invalid SDP body');
      return res.status(415).type('text/plain').send('expected application/sdp body');
    }

    // Phase 2: If distributed-core is active, proxy to owner if channel is on another node
    if (deps.clusterAdapter && !req.headers['x-sfu-proxied']) {
      const existingEntity = deps.clusterAdapter.roomScope.getEntity(arn);
      if (existingEntity && !deps.clusterAdapter.roomScope.isLocal(arn)) {
        log.info({ arn, ownerNodeId: existingEntity.ownerNodeId }, 'WHIP proxying to owner');
        return proxySignalingRequest(req, res, {
          coordination: deps.coordination,
          targetNodeId: existingEntity.ownerNodeId,
          path: `/api/channels/${encodeURIComponent(arn)}/whip`,
        });
      }
    }

    const { parsed, dtlsParameters, mediaPlans } = parseOffer(sdp);

    await withChannelLock(arn, async () => {
    const participantId = req.query.participantId || `whip-${Date.now()}`;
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

    const tInfo = await deps.transportManager.createProducerTransport({
      roomId: arn, participantId
    });
    log.info({ arn, transportId: tInfo.id, participantId }, 'WHIP transport created');
    await deps.transportManager.connectTransport(tInfo.id, dtlsParameters);
    log.info({ arn, transportId: tInfo.id }, 'WHIP DTLS connect success');

    const producers = [];
    for (const plan of mediaPlans) {
      const p = await deps.transportManager.createProducer(tInfo.id, {
        kind: plan.kind, rtpParameters: plan.rtpParameters
      });
      const codecInfo = plan.rtpParameters && plan.rtpParameters.codecs && plan.rtpParameters.codecs[0]
        ? plan.rtpParameters.codecs[0].mimeType
        : undefined;
      log.info({ arn, transportId: tInfo.id, producerId: p.id, kind: plan.kind, codec: codecInfo }, 'WHIP producer created');
      const live = deps.transportManager.getProducer(p.id);
      producers.push(live);
      await deps.roomManager.addProducerToParticipant(arn, participantId, p.id, { kind: plan.kind });
      if (deps.meshPipeManager) {
        const remoteNodeCount = deps.meshPipeManager.remoteNodes ? deps.meshPipeManager.remoteNodes.size : 0;
        log.info({ arn, transportId: tInfo.id, producerId: p.id, remoteNodeCount }, 'WHIP fan-out triggered');
        deps.meshPipeManager.fanOutProducer({ producer: live, roomId: arn, participantId })
          .catch(err => log.error({ err: err.message, arn, transportId: tInfo.id, producerId: p.id }, 'WHIP fan-out failed'));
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
          .catch(err => {
            if (!err) return;
            // NO_PRODUCERS is normal at WHIP boundary (race with producer setup);
            // swallow silently so we don't spam logs every reconnect.
            if (err.code === 'NO_PRODUCERS') return;
            // INSUFFICIENT_DISK is non-fatal for WHIP (publish still succeeds)
            // but operators must see it — RecordingManager already log.errors
            // the detail; we log here too so the WHIP-correlated breadcrumb
            // is present in the request trace.
            if (err.code === 'INSUFFICIENT_DISK') {
              log.error({ arn, err: err.message }, 'WHIP recording start refused — INSUFFICIENT_DISK');
              return;
            }
            log.error({ arn, err: err.message }, 'WHIP recording start failed');
          });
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

    // Session cleanup on transport close (tab close, ICE failure, network loss)
    const cleanupWhipSession = () => {
      log.info({ arn, transportId: tInfo.id, participantId }, 'WHIP session cleanup triggered');
      for (const p of producers) {
        try { if (!p.closed) p.close(); } catch (_) {}
      }
      deps.roomManager.leaveRoom(arn, participantId).catch(() => {});
      if (deps.transportManager) {
        deps.transportManager.transports.delete(tInfo.id);
      }
      if (deps.coordination) {
        deps.coordination.releaseChannel(arn).catch(() => {});
      }
    };

    if (tInfo.transport && tInfo.transport.observer) {
      tInfo.transport.observer.on('dtlsstatechange', (state) => {
        if (state === 'closed' || state === 'failed') {
          log.info({ arn, transportId: tInfo.id, dtlsState: state }, 'WHIP transport closed/failed');
          cleanupWhipSession();
        }
      });
    }

    // Watchdog: cleanup if transport stuck in 'connecting' for >60s
    const whipWatchdog = setTimeout(() => {
      if (tInfo.transport && tInfo.transport.dtlsState === 'connecting') {
        log.warn({ arn, transportId: tInfo.id }, 'WHIP transport stuck in connecting, cleaning up');
        try { tInfo.transport.close(); } catch (_) {}
        cleanupWhipSession();
      }
    }, 60000);
    if (tInfo.transport && tInfo.transport.observer) {
      tInfo.transport.observer.once('close', () => clearTimeout(whipWatchdog));
    }

    log.info({ arn, transportId: tInfo.id, producerCount: producers.length }, 'WHIP response sent — 201');
    res.status(201)
      .set('Content-Type', 'application/sdp')
      .set('Location', `/api/channels/${encodeURIComponent(arn)}/whip/${tInfo.id}`)
      .set('X-SFU-Node', process.env.NODE_ID || 'unknown')
      .send(answerSdp);
    }); // end withChannelLock
  } catch (err) {
    // Admission control: pod is at MAX_TRANSPORTS_PER_POD. Bounce the client
    // with 503 + Retry-After so the LB sends them to a less-saturated pod.
    if (err && err.code === 'POD_AT_CAPACITY') {
      log.warn({ err: err.message }, 'WHIP rejected — pod at capacity');
      return res.status(503)
        .set('Retry-After', '5')
        .type('application/json')
        .send(JSON.stringify({ error: 'pod at capacity', retryAfter: 5 }));
    }
    log.error({ err: err.message, stack: err.stack }, 'WHIP failed — 500');
    res.status(500).type('text/plain').send(err.message);
  }
  }];
};
