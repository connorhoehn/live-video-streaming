'use strict';

// AI agent participant stub (hub#1235).
// An agent occupies a presence slot in a hangout channel, emitting
// presence:update { role:'agent', type:'agent' } events so the VideoGrid
// renders an AgentTile placeholder. No actual model integration here.
//
// Usage:
//   const ap = agentParticipant.create(chatHub, arn, { agentId, displayName });
//   await ap.join();
//   await ap.leave();

const crypto = require('crypto');
const log = require('../log').child({ subsystem: 'agent-participant' });

function create(chatHub, arn, { agentId, displayName = 'AI Assistant' } = {}) {
  const id = agentId || `agent-${crypto.randomBytes(6).toString('hex')}`;
  let _joined = false;
  let _heartbeatTimer = null;

  async function emitPresence(status = 'active') {
    try {
      await chatHub.sendMessage({
        arn,
        userInfo: { userId: id, attributes: { displayName, role: 'agent', type: 'agent' } },
        content: '',
        attributes: {
          event: 'presence:update',
          participantId: id,
          displayName,
          role: 'agent',
          type: 'agent',
          status,
          audioEnabled: 'false',
          videoEnabled: 'false',
        },
      });
    } catch (e) {
      log.warn({ agentId: id, err: e.message }, 'agent presence emit failed');
    }
  }

  async function join() {
    if (_joined) return;
    _joined = true;
    await emitPresence('active');
    // Heartbeat every 30s to keep presence alive
    _heartbeatTimer = setInterval(() => {
      if (_joined) emitPresence('active').catch(() => {});
    }, 30_000);
    log.info({ agentId: id, arn }, 'agent joined');
  }

  async function leave() {
    if (!_joined) return;
    _joined = false;
    if (_heartbeatTimer) { clearInterval(_heartbeatTimer); _heartbeatTimer = null; }
    await emitPresence('left').catch(() => {});
    log.info({ agentId: id, arn }, 'agent left');
  }

  return { id, displayName, join, leave, type: 'agent' };
}

module.exports = { create };
