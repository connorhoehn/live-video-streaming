// POST /api/chat-rooms
// Auth: OPS_TOKEN (falls back to ADMIN_TOKEN — see src/auth/opsAuth.js).
// Body: { name: string }
//
// IVS CreateRoom stub (audit finding #3 / Wave 8 VNL drop-in).
//
// LVS chat rooms are implicit — every channel has an associated chat WS
// at /api/channels/:arn/ws; no separate room-creation state is needed.
// VNL's replenish-pool.ts calls CreateRoomCommand and reads response.arn;
// this stub satisfies that contract by generating a deterministic ARN and
// returning the IVS CreateRoom response shape.  Nothing is persisted.
//
// IVS CreateRoom response shape:
//   { arn, name, id, createTime }

'use strict';

const crypto = require('crypto');

module.exports = function createChatRoomHandler() {
  return async (req, res) => {
    const body = req.body || {};
    const name = typeof body.name === 'string' && body.name.trim();
    if (!name) {
      return res.status(400).json({ error: 'name is required' });
    }

    const id = (crypto.randomUUID && crypto.randomUUID())
      || `room-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

    const arn = `arn:local:ivschat:room/${id}`;
    const createTime = new Date().toISOString();

    return res.status(200).json({ arn, name, id, createTime });
  };
};
