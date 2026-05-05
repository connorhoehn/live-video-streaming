const log = require('../../log').child({ subsystem: 'api-pipe' });
/**
 * Ensure a producer is piped to the target router using canonical Mediasoup v3 pattern
 * @param {Object} params - Parameters
 * @param {string} params.producerId - Original producer ID to pipe
 * @param {Object} params.routerManager - Router manager instance
 * @param {Object} params.targetRouter - Target router to pipe to
 * @returns {Promise<string>} The piped producer ID on the target router
 * @throws {Error} If producer not found or piping fails
 */
async function ensureProducerPipedToRouter({ producerId, routerManager, targetRouter }) {
  if (!targetRouter) {
    throw new Error('Target router is undefined');
  }

  log.info(`🔍 [PIPE] Ensuring producer ${producerId} is piped to router ${targetRouter.id}`);
  
  // First, check if producer is already piped to the target router
  // In Mediasoup, when a producer is piped, it creates a new producer on the target router
  // We need to check if there's already a piped producer for this original producer
  try {
    const targetProducers = targetRouter.getProducers();
    log.info(`🔍 [PIPE] Target router ${targetRouter.id} has ${targetProducers.length} producers`);
    
    // Check if any producer has the original producer ID in its appData
    for (const producer of targetProducers) {
      if (producer.appData && producer.appData.originalProducerId === producerId) {
        log.info(`✅ [PIPE] Producer ${producerId} already piped to router ${targetRouter.id} as ${producer.id}`);
        return producer.id;
      }
    }
  } catch (error) {
    log.warn(`⚠️ [PIPE] Error checking target router producers: ${error.message}`);
  }

  // Search for the original producer on local routers
  const localRouters = Array.from(routerManager.routers.values()).map(routerInfo => routerInfo.router);
  let sourceRouter = null;
  let originalProducer = null;
  
  log.info(`🔍 [PIPE] Searching ${localRouters.length} local routers for producer ${producerId}`);
  
  for (const router of localRouters) {
    try {
      log.info(`🔍 [PIPE] Checking local router ${router.id}`);
      
      // Check if router has getProducers method
      if (typeof router.getProducers !== 'function') {
        log.warn(`⚠️ [PIPE] Local router ${router.id} does not have getProducers method`);
        continue;
      }
      
      const producers = router.getProducers();
      const found = producers.find(p => p.id === producerId);
      
      if (found) {
        sourceRouter = router;
        originalProducer = found;
        log.info(`✅ [PIPE] Found producer ${producerId} on local router ${router.id}`);
        break;
      }
    } catch (error) {
      log.warn(`⚠️ [PIPE] Error checking router ${router.id}: ${error.message}`);
      continue;
    }
  }

  // If found on local router, pipe using canonical Mediasoup v3 pattern
  if (sourceRouter && originalProducer) {
    log.info(`🔄 [PIPE] Piping producer ${producerId} from router ${sourceRouter.id} to router ${targetRouter.id}`);
    
    try {
      // Use the canonical Mediasoup v3 pattern: router1.pipeToRouter({ producerId, router: router2 })
      const pipeProducerResult = await sourceRouter.pipeToRouter({ 
        producerId, 
        router: targetRouter 
      });
      
      log.info(`✅ [PIPE] Successfully piped producer ${producerId} from ${sourceRouter.id} to ${targetRouter.id}`);
      log.info(`🔗 [PIPE] Piped producer result:`, {
        producerId: pipeProducerResult.pipeProducer?.id,
        consumerId: pipeProducerResult.pipeConsumer?.id
      });
      
      // The pipeToRouter method returns an object with pipeProducer and pipeConsumer
      // The pipeProducer is the new producer on the target router
      if (pipeProducerResult.pipeProducer) {
        // Store the mapping for future reference
        pipeProducerResult.pipeProducer.appData = pipeProducerResult.pipeProducer.appData || {};
        pipeProducerResult.pipeProducer.appData.originalProducerId = producerId;
        
        return pipeProducerResult.pipeProducer.id;
      } else {
        throw new Error('Pipe operation succeeded but no pipeProducer returned');
      }
    } catch (error) {
      log.error(`❌ [PIPE] Failed to pipe producer ${producerId}:`, error);
      throw new Error(`Failed to pipe producer ${producerId}: ${error.message}`);
    }
  }

  // Producer not found on any local router — cross-node piping is handled by /pipe-produce
  throw new Error(`Producer ${producerId} not found on local routers. Use /pipe-produce for cross-node piping.`);
}

