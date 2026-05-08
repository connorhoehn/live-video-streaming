module.exports = (callManager, transportManager, roomManager, dependencies) => {
  return {
    'call.initiate': async (socket, data, callback) => {
      try {
        const { calleeIds, metadata } = data;
        const callerId = socket.id;

        const call = await callManager.createCall({ callerId, calleeIds, metadata });

        callback({
          callId: call.id,
          status: call.status,
          participants: Array.from(call.participants.entries()).map(([id, p]) => ({
            id,
            status: p.status
          }))
        });

        const io = dependencies.webSocketHandler?.io;
        if (!io) return;

        for (const calleeId of calleeIds) {
          const calleeSocket = io.sockets.sockets.get(calleeId);
          if (calleeSocket) {
            calleeSocket.emit('call.incoming', {
              callId: call.id,
              callerId,
              metadata
            });
          }
        }
      } catch (error) {
        console.error('Error initiating call:', error);
        callback({ error: error.message });
      }
    },

    'call.accept': async (socket, data, callback) => {
      try {
        const { callId } = data;
        const participantId = socket.id;

        const call = await callManager.acceptCall(callId, participantId);

        callback({ callId, status: call.status });

        const io = dependencies.webSocketHandler?.io;
        if (!io) return;

        const sockets = getCallSockets(io, call);
        for (const s of sockets) {
          s.emit('call.accepted', {
            callId,
            participantId,
            status: call.status
          });
        }

        if (call.status === 'ACTIVE') {
          await setupCallMedia(call, io, transportManager, roomManager);
        }
      } catch (error) {
        console.error('Error accepting call:', error);
        callback({ error: error.message });
      }
    },

    'call.reject': async (socket, data, callback) => {
      try {
        const { callId } = data;
        const participantId = socket.id;

        const call = await callManager.rejectCall(callId, participantId);

        callback({ callId, status: call.status });

        const io = dependencies.webSocketHandler?.io;
        if (!io) return;

        const callerSocket = io.sockets.sockets.get(call.callerId);
        if (callerSocket) {
          callerSocket.emit('call.rejected', {
            callId,
            participantId
          });
        }
      } catch (error) {
        console.error('Error rejecting call:', error);
        callback({ error: error.message });
      }
    },

    'call.hangup': async (socket, data, callback) => {
      try {
        const { callId } = data;
        const participantId = socket.id;

        const call = await callManager.removeParticipant(callId, participantId);

        const shouldEnd = call.status === 'ACTIVE' &&
          Array.from(call.participants.values()).filter(p => p.status === 'active').length === 0;

        if (shouldEnd) {
          await callManager.endCall(callId);
        }

        callback({ success: true });

        const io = dependencies.webSocketHandler?.io;
        if (!io) return;

        const sockets = getCallSockets(io, call);
        for (const s of sockets) {
          s.emit('call.ended', {
            callId,
            participantId,
            reason: 'hangup'
          });
        }
      } catch (error) {
        console.error('Error hanging up call:', error);
        callback({ error: error.message });
      }
    },

    'call.mute': async (socket, data, callback) => {
      try {
        const { callId } = data;
        const participantId = socket.id;

        await callManager.muteParticipant(callId, participantId);

        callback({ success: true });

        const io = dependencies.webSocketHandler?.io;
        if (!io) return;

        const call = callManager.getCall(callId);
        if (!call) return;

        const sockets = getCallSockets(io, call, participantId);
        for (const s of sockets) {
          s.emit('call.participant-muted', {
            callId,
            participantId
          });
        }
      } catch (error) {
        console.error('Error muting participant:', error);
        callback({ error: error.message });
      }
    },

    'call.unmute': async (socket, data, callback) => {
      try {
        const { callId } = data;
        const participantId = socket.id;

        await callManager.unmuteParticipant(callId, participantId);

        callback({ success: true });

        const io = dependencies.webSocketHandler?.io;
        if (!io) return;

        const call = callManager.getCall(callId);
        if (!call) return;

        const sockets = getCallSockets(io, call, participantId);
        for (const s of sockets) {
          s.emit('call.participant-unmuted', {
            callId,
            participantId
          });
        }
      } catch (error) {
        console.error('Error unmuting participant:', error);
        callback({ error: error.message });
      }
    },

    'call.hold': async (socket, data, callback) => {
      try {
        const { callId } = data;
        const participantId = socket.id;

        await callManager.holdCall(callId, participantId);

        callback({ success: true });

        const io = dependencies.webSocketHandler?.io;
        if (!io) return;

        const call = callManager.getCall(callId);
        if (!call) return;

        const sockets = getCallSockets(io, call, participantId);
        for (const s of sockets) {
          s.emit('call.participant-hold', {
            callId,
            participantId
          });
        }
      } catch (error) {
        console.error('Error putting call on hold:', error);
        callback({ error: error.message });
      }
    },

    'call.unhold': async (socket, data, callback) => {
      try {
        const { callId } = data;
        const participantId = socket.id;

        await callManager.unholdCall(callId, participantId);

        callback({ success: true });

        const io = dependencies.webSocketHandler?.io;
        if (!io) return;

        const call = callManager.getCall(callId);
        if (!call) return;

        const sockets = getCallSockets(io, call, participantId);
        for (const s of sockets) {
          s.emit('call.participant-unhold', {
            callId,
            participantId
          });
        }
      } catch (error) {
        console.error('Error resuming from hold:', error);
        callback({ error: error.message });
      }
    },

    'call.connect-transport': async (socket, data, callback) => {
      try {
        const { callId, transportId, dtlsParameters } = data;

        await transportManager.connectTransport(transportId, dtlsParameters);

        callback({ success: true });
      } catch (error) {
        console.error('Error connecting call transport:', error);
        callback({ error: error.message });
      }
    },

    'call.produce': async (socket, data, callback) => {
      try {
        const { callId, transportId, rtpParameters } = data;
        const participantId = socket.id;

        const producer = await transportManager.createProducer(transportId, {
          kind: 'audio',
          rtpParameters
        });

        const call = callManager.getCall(callId);
        if (!call) {
          throw new Error('Call not found');
        }

        await roomManager.addProducerToParticipant(call.roomId, participantId, producer.id, { kind: 'audio' });

        const io = dependencies.webSocketHandler?.io;
        if (io) {
          const sockets = getCallSockets(io, call, participantId);
          for (const s of sockets) {
            s.emit('call.new-producer', {
              callId,
              producerId: producer.id,
              participantId
            });
          }
        }

        callback({ producerId: producer.id });
      } catch (error) {
        console.error('Error producing in call:', error);
        callback({ error: error.message });
      }
    },

    'call.consume': async (socket, data, callback) => {
      try {
        const { callId, producerId, rtpCapabilities } = data;
        const participantId = socket.id;

        const call = callManager.getCall(callId);
        if (!call) {
          throw new Error('Call not found');
        }

        const participant = call.participants.get(participantId);
        if (!participant || !participant.consumerTransportId) {
          throw new Error('Consumer transport not found for participant');
        }

        if (!transportManager.canConsume(participant.consumerTransportId, { producerId, rtpCapabilities })) {
          throw new Error('Cannot consume with given rtpCapabilities');
        }

        const consumer = await transportManager.createConsumer(participant.consumerTransportId, {
          producerId,
          rtpCapabilities,
          paused: false
        });

        callback({
          consumerId: consumer.id,
          producerId,
          kind: consumer.kind,
          rtpParameters: consumer.rtpParameters
        });
      } catch (error) {
        console.error('Error consuming in call:', error);
        callback({ error: error.message });
      }
    }
  };
};

