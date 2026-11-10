'use strict';
/**
 * POST /api/channels/:arn/viewer-sessions/revoke (src/api/channels/viewerSessions.js):
 * credentials, body validation, and the call through to ViewerRevocations.
 * Mounted on an express app the way index.js mounts it.
 *
 * Run: node --test test/api/channels/viewer-session-revoke.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const ADMIN = 'viewer-revoke-admin';
const OPS = 'viewer-revoke-ops';
process.env.ADMIN_TOKEN = ADMIN;
process.env.OPS_TOKEN = OPS;

const viewerSessionRevoke = require('../../../src/api/channels/viewerSessions');

const ARN = 'arn:local:ivs:channel/revoke-route';
const STREAM_KEY = 'sk_revoke_route';
const enc = encodeURIComponent;

let server;
let base;
const calls = [];
let revocationsAvailable = true;

const deps = {
  channelStore: {
    get: async (arn) => (arn === ARN ? { arn: ARN } : null),
    resolveByKey: async (k) => (k === STREAM_KEY ? { arn: ARN } : (k === 'sk_other' ? { arn: 'arn:other' } : null)),
  },
  viewerRevocations: {
    async revoke(arn, viewerId, { versionsLessThanOrEqualTo }) {
      if (!revocationsAvailable) return null;
      calls.push({ arn, viewerId, versionsLessThanOrEqualTo });
      return { maxVersion: Math.max(versionsLessThanOrEqualTo, 1), expiresAt: '2030-01-01T00:00:00.000Z' };
    },
  },
};

before(async () => {
  const app = express();
  app.post('/api/channels/:arn/viewer-sessions/revoke', ...viewerSessionRevoke(deps));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));

async function revoke(arn, token, body) {
  const res = await fetch(`${base}/api/channels/${enc(arn)}/viewer-sessions/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* not json */ }
  return { status: res.status, body: json };
}

describe('POST /api/channels/:arn/viewer-sessions/revoke', () => {
  it('the stream key revokes; the default version is 0 and the stored version is returned', async () => {
    calls.length = 0;
    const r = await revoke(ARN, STREAM_KEY, { viewerId: 'u1' });
    assert.equal(r.status, 200);
    assert.deepEqual(calls, [{ arn: ARN, viewerId: 'u1', versionsLessThanOrEqualTo: 0 }]);
    assert.deepEqual(r.body, {
      channelArn: ARN, viewerId: 'u1', viewerSessionVersionsLessThanOrEqualTo: 1, expiresAt: '2030-01-01T00:00:00.000Z',
    });
  });

  it('the admin and ops tokens revoke with an explicit version', async () => {
    calls.length = 0;
    assert.equal((await revoke(ARN, ADMIN, { viewerId: 'u2', viewerSessionVersionsLessThanOrEqualTo: 3 })).status, 200);
    assert.equal((await revoke(ARN, OPS, { viewerId: 'u3' })).status, 200);
    assert.deepEqual(calls.map((c) => [c.viewerId, c.versionsLessThanOrEqualTo]), [['u2', 3], ['u3', 0]]);
  });

  it('refuses a missing credential (401) and another channel\'s key or a stranger (403)', async () => {
    assert.equal((await revoke(ARN, null, { viewerId: 'u1' })).status, 401);
    assert.equal((await revoke(ARN, 'sk_other', { viewerId: 'u1' })).status, 403);
    assert.equal((await revoke(ARN, 'nonsense', { viewerId: 'u1' })).status, 403);
  });

  it('validates the body', async () => {
    for (const body of [
      {}, { viewerId: '' }, { viewerId: 5 }, { viewerId: 'x'.repeat(129) },
      { viewerId: 'u', viewerSessionVersionsLessThanOrEqualTo: -1 },
      { viewerId: 'u', viewerSessionVersionsLessThanOrEqualTo: 1.5 },
      { viewerId: 'u', extra: true }, [],
    ]) {
      const r = await revoke(ARN, STREAM_KEY, body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
  });

  it('404 for an unknown channel; 503 when the store is unavailable', async () => {
    assert.equal((await revoke('arn:missing', ADMIN, { viewerId: 'u1' })).status, 404);
    revocationsAvailable = false;
    try {
      assert.equal((await revoke(ARN, ADMIN, { viewerId: 'u1' })).status, 503);
    } finally {
      revocationsAvailable = true;
    }
  });
});
