// WebRTC-related WebSocket events
//
// Legacy mesh fan-out path (HTTP-driven `performMeshFanOut`) was removed
// alongside hub#1007 — cross-pod fan-out now rides MeshPipeManager +
// dcore PeerMessaging exclusively, driven by the WHIP path
// (`src/api/channels/*`). The `produce` socket event below stays for any
// legacy client still on the pre-WHIP signalling, but it no longer
// initiates cross-pod fan-out.

const { incDtlsFingerprintEcho } = require('../../observability/metrics');

// Guard: reject connect-transport calls where the caller echoes back the SFU's
// own DTLS fingerprint. See callEvents.js for the rationale (audit F10).
function assertNotEchoedFingerprint(inboundDtls, sfuTransport, source) {
  if (!inboundDtls || !sfuTransport) return;
  const inboundFp = inboundDtls.fingerprints && inboundDtls.fingerprints[0] && inboundDtls.fingerprints[0].value;
  const sfuFp = sfuTransport.dtlsParameters && sfuTransport.dtlsParameters.fingerprints &&
    sfuTransport.dtlsParameters.fingerprints[0] && sfuTransport.dtlsParameters.fingerprints[0].value;
  if (inboundFp && sfuFp && inboundFp === sfuFp) {
    incDtlsFingerprintEcho(source);
    throw new Error(
      'DTLS fingerprint matches SFU\'s own — caller echoed sfuDtlsParameters back. Send YOUR fingerprint.'
    );
  }
}

