const EventEmitter = require('events');
const crypto = require('crypto');
const log = require('../log').child({ subsystem: 'call-manager' });

const CALL_STATUS = {
  RINGING: 'RINGING',
  ACTIVE: 'ACTIVE',
  ENDED: 'ENDED'
};

const CALL_TYPE = {
  DIRECT: 'direct',
  GROUP: 'group'
};

const PARTICIPANT_STATUS = {
  RINGING: 'ringing',
  ACTIVE: 'active',
  REJECTED: 'rejected',
  LEFT: 'left'
};

const RING_TIMEOUT_MS = 30000;
const MAX_PARTICIPANTS = 20;

class CallManager extends EventEmitter {
  constructor({ roomManager, transportManager, webhookDispatcher }) {
    super();
    this.roomManager = roomManager;
    this.transportManager = transportManager;
    this.webhookDispatcher = webhookDispatcher;

    this.calls = new Map();
    this.ringTimers = new Map();

    log.info('CallManager initialized');
  }

  createCall({ callerId, calleeIds, metadata = {} }) {
    if (!callerId) {
      throw new Error('callerId is required');
    }

    if (!calleeIds || calleeIds.length === 0) {
      throw new Error('At least one calleeId is required');
    }

    if (calleeIds.length + 1 > MAX_PARTICIPANTS) {
      throw new Error(`Maximum ${MAX_PARTICIPANTS} participants allowed`);
    }

    const callId = `call_${crypto.randomBytes(8).toString('hex')}`;
    const roomId = `room_${crypto.randomBytes(8).toString('hex')}`;
    const callType = calleeIds.length === 1 ? CALL_TYPE.DIRECT : CALL_TYPE.GROUP;

    this.roomManager.createRoom({ roomId, settings: { allowProducers: true } });

    const participants = new Map();

    participants.set(callerId, {
      id: callerId,
      status: PARTICIPANT_STATUS.ACTIVE,
      muted: false,
      onHold: false,
      producerTransportId: null,
      consumerTransportId: null,
      producerId: null,
      consumerIds: []
    });

    for (const calleeId of calleeIds) {
      participants.set(calleeId, {
        id: calleeId,
        status: PARTICIPANT_STATUS.RINGING,
        muted: false,
        onHold: false,
        producerTransportId: null,
        consumerTransportId: null,
        producerId: null,
        consumerIds: []
      });
    }

    const call = {
      id: callId,
      status: CALL_STATUS.RINGING,
      type: callType,
      callerId,
      participants,
      roomId,
      createdAt: new Date(),
      answeredAt: null,
      endedAt: null,
      metadata
    };

    this.calls.set(callId, call);

    const timer = setTimeout(() => {
      log.info({ callId }, 'Call ring timeout');
      this.endCall(callId, 'timeout');
    }, RING_TIMEOUT_MS);

    this.ringTimers.set(callId, timer);

    log.info({ callId, callerId, calleeIds, type: callType }, 'Call created');

    this.emit('call:ringing', {
      callId,
      callerId,
      calleeIds: Array.from(calleeIds)
    });

    return call;
  }

  acceptCall(callId, participantId) {
    const call = this.calls.get(callId);

    if (!call) {
      throw new Error(`Call ${callId} not found`);
    }

    if (call.status !== CALL_STATUS.RINGING) {
      throw new Error(`Call ${callId} is not in RINGING state`);
    }

    const participant = call.participants.get(participantId);

    if (!participant) {
      throw new Error(`Participant ${participantId} not found in call ${callId}`);
    }

    if (participant.status !== PARTICIPANT_STATUS.RINGING) {
      throw new Error(`Participant ${participantId} is not in RINGING state`);
    }

    participant.status = PARTICIPANT_STATUS.ACTIVE;

    call.status = CALL_STATUS.ACTIVE;
    call.answeredAt = new Date();

    this._clearRingTimer(callId);

    log.info({ callId, participantId }, 'Call accepted');

    this.emit('call:active', {
      callId,
      participants: Array.from(call.participants.keys())
    });

    return call;
  }

  rejectCall(callId, participantId) {
    const call = this.calls.get(callId);

    if (!call) {
      throw new Error(`Call ${callId} not found`);
    }

    if (call.status === CALL_STATUS.ENDED) {
      throw new Error(`Call ${callId} has already ended`);
    }

    const participant = call.participants.get(participantId);

    if (!participant) {
      throw new Error(`Participant ${participantId} not found in call ${callId}`);
    }

    participant.status = PARTICIPANT_STATUS.REJECTED;

    log.info({ callId, participantId }, 'Call rejected by participant');

    if (call.type === CALL_TYPE.DIRECT) {
      const allCalleesRejected = Array.from(call.participants.values())
        .filter(p => p.id !== call.callerId)
        .every(p => p.status === PARTICIPANT_STATUS.REJECTED);

      if (allCalleesRejected) {
        this.endCall(callId, 'rejected');
      }
    }

    return call;
  }

  endCall(callId, reason = 'ended') {
    const call = this.calls.get(callId);

    if (!call) {
      throw new Error(`Call ${callId} not found`);
    }

    if (call.status === CALL_STATUS.ENDED) {
      return call;
    }

    call.status = CALL_STATUS.ENDED;
    call.endedAt = new Date();

    this._clearRingTimer(callId);

    const duration = call.answeredAt
      ? call.endedAt.getTime() - call.answeredAt.getTime()
      : 0;

    log.info({ callId, reason, duration }, 'Call ended');

    this.emit('call:ended', {
      callId,
      reason,
      duration
    });

    return call;
  }

