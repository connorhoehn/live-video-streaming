// WebRTC-related WebSocket events
const log = require('../../log').child({ subsystem: 'websocket-webrtc' });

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
        log.error({ err: error.message }, 'error getting router capabilities');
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
          dtlsParameters: transport.dtlsParameters
        });
      } catch (error) {
        log.error({ type, err: error.message }, 'error creating transport');
        callback({ error: error.message });
      }
    },

    'connect-transport': async (socket, { transportId, dtlsParameters }, callback) => {
      try {
        log.info({ transportId, dtlsParameters }, 'connecting transport');
        await transportManager.connectTransport(transportId, dtlsParameters);
        callback({ success: true });
      } catch (error) {
        log.error({ err: error.message }, 'error connecting transport');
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
          
          if (dependencies && dependencies.meshPipeManager) {
            const live = transportManager.getProducer(producer.id);
            dependencies.meshPipeManager.fanOutProducer({
              producer: live,
              roomId,
              participantId
            }).catch(err => log.error({ producerId: producer.id, err: err.message }, 'mesh fan-out failed'));
          }
        }
        
        callback({ id: producer.id });
      } catch (error) {
        log.error({ err: error.message }, 'error producing');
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
        log.error({ err: error.message }, 'error consuming');
        callback({ error: error.message });
      }
    },

    'get-producers': async (socket, data) => {
      try {
        // Handle case where data might be undefined
        if (!data) {
          log.warn('get-producers called without data');
          socket.emit('producers', { roomId: null, producers: [] });
          return;
        }
        
        const { roomId, participantId } = data;
        
        if (!roomId) {
          log.warn('get-producers called without roomId');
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
        log.error({ err: error.message }, 'error getting producers');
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
        log.error({ err: error.message }, 'error getting producer stats');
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
        log.error({ err: error.message }, 'error getting consumer stats');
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
        log.error({ err: error.message }, 'error pausing producer');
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
        log.error({ err: error.message }, 'error resuming producer');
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
        log.error({ err: error.message }, 'error pausing consumer');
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
        log.error({ err: error.message }, 'error resuming consumer');
        callback({ error: error.message });
      }
    }
  };
};
