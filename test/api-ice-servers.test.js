const { describe, it } = require('node:test');
const assert = require('node:assert');
const iceServersHandler = require('../src/api/ice-servers.js');

describe('GET /api/ice-servers', () => {
  it('returns default STUN server when no TURN config set', () => {
    const originalTurn = process.env.TURN_PUBLIC_URL;
    const originalPolicy = process.env.ICE_TRANSPORT_POLICY;
    delete process.env.TURN_PUBLIC_URL;
    delete process.env.ICE_TRANSPORT_POLICY;

    const handler = iceServersHandler();
    const req = {};
    const res = {
      json: (data) => {
        assert.deepStrictEqual(data, {
          iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
          iceTransportPolicy: 'all'
        });
      }
    };
    handler(req, res);

    if (originalTurn) process.env.TURN_PUBLIC_URL = originalTurn;
    if (originalPolicy) process.env.ICE_TRANSPORT_POLICY = originalPolicy;
  });

  it('returns TURN server when TURN_PUBLIC_URL set', () => {
    const originalTurn = process.env.TURN_PUBLIC_URL;
    const originalUser = process.env.TURN_PUBLIC_USER;
    const originalPass = process.env.TURN_PUBLIC_PASS;
    const originalPolicy = process.env.ICE_TRANSPORT_POLICY;

    process.env.TURN_PUBLIC_URL = 'turn:turn.example.com:3478';
    process.env.TURN_PUBLIC_USER = 'testuser';
    process.env.TURN_PUBLIC_PASS = 'testpass';
    delete process.env.ICE_TRANSPORT_POLICY;

    const handler = iceServersHandler();
    const req = {};
    const res = {
      json: (data) => {
        assert.deepStrictEqual(data, {
          iceServers: [{
            urls: 'turn:turn.example.com:3478',
            username: 'testuser',
            credential: 'testpass'
          }],
          iceTransportPolicy: 'all'
        });
      }
    };
    handler(req, res);

    if (originalTurn) process.env.TURN_PUBLIC_URL = originalTurn;
    else delete process.env.TURN_PUBLIC_URL;
    if (originalUser) process.env.TURN_PUBLIC_USER = originalUser;
    else delete process.env.TURN_PUBLIC_USER;
    if (originalPass) process.env.TURN_PUBLIC_PASS = originalPass;
    else delete process.env.TURN_PUBLIC_PASS;
    if (originalPolicy) process.env.ICE_TRANSPORT_POLICY = originalPolicy;
  });

  it('returns empty credentials when TURN_PUBLIC_USER/PASS not set', () => {
    const originalTurn = process.env.TURN_PUBLIC_URL;
    const originalUser = process.env.TURN_PUBLIC_USER;
    const originalPass = process.env.TURN_PUBLIC_PASS;
    const originalPolicy = process.env.ICE_TRANSPORT_POLICY;

    process.env.TURN_PUBLIC_URL = 'turn:turn.example.com:3478';
    delete process.env.TURN_PUBLIC_USER;
    delete process.env.TURN_PUBLIC_PASS;
    delete process.env.ICE_TRANSPORT_POLICY;

    const handler = iceServersHandler();
    const req = {};
    const res = {
      json: (data) => {
        assert.deepStrictEqual(data, {
          iceServers: [{
            urls: 'turn:turn.example.com:3478',
            username: '',
            credential: ''
          }],
          iceTransportPolicy: 'all'
        });
      }
    };
    handler(req, res);

    if (originalTurn) process.env.TURN_PUBLIC_URL = originalTurn;
    else delete process.env.TURN_PUBLIC_URL;
    if (originalUser) process.env.TURN_PUBLIC_USER = originalUser;
    if (originalPass) process.env.TURN_PUBLIC_PASS = originalPass;
    if (originalPolicy) process.env.ICE_TRANSPORT_POLICY = originalPolicy;
  });

  it('respects ICE_TRANSPORT_POLICY env var', () => {
    const originalTurn = process.env.TURN_PUBLIC_URL;
    const originalPolicy = process.env.ICE_TRANSPORT_POLICY;

    delete process.env.TURN_PUBLIC_URL;
    process.env.ICE_TRANSPORT_POLICY = 'relay';

    const handler = iceServersHandler();
    const req = {};
    const res = {
      json: (data) => {
        assert.deepStrictEqual(data, {
          iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
          iceTransportPolicy: 'relay'
        });
      }
    };
    handler(req, res);

    if (originalTurn) process.env.TURN_PUBLIC_URL = originalTurn;
    if (originalPolicy) process.env.ICE_TRANSPORT_POLICY = originalPolicy;
    else delete process.env.ICE_TRANSPORT_POLICY;
  });
});