function getCallSockets(io, call, excludeId) {
  const sockets = [];
  for (const [pid, p] of call.participants) {
    if (pid === excludeId) continue;
    if (p.status !== 'active' && p.status !== 'ringing') continue;
    const s = io.sockets.sockets.get(pid);
    if (s) sockets.push(s);
  }
  return sockets;
}

async function setupCallMedia(call, io, transportManager, roomManager) {
  for (const [participantId, participant] of call.participants) {
    if (participant.status !== 'active') continue;

    const socket = io.sockets.sockets.get(participantId);
    if (!socket) continue;

    try {
      const producerTransport = await transportManager.createProducerTransport();
      participant.producerTransportId = producerTransport.id;

      const consumerTransport = await transportManager.createConsumerTransport();
      participant.consumerTransportId = consumerTransport.id;

      const room = roomManager.getRoom(call.roomId);
      if (room && !room.participants.has(participantId)) {
        await roomManager.joinRoom(call.roomId, participantId, { metadata: { callId: call.id } });
      }

      socket.emit('call.transport-created', {
        callId: call.id,
        producerTransport: {
          id: producerTransport.id,
          iceParameters: producerTransport.iceParameters,
          iceCandidates: producerTransport.iceCandidates,
          dtlsParameters: producerTransport.dtlsParameters
        },
        consumerTransport: {
          id: consumerTransport.id,
          iceParameters: consumerTransport.iceParameters,
          iceCandidates: consumerTransport.iceCandidates,
          dtlsParameters: consumerTransport.dtlsParameters
        }
      });
    } catch (error) {
      console.error(`Error setting up media for participant ${participantId}:`, error);
    }
  }
}
