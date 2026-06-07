const express = require('express');
const router = express.Router();

function serializeCall(call) {
  if (!call) return null;
  return {
    ...call,
    participants: Object.fromEntries(
      Array.from(call.participants.entries()).map(([id, p]) => [id, { ...p }])
    )
  };
}

module.exports = (dependencies) => {
  const { callManager } = dependencies;

  router.post('/', async (req, res) => {
    try {
      const { callerId, calleeIds, metadata } = req.body;

      if (!callerId) {
        return res.status(400).json({ error: 'callerId is required' });
      }

      if (!Array.isArray(calleeIds) || calleeIds.length === 0) {
        return res.status(400).json({ error: 'calleeIds must be a non-empty array' });
      }

      if (calleeIds.length + 1 > 20) {
        return res.status(400).json({ error: 'Maximum 20 total participants allowed' });
      }

      const call = callManager.createCall({ callerId, calleeIds, metadata });
      res.status(201).json(serializeCall(call));
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.get('/', (req, res) => {
    try {
      const { participantId } = req.query;
      const calls = participantId
        ? callManager.getCallsForParticipant(participantId)
        : callManager.getActiveCalls();
      res.json(calls.map(serializeCall));
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.get('/:callId', (req, res) => {
    const call = callManager.getCall(req.params.callId);
    if (!call) {
      return res.status(404).json({ error: 'Call not found' });
    }
    res.json(serializeCall(call));
  });

  router.post('/:callId/accept', (req, res) => {
    try {
      const { participantId } = req.body;
      if (!participantId) {
        return res.status(400).json({ error: 'participantId is required' });
      }
      const call = callManager.acceptCall(req.params.callId, participantId);
      res.json(serializeCall(call));
    } catch (error) {
      if (error.message.includes('not found')) {
        return res.status(404).json({ error: error.message });
      }
      res.status(400).json({ error: error.message });
    }
  });

  router.post('/:callId/reject', (req, res) => {
    try {
      const { participantId } = req.body;
      if (!participantId) {
        return res.status(400).json({ error: 'participantId is required' });
      }
      const call = callManager.rejectCall(req.params.callId, participantId);
      res.json(serializeCall(call));
    } catch (error) {
      if (error.message.includes('not found')) {
        return res.status(404).json({ error: error.message });
      }
      res.status(400).json({ error: error.message });
    }
  });

  router.delete('/:callId', (req, res) => {
    try {
      const call = callManager.endCall(req.params.callId);
      const duration = call.answeredAt
        ? call.endedAt.getTime() - call.answeredAt.getTime()
        : 0;
      res.json({ callId: call.id, status: call.status, duration });
    } catch (error) {
      if (error.message.includes('not found')) {
        return res.status(404).json({ error: error.message });
      }
      res.status(400).json({ error: error.message });
    }
  });

  router.post('/:callId/participants', (req, res) => {
    try {
      const { participantId } = req.body;
      if (!participantId) {
        return res.status(400).json({ error: 'participantId is required' });
      }
      const call = callManager.addParticipant(req.params.callId, participantId);
      res.json(serializeCall(call));
    } catch (error) {
      if (error.message.includes('not found')) {
        return res.status(404).json({ error: error.message });
      }
      res.status(400).json({ error: error.message });
    }
  });

  router.delete('/:callId/participants/:participantId', (req, res) => {
    try {
      const { callId, participantId } = req.params;
      const call = callManager.removeParticipant(callId, participantId);
      res.json(serializeCall(call));
    } catch (error) {
      if (error.message.includes('not found')) {
        return res.status(404).json({ error: error.message });
      }
      res.status(400).json({ error: error.message });
    }
  });

  router.post('/:callId/mute', (req, res) => {
    try {
      const { participantId } = req.body;
      if (!participantId) {
        return res.status(400).json({ error: 'participantId is required' });
      }
      callManager.muteParticipant(req.params.callId, participantId);
      res.json({ success: true });
    } catch (error) {
      if (error.message.includes('not found')) {
        return res.status(404).json({ error: error.message });
      }
      res.status(400).json({ error: error.message });
    }
  });

  router.post('/:callId/unmute', (req, res) => {
    try {
      const { participantId } = req.body;
      if (!participantId) {
        return res.status(400).json({ error: 'participantId is required' });
      }
      callManager.unmuteParticipant(req.params.callId, participantId);
      res.json({ success: true });
    } catch (error) {
      if (error.message.includes('not found')) {
        return res.status(404).json({ error: error.message });
      }
      res.status(400).json({ error: error.message });
    }
  });

  router.post('/:callId/hold', (req, res) => {
    try {
      const { participantId } = req.body;
      if (!participantId) {
        return res.status(400).json({ error: 'participantId is required' });
      }
      callManager.holdCall(req.params.callId, participantId);
      res.json({ success: true });
    } catch (error) {
      if (error.message.includes('not found')) {
        return res.status(404).json({ error: error.message });
      }
      res.status(400).json({ error: error.message });
    }
  });

  router.post('/:callId/unhold', (req, res) => {
    try {
      const { participantId } = req.body;
      if (!participantId) {
        return res.status(400).json({ error: 'participantId is required' });
      }
      callManager.unholdCall(req.params.callId, participantId);
      res.json({ success: true });
    } catch (error) {
      if (error.message.includes('not found')) {
        return res.status(404).json({ error: error.message });
      }
      res.status(400).json({ error: error.message });
    }
  });

  router.get('/:callId/stats', (req, res) => {
    const stats = callManager.getCallStats();
    res.json(stats);
  });

  return router;
};

module.exports._internal = { serializeCall };
