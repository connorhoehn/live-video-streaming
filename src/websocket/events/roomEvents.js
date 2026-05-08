// Room-related WebSocket events
const log = require('../../log').child({ subsystem: 'websocket-room' });

module.exports = (roomManager, routerManager, router, nodeId) => {
  return {
    'join-room': async (socket, { roomId, participantId, displayName }) => {
      try {
        // Get or create room
        let room = roomManager.getRoom(roomId);
        
        if (!room) {
          room = await roomManager.createRoom({ 
            roomId: roomId,
            metadata: { name: roomId } 
          });
          log.info({ roomId, participantId }, 'room created');
        }
        
        // Add participant to room
        await roomManager.joinRoom(roomId, participantId, { 
          metadata: { displayName, socketId: socket.id } 
        });
        
        // Join socket room
        socket.join(`room:${roomId}`);
        
        // Get router capabilities
        const routerId = roomManager.getRoomRouterId(roomId);
        const routerRtpCapabilities = routerManager.getRouter(routerId)?.rtpCapabilities ||
                                    router.rtpCapabilities;
        
        socket.emit('room-joined', {
          roomId,
          participantId,
          routerRtpCapabilities,
          nodeId: nodeId, // Add node information
          nodeInfo: {
            id: nodeId,
            port: process.env.SFU_PORT || 3001,
            host: process.env.POD_IP || 'localhost'
          }
        });
        
        // Notify room participants
        socket.to(`room:${roomId}`).emit('participant-joined', {
          roomId,
          participantId,
          metadata: { displayName }
        });
        
      } catch (error) {
        log.error({ err: error.message }, 'error joining room');
        socket.emit('error', { message: error.message });
      }
    },

    'leave-room': async (socket, { roomId, participantId }) => {
      try {
        await roomManager.removeParticipant(roomId, participantId);
        socket.leave(`room:${roomId}`);
        
        // Notify room participants
        socket.to(`room:${roomId}`).emit('participant-left', {
          roomId,
          participantId
        });
        
        log.info({ participantId, roomId }, 'participant left room');
      } catch (error) {
        log.error({ err: error.message }, 'error leaving room');
      }
    },

    'get-room-participants': async (socket, { roomId }) => {
      try {
        const participants = await roomManager.getRoomParticipants(roomId);
        socket.emit('room-participants', {
          roomId,
          participants
        });
      } catch (error) {
        log.error({ err: error.message }, 'error getting room participants');
        socket.emit('error', { message: error.message });
      }
    },

    'room-message': async (socket, { roomId, message, participantId }) => {
      try {
        const participant = await roomManager.getParticipant(roomId, participantId);
        if (participant) {
          // Broadcast message to all room participants
          socket.to(`room:${roomId}`).emit('room-message', {
            roomId,
            message,
            participantId,
            displayName: participant.metadata?.displayName,
            timestamp: new Date().toISOString()
          });
        }
      } catch (error) {
        log.error({ err: error.message }, 'error sending room message');
        socket.emit('error', { message: error.message });
      }
    },

    'update-participant-metadata': async (socket, { roomId, participantId, metadata }) => {
      try {
        await roomManager.updateParticipantMetadata(roomId, participantId, metadata);
        
        // Notify room participants
        socket.to(`room:${roomId}`).emit('participant-updated', {
          roomId,
          participantId,
          metadata
        });
      } catch (error) {
        log.error({ err: error.message }, 'error updating participant metadata');
        socket.emit('error', { message: error.message });
      }
    },

    'get-room-info': async (socket, { roomId }) => {
      try {
        const room = roomManager.getRoom(roomId);
        if (room) {
          const participants = await roomManager.getRoomParticipants(roomId);
          socket.emit('room-info', {
            roomId,
            metadata: room.metadata,
            participantCount: participants.length,
            participants
          });
        } else {
          socket.emit('room-info', {
            roomId,
            exists: false
          });
        }
      } catch (error) {
        log.error({ err: error.message }, 'error getting room info');
        socket.emit('error', { message: error.message });
      }
    },
  };
};