module.exports = (transportManager, roomManager, routerManager, router, peerManager, dependencies) => {
  return {
    'get-router-capabilities': (socket, { roomId }, callback) => {
      try {
        // Get router capabilities for specific room or default router
        let rtpCapabilities;
        
        if (roomId) {
          const routerId = roomManager.getRoomRouterId(roomId);
          if (routerId) {
            const roomRouter = routerManager.getRouter(routerId);
            rtpCapabilities = roomRouter ? roomRouter.rtpCapabilities : router.rtpCapabilities;
          } else {
            rtpCapabilities = router.rtpCapabilities;
          }
        } else {
          rtpCapabilities = router.rtpCapabilities;
        }
        
        callback({ rtpCapabilities });
      } catch (error) {
        console.error(`❌ Error getting router capabilities:`, error);
        callback({ error: error.message });
      }
    },

    'create-transport': async (socket, { type, roomId, participantId }, callback) => {
      try {
        const transport = type === 'producer' ?
          await transportManager.createProducerTransport() :
          await transportManager.createConsumerTransport();
        
        // Associate with peer
        peerManager.addTransportToPeer(socket.id, transport.id);
        
        // Associate with room participant if specified
        if (roomId && participantId) {
          const transportType = type === 'producer' ? 'producer' : 'consumer';
          await roomManager.addTransportToParticipant(roomId, participantId, transport.id, transportType);
        }
        
        callback({
          id: transport.id,
          iceParameters: transport.iceParameters,
          iceCandidates: transport.iceCandidates,
          // sfuDtlsParameters is the authoritative field (audit F10 fix).
          // dtlsParameters is kept for one release cycle so existing browser
          // SDKs that haven't adopted the new name still work.
          sfuDtlsParameters: transport.dtlsParameters,
          dtlsParameters: transport.dtlsParameters
        });
      } catch (error) {
        console.error(`❌ Error creating ${type} transport:`, error);
        callback({ error: error.message });
      }
    },

    'connect-transport': async (socket, { transportId, dtlsParameters }, callback) => {
      try {
        console.log('🔗 [TRANSPORT] Connecting transport:', transportId);
        console.log('🔗 [TRANSPORT] DTLS parameters:', dtlsParameters);
        const sfuTransportInfo = transportManager.getTransport && transportManager.getTransport(transportId);
        assertNotEchoedFingerprint(dtlsParameters, sfuTransportInfo, 'webrtcEvents');
        await transportManager.connectTransport(transportId, dtlsParameters);
        callback({ success: true });
      } catch (error) {
        console.error(`❌ Error connecting transport:`, error);
        callback({ error: error.message });
      }
    },

    'produce': async (socket, { transportId, kind, rtpParameters, roomId, participantId }, callback) => {
      try {
        const producer = await transportManager.createProducer(transportId, { kind, rtpParameters });
        
        // Associate with peer
        peerManager.addProducerToPeer(socket.id, producer.id);
        
        // Add producer to room if specified
        if (roomId && participantId) {
          await roomManager.addProducerToParticipant(roomId, participantId, producer.id, { kind });

          // Notify other room participants
          socket.to(`room:${roomId}`).emit('new-producer', {
            producerId: producer.id,
            participantId,
            kind
          });

          // Cross-pod fan-out is handled by MeshPipeManager.fanOutProducer
          // on the WHIP path; the legacy HTTP fan-out invocation that used
          // to live here was removed (hub#1007).
        }
        
        callback({ id: producer.id });
      } catch (error) {
        console.error(`❌ Error producing:`, error);
        callback({ error: error.message });
      }
    },

    'consume': async (socket, { transportId, producerId, rtpCapabilities, roomId, participantId }, callback) => {
      try {
        if (!transportManager.canConsume(transportId, { producerId, rtpCapabilities })) {
          throw new Error('Cannot consume with given rtpCapabilities');
        }
        
        const consumer = await transportManager.createConsumer(transportId, { 
          producerId,
          rtpCapabilities,
          paused: true // Start paused
        });
        
        // Associate with peer
        peerManager.addConsumerToPeer(socket.id, consumer.id);
        
        // Add consumer to room if specified
        if (roomId && participantId) {
          await roomManager.addConsumerToParticipant(roomId, participantId, consumer.id, {
            producerId,
            kind: consumer.kind
          });
        }
        
        callback({
          id: consumer.id,
          producerId,
          kind: consumer.kind,
          rtpParameters: consumer.rtpParameters,
          type: consumer.type,
          producerPaused: consumer.producerPaused
        });
      } catch (error) {
        console.error(`❌ Error consuming:`, error);
        callback({ error: error.message });
      }
    },

    'get-producers': async (socket, data) => {
      try {
        // Handle case where data might be undefined
        if (!data) {
          console.warn('⚠️ get-producers called without data');
          socket.emit('producers', { roomId: null, producers: [] });
          return;
        }
        
        const { roomId, participantId } = data;
        
        if (!roomId) {
          console.warn('⚠️ get-producers called without roomId');
          socket.emit('producers', { roomId: null, producers: [] });
          return;
        }
        
        const producers = await roomManager.getRoomProducers(roomId);
        const filteredProducers = producers.filter(p => p.participantId !== participantId);
        
        socket.emit('producers', {
          roomId,
          producers: filteredProducers.map(p => ({
            id: p.id,
            participantId: p.participantId,
            kind: p.kind,
            rtpParameters: p.rtpParameters
          }))
        });
      } catch (error) {
        console.error(`❌ Error getting producers:`, error);
        socket.emit('error', { message: error.message });
      }
    },

    'producer-stats': async (socket, { producerId }, callback) => {
      try {
        const producer = transportManager.getProducer(producerId);
        if (producer) {
          const stats = await producer.getStats();
          callback({ stats });
        } else {
          callback({ error: 'Producer not found' });
        }
      } catch (error) {
        console.error(`❌ Error getting producer stats:`, error);
        callback({ error: error.message });
      }
    },

    'consumer-stats': async (socket, { consumerId }, callback) => {
      try {
        const consumer = transportManager.getConsumer(consumerId);
        if (consumer) {
          const stats = await consumer.getStats();
          callback({ stats });
        } else {
          callback({ error: 'Consumer not found' });
        }
      } catch (error) {
        console.error(`❌ Error getting consumer stats:`, error);
        callback({ error: error.message });
      }
    },

    'pause-producer': async (socket, { producerId }, callback) => {
      try {
        const producer = transportManager.getProducer(producerId);
        if (producer) {
          await producer.pause();
          callback({ success: true });
        } else {
          callback({ error: 'Producer not found' });
        }
      } catch (error) {
        console.error(`❌ Error pausing producer:`, error);
        callback({ error: error.message });
      }
    },

    'resume-producer': async (socket, { producerId }, callback) => {
      try {
        const producer = transportManager.getProducer(producerId);
        if (producer) {
          await producer.resume();
          callback({ success: true });
        } else {
          callback({ error: 'Producer not found' });
        }
      } catch (error) {
        console.error(`❌ Error resuming producer:`, error);
        callback({ error: error.message });
      }
    },

    'pause-consumer': async (socket, { consumerId }, callback) => {
      try {
        const consumer = transportManager.getConsumer(consumerId);
        if (consumer) {
          await consumer.pause();
          callback({ success: true });
        } else {
          callback({ error: 'Consumer not found' });
        }
      } catch (error) {
        console.error(`❌ Error pausing consumer:`, error);
        callback({ error: error.message });
      }
    },

    'resume-consumer': async (socket, { consumerId }, callback) => {
      try {
        const consumer = transportManager.getConsumer(consumerId);
        if (consumer) {
          await consumer.resume();
          callback({ success: true });
        } else {
          callback({ error: 'Consumer not found' });
        }
      } catch (error) {
        console.error(`❌ Error resuming consumer:`, error);
        callback({ error: error.message });
      }
    }
  };
};