  addParticipant(callId, participantId) {
    const call = this.calls.get(callId);

    if (!call) {
      throw new Error(`Call ${callId} not found`);
    }

    if (call.status !== CALL_STATUS.ACTIVE) {
      throw new Error(`Cannot add participant to call in ${call.status} state`);
    }

    if (call.participants.has(participantId)) {
      throw new Error(`Participant ${participantId} already in call ${callId}`);
    }

    if (call.participants.size >= MAX_PARTICIPANTS) {
      throw new Error(`Maximum ${MAX_PARTICIPANTS} participants reached`);
    }

    call.participants.set(participantId, {
      id: participantId,
      status: PARTICIPANT_STATUS.ACTIVE,
      muted: false,
      onHold: false,
      producerTransportId: null,
      consumerTransportId: null,
      producerId: null,
      consumerIds: []
    });

    log.info({ callId, participantId }, 'Participant added to call');

    this.emit('call:participant-joined', {
      callId,
      participantId
    });

    return call;
  }

  removeParticipant(callId, participantId) {
    const call = this.calls.get(callId);

    if (!call) {
      throw new Error(`Call ${callId} not found`);
    }

    const participant = call.participants.get(participantId);

    if (!participant) {
      throw new Error(`Participant ${participantId} not found in call ${callId}`);
    }

    participant.status = PARTICIPANT_STATUS.LEFT;

    log.info({ callId, participantId }, 'Participant removed from call');

    this.emit('call:participant-left', {
      callId,
      participantId
    });

    const hasActiveParticipants = Array.from(call.participants.values())
      .some(p => p.status === PARTICIPANT_STATUS.ACTIVE);

    if (!hasActiveParticipants && call.status === CALL_STATUS.ACTIVE) {
      this.endCall(callId, 'no-participants');
    }

    return call;
  }

  muteParticipant(callId, participantId) {
    const call = this.calls.get(callId);

    if (!call) {
      throw new Error(`Call ${callId} not found`);
    }

    const participant = call.participants.get(participantId);

    if (!participant) {
      throw new Error(`Participant ${participantId} not found in call ${callId}`);
    }

    participant.muted = true;

    if (participant.producerId) {
      const producer = this.transportManager.getProducer(participant.producerId);
      if (producer) producer.pause();
    }

    log.info({ callId, participantId }, 'Participant muted');

    this.emit('call:muted', {
      callId,
      participantId
    });
  }

  unmuteParticipant(callId, participantId) {
    const call = this.calls.get(callId);

    if (!call) {
      throw new Error(`Call ${callId} not found`);
    }

    const participant = call.participants.get(participantId);

    if (!participant) {
      throw new Error(`Participant ${participantId} not found in call ${callId}`);
    }

    participant.muted = false;

    if (participant.producerId && !participant.onHold) {
      const producer = this.transportManager.getProducer(participant.producerId);
      if (producer) producer.resume();
    }

    log.info({ callId, participantId }, 'Participant unmuted');

    this.emit('call:unmuted', {
      callId,
      participantId
    });
  }

  holdCall(callId, participantId) {
    const call = this.calls.get(callId);

    if (!call) {
      throw new Error(`Call ${callId} not found`);
    }

    const participant = call.participants.get(participantId);

    if (!participant) {
      throw new Error(`Participant ${participantId} not found in call ${callId}`);
    }

    participant.onHold = true;

    if (participant.producerId) {
      const producer = this.transportManager.getProducer(participant.producerId);
      if (producer) producer.pause();
    }

    log.info({ callId, participantId }, 'Participant on hold');

    this.emit('call:hold', {
      callId,
      participantId
    });
  }

  unholdCall(callId, participantId) {
    const call = this.calls.get(callId);

    if (!call) {
      throw new Error(`Call ${callId} not found`);
    }

    const participant = call.participants.get(participantId);

    if (!participant) {
      throw new Error(`Participant ${participantId} not found in call ${callId}`);
    }

    participant.onHold = false;

    if (participant.producerId && !participant.muted) {
      const producer = this.transportManager.getProducer(participant.producerId);
      if (producer) producer.resume();
    }

    log.info({ callId, participantId }, 'Participant off hold');

    this.emit('call:unhold', {
      callId,
      participantId
    });
  }

  getCall(callId) {
    return this.calls.get(callId) || null;
  }

  getActiveCalls() {
    return Array.from(this.calls.values())
      .filter(call => call.status === CALL_STATUS.ACTIVE);
  }

  getCallsForParticipant(participantId) {
    return Array.from(this.calls.values())
      .filter(call => call.participants.has(participantId));
  }

  getCallStats() {
    const activeCalls = this.getActiveCalls();

    let totalDuration = 0;

    for (const call of this.calls.values()) {
      if (call.answeredAt && call.endedAt) {
        totalDuration += call.endedAt.getTime() - call.answeredAt.getTime();
      } else if (call.answeredAt) {
        totalDuration += Date.now() - call.answeredAt.getTime();
      }
    }

    return {
      totalCalls: this.calls.size,
      activeCalls: activeCalls.length,
      totalDuration
    };
  }

  _clearRingTimer(callId) {
    const timer = this.ringTimers.get(callId);
    if (timer) {
      clearTimeout(timer);
      this.ringTimers.delete(callId);
    }
  }
}

module.exports = CallManager;
