/**
 * Unit tests for GET /api/ice-servers (ICE server configuration endpoint).
 *
 * The ICE servers endpoint returns STUN/TURN server configuration for WebRTC
 * clients (WHIP publishers, WHEP viewers). Reads from env vars:
 *   - TURN_PUBLIC_URL: TURN server URL
 *   - TURN_PUBLIC_USER: TURN username (optional)
 *   - TURN_PUBLIC_PASS: TURN password (optional)
 *   - ICE_TRANSPORT_POLICY: 'all' (default) or 'relay'
 *
 * Falls back to Google STUN (stun:stun.l.google.com:19302) when no TURN configured.
 *
 * Validates:
 *   1. TURN server configured (all env vars set)
 *   2. TURN missing username/password (empty strings)
 *   3. No TURN configured (falls back to Google STUN)
 *   4. ICE_TRANSPORT_POLICY override ('relay' mode)
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');
const iceServersHandler = require('../../src/api/ice-servers');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeReq() {
  return { method: 'GET', params: {}, query: {} };
}

function makeRes() {
  let body = null;
  const res = {
    json: (data) => { body = data; return res; },
    _getBody: () => body
  };
  return res;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('/api/ice-servers', () => {
  let originalEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    // Clear ICE-related env vars before each test
    delete process.env.TURN_PUBLIC_URL;
    delete process.env.TURN_PUBLIC_USER;
    delete process.env.TURN_PUBLIC_PASS;
    delete process.env.ICE_TRANSPORT_POLICY;
  });

  afterEach(() => {
    // Restore original env
    process.env = originalEnv;
  });

  it('returns TURN server when TURN_PUBLIC_URL is set', () => {
    process.env.TURN_PUBLIC_URL = 'turn:turn.example.com:3478';
    process.env.TURN_PUBLIC_USER = 'testuser';
    process.env.TURN_PUBLIC_PASS = 'testpass';

    const handler = iceServersHandler();
    const req = makeReq();
    const res = makeRes();

    handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.iceServers.length, 1);
    assert.strictEqual(body.iceServers[0].urls, 'turn:turn.example.com:3478');
    assert.strictEqual(body.iceServers[0].username, 'testuser');
    assert.strictEqual(body.iceServers[0].credential, 'testpass');
    assert.strictEqual(body.iceTransportPolicy, 'all');
  });

  it('returns TURN server with empty username/password when not provided', () => {
    process.env.TURN_PUBLIC_URL = 'turn:turn.example.com:3478';
    // TURN_PUBLIC_USER and TURN_PUBLIC_PASS not set

    const handler = iceServersHandler();
    const req = makeReq();
    const res = makeRes();

    handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.iceServers.length, 1);
    assert.strictEqual(body.iceServers[0].urls, 'turn:turn.example.com:3478');
    assert.strictEqual(body.iceServers[0].username, '');
    assert.strictEqual(body.iceServers[0].credential, '');
  });

  it('falls back to Google STUN when TURN_PUBLIC_URL not set', () => {
    // No TURN env vars set

    const handler = iceServersHandler();
    const req = makeReq();
    const res = makeRes();

    handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.iceServers.length, 1);
    assert.strictEqual(body.iceServers[0].urls, 'stun:stun.l.google.com:19302');
    assert.strictEqual(body.iceServers[0].username, undefined);
    assert.strictEqual(body.iceServers[0].credential, undefined);
    assert.strictEqual(body.iceTransportPolicy, 'all');
  });

  it('respects ICE_TRANSPORT_POLICY override (relay mode)', () => {
    process.env.TURN_PUBLIC_URL = 'turn:turn.example.com:3478';
    process.env.ICE_TRANSPORT_POLICY = 'relay';

    const handler = iceServersHandler();
    const req = makeReq();
    const res = makeRes();

    handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.iceTransportPolicy, 'relay');
  });

  it('defaults ICE_TRANSPORT_POLICY to "all" when not set', () => {
    process.env.TURN_PUBLIC_URL = 'turn:turn.example.com:3478';
    // ICE_TRANSPORT_POLICY not set

    const handler = iceServersHandler();
    const req = makeReq();
    const res = makeRes();

    handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.iceTransportPolicy, 'all');
  });
});
