// WebRTC-related WebSocket events
const { makeHttpRequest } = require('../../utils/http'); // Use existing HTTP utility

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
          
          // **NEW: Trigger mesh/fan-out**
          console.log(`🌐 [MESH] Triggering fan-out for producer ${producer.id} via WebSocket`);
          performMeshFanOut(producer.id, roomId, participantId, kind, dependencies, transportManager, routerManager).catch(error => {
            console.error(`❌ [MESH] Fan-out failed for producer ${producer.id}:`, error);
          });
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

/**
 * Perform mesh/fan-out when a producer is created.
 *
 * MediaSoup v3 cross-process pipe pattern:
 *   SOURCE node: pipeTransport.consume({ producerId }) -> sends RTP out
 *   TARGET node: pipeTransport.produce({ kind, rtpParameters }) -> receives RTP, creates local Producer
 *
 * Pipe transports are created on-demand if they don't already exist.
 */
async function performMeshFanOut(producerId, roomId, participantId, kind, dependencies, transportManager, routerManager) {
  try {
    const { meshCoordinator, clusterAdapter, nodeId, redisMesh } = dependencies;

    // Need either mesh coordinator (legacy) or cluster adapter (distributed-core)
    if (!meshCoordinator && !clusterAdapter) {
      console.log(`[MESH] No mesh coordinator or cluster adapter available for fan-out`);
      return;
    }

    if (!redisMesh || !redisMesh.connected) {
      console.log(`[MESH] No mesh state available for fan-out`);
      return;
    }

    console.log(`[MESH] Starting fan-out for producer ${producerId} (${kind}) in room ${roomId}`);

    // 1. Get active nodes
    const allNodes = await redisMesh.getActiveNodes();
    const targetNodes = allNodes.filter(node => node.id !== nodeId);

    if (targetNodes.length === 0) {
      console.log(`[MESH] No other active nodes found for fan-out`);
      return;
    }

    console.log(`[MESH] Found ${targetNodes.length} target nodes for fan-out:`, targetNodes.map(n => n.id));

    // 2. For each target node, ensure pipe transports exist and pipe the producer
    for (const targetNode of targetNodes) {
      try {
        console.log(`[MESH] Piping to node ${targetNode.id} for producer ${producerId}`);

        // --- Ensure bidirectional pipe transports exist (create on-demand) ---
        let sourcePipeInfo = await redisMesh.getPipeTransport(nodeId, targetNode.id);
        let targetPipeInfo = await redisMesh.getPipeTransport(targetNode.id, nodeId);

        if (!sourcePipeInfo || !targetPipeInfo ||
            !transportManager.getPipeTransport(sourcePipeInfo?.id)) {
          console.log(`[MESH] Creating on-demand pipe transports: ${nodeId} <-> ${targetNode.id}`);

          // Create pipe transport on source (this node)
          const defaultRouter = routerManager.getDefaultRouter();
          const sourceTransport = await transportManager.createPipeTransport({
            router: defaultRouter
          });

          // Create pipe transport on target (via HTTP)
          const targetCreateResp = await makeHttpRequest({
            hostname: targetNode.host,
            port: targetNode.port,
            path: '/api/pipe-transports/create',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
          }, { targetNodeId: nodeId });

          const targetTransport = JSON.parse(targetCreateResp);
          if (targetTransport.error) {
            throw new Error(`Target create failed: ${targetTransport.error}`);
          }

          // Cross-connect: source -> target
          await transportManager.connectPipeTransport(sourceTransport.id, {
            ip: targetTransport.ip,
            port: targetTransport.port,
            srtpParameters: targetTransport.srtpParameters
          });

          // Cross-connect: target -> source (via HTTP)
          await makeHttpRequest({
            hostname: targetNode.host,
            port: targetNode.port,
            path: `/api/pipe-transports/${targetTransport.id}/connect`,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
          }, {
            ip: sourceTransport.ip,
            port: sourceTransport.port,
            srtpParameters: sourceTransport.srtpParameters
          });

          // Cache pipe transport state for reuse
          await redisMesh.storePipeTransport(nodeId, targetNode.id, sourceTransport);
          await redisMesh.storePipeTransport(targetNode.id, nodeId, targetTransport);

          sourcePipeInfo = { id: sourceTransport.id };
          targetPipeInfo = { id: targetTransport.id };

          console.log(`[MESH] On-demand pipe transports created: ${sourceTransport.id} <-> ${targetTransport.id}`);
        }

        // --- Source side: CONSUME the local producer onto the pipe ---
        const localPipeTransport = transportManager.getPipeTransport(sourcePipeInfo.id);
        if (!localPipeTransport) {
          console.error(`[MESH] Local pipe transport ${sourcePipeInfo.id} not found in TransportManager`);
          continue;
        }

        console.log(`[MESH] Source consuming producer ${producerId} onto pipe transport ${sourcePipeInfo.id}`);
        const pipeConsumer = await localPipeTransport.transport.consume({ producerId });

        console.log(`[MESH] PipeConsumer created: ${pipeConsumer.id} (${pipeConsumer.kind}), sending RTP to ${targetNode.id}`);

        // Store pipe producer state
        await redisMesh.storePipeProducer({
          pipeProducerId: pipeConsumer.id,
          originalProducerId: producerId,
          sourceNode: nodeId,
          targetNode: targetNode.id,
          transportId: sourcePipeInfo.id,
          kind: kind,
          roomId: roomId,
          participantId: participantId
        });

        // --- Target side: PRODUCE a local Producer from the incoming RTP ---
        console.log(`[MESH] Sending pipe-produce request to ${targetNode.id}`);
        const pipeProduceResponse = await makeHttpRequest({
          hostname: targetNode.host,
          port: targetNode.port,
          path: `/api/pipe-transports/${targetPipeInfo.id}/pipe-produce`,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' }
        }, {
          kind: pipeConsumer.kind,
          rtpParameters: pipeConsumer.rtpParameters,
          originalProducerId: producerId,
          roomId: roomId,
          participantId: participantId,
          sourceNode: nodeId
        });

        let pipeProduceData;
        try {
          pipeProduceData = JSON.parse(pipeProduceResponse);
        } catch (parseError) {
          console.error(`[MESH] Failed to parse pipe-produce response from ${targetNode.id}:`, pipeProduceResponse);
          throw new Error(`Failed to parse pipe-produce response: ${parseError.message}`);
        }

        if (pipeProduceData.error) {
          throw new Error(`Pipe-produce failed on ${targetNode.id}: ${pipeProduceData.error}`);
        }

        console.log(`[MESH] Target producer created: ${pipeProduceData.id} on ${targetNode.id}`);

        // Report pipe connection
        if (clusterAdapter) {
          // distributed-core path: publish via PubSub
          clusterAdapter.pubsub.publish('sfu:pipe:connected', {
            sourceNodeId: nodeId,
            targetNodeId: targetNode.id,
            producerId,
            pipeConsumerId: pipeConsumer.id,
            targetProducerId: pipeProduceData.id,
            roomId,
            participantId,
            kind,
          });
        } else if (meshCoordinator) {
          // Legacy path: report to coordinator
          await meshCoordinator.reportPipeConnection({
            sourceNodeId: nodeId,
            targetNodeId: targetNode.id,
            producerId: producerId,
            pipeConsumerId: pipeConsumer.id,
            targetProducerId: pipeProduceData.id,
            roomId: roomId,
            participantId: participantId,
            kind: kind
          });
        }

        console.log(`[MESH] Successfully piped producer ${producerId} to node ${targetNode.id}`);

      } catch (error) {
        console.error(`[MESH] Failed to pipe producer ${producerId} to node ${targetNode.id}:`, error.message);
      }
    }

    console.log(`[MESH] Fan-out completed for producer ${producerId}`);

  } catch (error) {
    console.error(`[MESH] Fan-out failed for producer ${producerId}:`, error.message);
  }
}
