/**
 * GET /api/debug/state — full media pipeline state snapshot.
 * "One curl to see everything." Read-only, no auth required.
 */

module.exports = (deps) => async (req, res) => {
  try {
    const {
      transportManager,
      roomManager,
      meshPipeManager,
      hlsMuxer,
      nodeId: depNodeId,
    } = deps;

    const nodeId = depNodeId || process.env.NODE_ID || 'unknown';

    // --- Rooms ---
    const rooms = {};
    if (roomManager && roomManager.rooms) {
      for (const [roomId, room] of roomManager.rooms) {
        const participants = [];
        for (const [participantId, participant] of room.participants) {
          const producers = [];
          if (participant.producers && participant.producers.size > 0) {
            for (const [producerId, meta] of participant.producers) {
              // Try to resolve the live mediasoup producer for closed state
              const live = transportManager && transportManager.getProducer(producerId);
              // Inbound (publisher→SFU) RTP stats — the missing half of the
              // join-stutter leg attribution. Consumers already expose their
              // outbound stats below; without this, subscriber-observed loss
              // can't be attributed to the uplink vs the fanout leg.
              let stats = null;
              if (live && !live.closed) {
                try {
                  const raw = await live.getStats();
                  const inb = (raw || []).find((x) => x.type === 'inbound-rtp');
                  if (inb) stats = {
                    packetCount: inb.packetCount,
                    byteCount: inb.byteCount,
                    packetsLost: inb.packetsLost,
                    packetsRetransmitted: inb.packetsRetransmitted,
                    nackCount: inb.nackCount,
                    pliCount: inb.pliCount,
                    score: inb.score,
                    jitter: inb.jitter,
                  };
                } catch (_) { /* worker gone */ }
              }
              producers.push({
                id: producerId,
                kind: meta.kind || (live && live.kind) || 'unknown',
                closed: live ? live.closed : true,
                score: live && !live.closed ? live.score : undefined,
                stats,
              });
            }
          }
          participants.push({ id: participantId, producers });
        }
        rooms[roomId] = { participants };
      }
    }

    // --- Transports ---
    const webrtcList = [];
    const pipeList = [];
    const byState = {};
    let totalTransports = 0;

    if (transportManager) {
      // WebRTC transports
      for (const [id, info] of transportManager.transports) {
        totalTransports++;
        const t = info.transport;
        const dtlsState = t.dtlsState || 'unknown';
        const iceState = t.iceState || undefined;
        const state = dtlsState;
        byState[state] = (byState[state] || 0) + 1;
        // Per-consumer media state (2026-08-21 frozen-tile debugging):
        // ICE/DTLS 'connected' says nothing about whether RTP is flowing —
        // paused flags, simulcast layer selection, and score are where a
        // keyframe-then-freeze actually shows up.
        let transportStats = null;
        try {
          const raw = await t.getStats();
          const st = (raw || []).find((x) => x.type === 'webrtc-transport' || x.transportId);
          if (st) transportStats = { bytesSent: st.bytesSent, bytesReceived: st.bytesReceived, rtpBytesSent: st.rtpBytesSent, probationBytesSent: st.probationBytesSent, availableOutgoingBitrate: st.availableOutgoingBitrate };
        } catch (_) {}
        const consumers = [];
        const consMap = t.appData && t.appData.consumers;
        if (consMap && consMap.size) {
          for (const [cid, c] of consMap) {
            let stats = null;
            try {
              const raw = await c.getStats();
              const out = (raw || []).find((x) => x.type === 'outbound-rtp');
              if (out) stats = { packetCount: out.packetCount, byteCount: out.byteCount, score: out.score };
            } catch (_) { /* worker gone — leave stats null */ }
            consumers.push({
              id: cid,
              // Which producer this consumer forwards — lets an audit count
              // one consumer per (subscriber, remote track) and spot a
              // duplicate subscription without a heap dump.
              producerId: c.producerId,
              kind: c.kind,
              mid: c.rtpParameters && c.rtpParameters.mid,
              rtpParameters: c.rtpParameters,
              ssrc: c.rtpParameters && c.rtpParameters.encodings && c.rtpParameters.encodings[0] && c.rtpParameters.encodings[0].ssrc,
              paused: c.paused,
              producerPaused: c.producerPaused,
              score: c.score,
              currentLayers: c.currentLayers || null,
              preferredLayers: c.preferredLayers || null,
              stats,
            });
          }
        }
        webrtcList.push({
          id,
          type: 'webrtc',
          direction: info.type, // 'producer' or 'consumer' or 'plain-hls'
          dtlsState,
          iceState,
          // Join-stutter leg attribution: which remote tuple is this
          // transport actually sending to right now. If this flaps in
          // sync with the loss windows, packets are dying on a
          // non-selected-but-open Chrome candidate port.
          iceSelectedTuple: (t.iceSelectedTuple
            ? { lp: t.iceSelectedTuple.localPort, rp: t.iceSelectedTuple.remotePort, proto: t.iceSelectedTuple.protocol }
            : null),
          roomId: info.roomId || null,
          participantId: info.participantId || null,
          ...(transportStats ? { transportStats } : {}),
          ...(consumers.length ? { consumers } : {}),
        });
      }

      // Pipe transports
      for (const [id, info] of transportManager.pipeTransports) {
        totalTransports++;
        const t = info.transport;
        const tuple = t.tuple;
        pipeList.push({
          id,
          type: 'pipe',
          direction: null,
          localIp: tuple ? tuple.localIp : null,
          localPort: tuple ? tuple.localPort : null,
          sourceNode: info.sourceNode || null,
          destinationNode: info.destinationNode || null,
        });
      }
    }

    // --- Producers ---
    const producerList = [];
    let producersAlive = 0;
    let producersClosed = 0;

    if (transportManager) {
      for (const [transportId, info] of transportManager.transports) {
        const t = info.transport;
        if (t.appData && t.appData.producers) {
          for (const [producerId, producer] of t.appData.producers) {
            const closed = producer.closed;
            if (closed) producersClosed++;
            else producersAlive++;
            producerList.push({
              id: producerId,
              kind: producer.kind,
              closed,
              paused: producer.paused,
              roomId: info.roomId || null,
              transportId,
            });
          }
        }
      }
    }

    // --- Consumers ---
    let consumersTotal = 0;
    let consumersAlive = 0;
    let consumersPaused = 0;
    let consumersClosed = 0;

    if (transportManager) {
      for (const [transportId, info] of transportManager.transports) {
        const t = info.transport;
        if (t.appData && t.appData.consumers) {
          for (const [consumerId, consumer] of t.appData.consumers) {
            consumersTotal++;
            if (consumer.closed) consumersClosed++;
            else if (consumer.paused || consumer.producerPaused) consumersPaused++;
            else consumersAlive++;
          }
        }
      }
    }

    // --- Mesh ---
    const mesh = { pipes: {}, pipedProducers: [] };
    if (meshPipeManager) {
      for (const [remoteId, pipe] of meshPipeManager.pipes) {
        mesh.pipes[remoteId] = {
          transportId: pipe.localTransportId,
          failures: pipe.failures || 0,
        };
      }
      for (const [id, info] of meshPipeManager.pipedProducers) {
        mesh.pipedProducers.push({
          id,
          kind: info.kind,
          roomId: info.roomId,
          sourceNode: info.sourceNodeId,
          originalProducerId: info.originalProducerId,
        });
      }
    }

    // --- HLS ---
    const hls = { activeSessions: [] };
    if (hlsMuxer && hlsMuxer.sessions) {
      for (const arn of hlsMuxer.sessions.keys()) {
        hls.activeSessions.push(arn);
      }
    }

    res.json({
      nodeId,
      uptime: Math.round(process.uptime()),
      rooms,
      transports: {
        total: totalTransports,
        byState,
        webrtc: webrtcList,
        pipe: pipeList,
      },
      producers: {
        total: producerList.length,
        alive: producersAlive,
        closed: producersClosed,
        list: producerList,
      },
      consumers: {
        total: consumersTotal,
        alive: consumersAlive,
        paused: consumersPaused,
        closed: consumersClosed,
      },
      mesh,
      hls,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
