const socketIo = require('socket.io');
const roomEvents = require('./events/roomEvents');
const webrtcEvents = require('./events/webrtcEvents');
const { makeHttpRequest } = require('../utils/http');
const log = require('../log').child({ subsystem: 'websocket' });

class WebSocketHandler {
  constructor(server, dependencies) {
    this.server = server;
    this.dependencies = dependencies;
    this.io = null;
    this.connectedClients = new Map();
    
    // Extract dependencies
    this.roomManager = dependencies.roomManager;
    this.transportManager = dependencies.transportManager;
    this.routerManager = dependencies.routerManager;
    this.peerManager = dependencies.peerManager;
    this.metricsManager = dependencies.metricsManager;
    this.meshCoordinator = dependencies.meshCoordinator;
    this.router = dependencies.router;
    this.streamEventsHub = dependencies.streamEventsHub;
    this.channelStore = dependencies.channelStore;
  }

  // /api/channels/:arn/producers-shape snapshot built directly from RoomManager.
  _producerSnapshot(arn) {
    const out = [];
    const room = this.roomManager && this.roomManager.getRoom(arn);
    if (room) {
      for (const part of room.participants.values()) {
        for (const p of part.producers.values()) {
          out.push({
            id: p.id,
            kind: p.kind,
            participantId: part.id,
            isPiped: !!p.isPiped,
            sourceNode: p.sourceNode || null
          });
        }
      }
    }
    return out;
  }

  initialize() {
    this.io = socketIo(this.server, {
      cors: {
        origin: "*",
        methods: ["GET", "POST"]
      }
    });

    // Setup event handlers
    this.setupEventHandlers();
    
    log.info('WebSocket server initialized');
    return this.io;
  }

  setupEventHandlers() {
    this.io.on('connection', (socket) => {
      log.info({ socketId: socket.id }, 'client connected');
      
      // Add to peer manager
      this.peerManager.addConnection(socket.id, {
        remoteAddress: socket.handshake.address,
        userAgent: socket.handshake.headers['user-agent'],
        connectedAt: new Date()
      });

      // Register room events
      const roomEventHandlers = roomEvents(
        this.roomManager,
        this.routerManager,
        this.router,
        this.dependencies.nodeId
      );
      
      // Register WebRTC events
      const webrtcEventHandlers = webrtcEvents(
        this.transportManager,
        this.roomManager,
        this.routerManager,
        this.router,
        this.peerManager,
        this.dependencies
      );

      // Register all event handlers
      this.registerEventHandlers(socket, roomEventHandlers);
      this.registerEventHandlers(socket, webrtcEventHandlers);

      // Per-channel stream event subscription (Phase F5).
      socket._subscribedArns = new Set();
      socket.on('subscribe-channel', async (data, cb) => {
        try {
          const arn = data && data.arn;
          if (!arn || !this.streamEventsHub) {
            const err = { error: 'arn required' };
            return cb ? cb(err) : socket.emit('error', err);
          }
          if (this.channelStore) {
            const ch = await this.channelStore.get(arn);
            if (!ch) {
              const err = { error: 'channel not found', arn };
              return cb ? cb(err) : socket.emit('error', err);
            }
          }
          this.streamEventsHub.subscribe(arn, socket);
          socket._subscribedArns.add(arn);
          const snapshot = this._producerSnapshot(arn);
          socket.emit('channel-snapshot', { arn, producers: snapshot });
          if (cb) cb({ ok: true, arn, count: snapshot.length });
        } catch (err) {
          if (cb) cb({ error: err.message });
        }
      });
      socket.on('unsubscribe-channel', (data, cb) => {
        const arn = data && data.arn;
        if (arn && this.streamEventsHub) {
          this.streamEventsHub.unsubscribe(arn, socket);
          socket._subscribedArns.delete(arn);
        }
        if (cb) cb({ ok: true });
      });

      // Handle disconnection
      socket.on('disconnect', () => {
        log.info({ socketId: socket.id }, 'client disconnected');
        if (this.streamEventsHub) {
          this.streamEventsHub.unsubscribeAll(socket);
        }
        this.handleDisconnect(socket);
      });

      // Handle errors
      socket.on('error', (error) => {
        log.error({ socketId: socket.id, err: error.message }, 'socket error');
      });
    });
  }

  registerEventHandlers(socket, handlers) {
    Object.entries(handlers).forEach(([event, handler]) => {
      socket.on(event, (...args) => {
        // Extract callback if present
        const callback = typeof args[args.length - 1] === 'function' ? args.pop() : null;
        const data = args[0];
        
        try {
          if (callback) {
            handler(socket, data, callback);
          } else {
            handler(socket, data);
          }
        } catch (error) {
          log.error({ event, err: error.message }, 'error handling event');
          if (callback) {
            callback({ error: error.message });
          } else {
            socket.emit('error', { message: error.message });
          }
        }
      });
    });
  }