// Consume on pipe transport endpoint
module.exports = (dependencies) => async (req, res) => {
  try {
    const { transportId } = req.params;
    const {
      producerId,
      streamId,
      streamName,
      participantId,
      roomId,
      originalProducerId
    } = req.body;

    const {
      transportManager,
      roomManager,
      routerManager,
      nodeId
    } = dependencies;

    if (!producerId) {
      return res.status(400).json({ error: 'Missing producerId' });
    }

    log.info(`🔍 [PIPE] Consume request: transportId=${transportId}, producerId=${producerId}`);

    const pipeTransport = await transportManager.getPipeTransport(transportId);
    let pipeConsumer;

    if (!pipeTransport) {
      return res.status(404).json({ error: 'Pipe transport not found' });
    }

    // Extract the actual transport and router from the stored object
    const actualTransport = pipeTransport.transport;
    const targetRouter = pipeTransport.router;

    if (!targetRouter) {
      log.error(`❌ [PIPE] Transport structure:`, {
        hasTransport: !!actualTransport,
        transportId: actualTransport?.id,
        transportType: typeof actualTransport,
        hasRouter: !!targetRouter,
        routerType: typeof targetRouter
      });
      return res.status(500).json({ error: 'Target router is undefined on pipe transport' });
    }

    log.info(`🎯 [PIPE] Found target router ${targetRouter.id} for transport ${transportId}`);

    // Ensure the producer is piped to the target router (same-node, different-router)
    let pipedProducerId;

    try {
      pipedProducerId = await ensureProducerPipedToRouter({
        producerId,
        routerManager,
        targetRouter
      });
      log.info(`✅ [PIPE] Producer ${producerId} piped to router ${targetRouter.id} as ${pipedProducerId}`);
    } catch (error) {
      log.error(`❌ [PIPE] Failed to ensure producer is piped:`, error);
      return res.status(404).json({ error: `Failed to pipe producer: ${error.message}` });
    }

    // Create the pipe consumer using the piped producer ID
    log.info(`🔄 [PIPE] Creating pipe consumer for piped producer ${pipedProducerId} on transport ${transportId}`);

    try {
      pipeConsumer = await actualTransport.consume({ producerId: pipedProducerId });
      log.info(`🚇 [PIPE] Created pipe consumer ${pipeConsumer.id} for piped producer ${pipedProducerId}`);
    } catch (error) {
      log.error(`❌ [PIPE] Failed to create pipe consumer:`, error);
      return res.status(500).json({ error: `Failed to create pipe consumer: ${error.message}` });
    }

    // Register in room
    if (streamId && participantId && roomId && roomManager) {
      if (!roomManager.getRoom(roomId)) {
        await roomManager.createRoom({ roomId, metadata: { name: roomId } });
        log.info(`🏠 [ROOM] Created room ${roomId}`);
      }

      const existingRoom = roomManager.getRoom(roomId);
      const hasParticipant = existingRoom && (participantId in existingRoom.participants);
      if (!hasParticipant) {
        try {
          await roomManager.joinRoom(roomId, participantId, {
            metadata: {
              username: participantId,
              isPiped: true,
              originalNode: nodeId
            }
          });
        } catch (joinErr) {
          log.warn(`⚠️ [ROOM] joinRoom for piped participant ${participantId}: ${joinErr.message}`);
        }
        log.info(`👤 [ROOM] Added participant ${participantId} to room ${roomId}`);
      }

      await roomManager.addProducerToParticipant(roomId, participantId, pipeConsumer.id, {
        kind: pipeConsumer.kind,
        originalProducerId: producerId,
        isPiped: true,
        sourceNode: nodeId
      });

      log.info(`📤 [STREAM] Registered piped stream ${streamId} for participant ${participantId}`);
    }

    res.status(200).json({
      id: pipeConsumer.id,
      producerId: pipeConsumer.producerId,
      originalProducerId: producerId, // Keep reference to original producer ID
      kind: pipeConsumer.kind,
      rtpParameters: pipeConsumer.rtpParameters
    });
  } catch (error) {
    log.error(`❌ [PIPE] Failed to create pipe consumer:`, error);
    res.status(500).json({ error: error.message });
  }
};