  handleDisconnect(socket) {
    const peer = this.peerManager.getPeer(socket.id);
    if (peer) {
      // Clean up peer resources (local transports/producers/consumers)
      this.peerManager.cleanupPeerResources(
        socket.id,
        this.transportManager.transports,
        this.transportManager.producers,
        this.transportManager.consumers
      );

      // Remove from rooms
      peer.rooms.forEach(roomId => {
        this.roomManager.removeParticipant(roomId, socket.id);
        socket.to(`room:${roomId}`).emit('participant-left', {
          roomId,
          participantId: socket.id
        });
      });

      // Remove peer
      this.peerManager.removePeer(socket.id);
      this.peerManager.removeConnection(socket.id);

      // Clean up cross-node pipe resources asynchronously
      this.cleanupCrossNodePipes(socket.id).catch(error => {
        log.error({ socketId: socket.id, err: error.message }, 'disconnect: cross-node pipe cleanup failed');
      });
    }

    this.connectedClients.delete(socket.id);
  }

  /**
   * Clean up pipe resources across remote nodes when a streamer disconnects.
   *
   * This handles three things:
   * 1. Queries Redis for pipe producers where this node is the source and
   *    the participantId matches the disconnecting peer.
   * 2. Sends an HTTP POST to each target node's /api/pipe-transports/cleanup
   *    endpoint so the target node can remove the piped participant/producer
   *    from its local room.
   * 3. Deletes the Redis pipe producer keys.
   */
  async cleanupCrossNodePipes(participantId) {
    const { redisMesh, nodeId } = this.dependencies;

    if (!redisMesh || !redisMesh.connected) {
      return;
    }

    try {
      // Find all pipe producers sourced from this node
      const pipeProducers = await redisMesh.getPipeProducersBySource(nodeId);

      // Filter to only those belonging to the disconnecting participant
      const participantPipes = pipeProducers.filter(
        pp => pp.participantId === participantId
      );

      if (participantPipes.length === 0) {
        return;
      }

      log.info({ participantId, count: participantPipes.length }, 'disconnect: cleaning up cross-node pipes');

      // Get active nodes so we can resolve target node host/port
      const activeNodes = await redisMesh.getActiveNodes();
      const nodeMap = new Map(activeNodes.map(n => [n.id, n]));

      for (const pipeInfo of participantPipes) {
        try {
          // 1. Notify the target node to clean up its local room state
          const targetNode = nodeMap.get(pipeInfo.targetNode);
          if (targetNode) {
            log.info({ targetNode: pipeInfo.targetNode, originalProducerId: pipeInfo.originalProducerId }, 'disconnect: notifying node to clean up piped producer');
            try {
              await makeHttpRequest({
                hostname: targetNode.host,
                port: targetNode.port,
                path: '/api/pipe-transports/cleanup',
                method: 'POST',
                headers: { 'Content-Type': 'application/json' }
              }, {
                originalProducerId: pipeInfo.originalProducerId,
                participantId: pipeInfo.participantId,
                roomId: pipeInfo.roomId
              });
            } catch (httpError) {
              log.error({ targetNode: pipeInfo.targetNode, err: httpError.message }, 'disconnect: failed to notify node');
            }
          } else {
            log.warn({ targetNode: pipeInfo.targetNode }, 'disconnect: target node not found, skipping HTTP cleanup');
          }

          // 2. Clean up the Redis pipe producer key
          await redisMesh.removePipeProducer(
            pipeInfo.originalProducerId,
            pipeInfo.targetNode
          );

          // 3. Close the local PipeConsumer on the source node's pipe transport
          //    The pipeProducerId stored in Redis is actually the PipeConsumer ID
          //    created during fan-out (see performMeshFanOut).
          if (pipeInfo.transportId) {
            const pipeTransportInfo = this.transportManager.getPipeTransport(pipeInfo.transportId);
            if (pipeTransportInfo && pipeTransportInfo.transport) {
              // PipeConsumers live on the transport; closing them stops RTP flow.
              // mediasoup doesn't expose a direct getConsumer-by-id on transports,
              // but the consumer auto-closes when its producer closes (which already
              // happened above in cleanupPeerResources). Log for traceability.
              log.info({ transportId: pipeInfo.transportId, pipeProducerId: pipeInfo.pipeProducerId }, 'disconnect: pipe consumer will auto-close');
            }
          }
        } catch (pipeError) {
          log.error({ originalProducerId: pipeInfo.originalProducerId, err: pipeError.message }, 'disconnect: failed to clean up pipe');
        }
      }

      log.info({ participantId }, 'disconnect: cross-node pipe cleanup complete');
    } catch (error) {
      log.error({ err: error.message }, 'disconnect: cross-node pipe cleanup error');
    }
  }

  // Utility methods for broadcasting
  broadcastToRoom(roomId, event, data) {
    this.io.to(`room:${roomId}`).emit(event, data);
  }

  broadcastToAll(event, data) {
    this.io.emit(event, data);
  }

  sendToClient(socketId, event, data) {
    const socket = this.io.sockets.sockets.get(socketId);
    if (socket) {
      socket.emit(event, data);
    }
  }

  getConnectedClients() {
    return Array.from(this.connectedClients.values());
  }

  getClientCount() {
    return this.io.sockets.sockets.size;
  }
}

module.exports = WebSocketHandler;
