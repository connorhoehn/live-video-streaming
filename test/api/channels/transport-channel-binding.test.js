'use strict';
/**
 * WHIP/WHEP resource URLs only act on a transport that belongs to :arn, and
 * WHEP needs a credential by default.
 *
 * Before: WHEP PATCH / layers / DELETE and WHIP DELETE looked the transport
 * up by id alone, so a credential for channel A (or, with
 * WHEP_REQUIRE_AUTH off — the old default — no credential) could tear down
 * or re-ICE a transport in channel B. WHEP on a STANDARD channel needed no
 * credential at all.
 *
 * Run: node --test test/api/channels/transport-channel-binding.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const ADMIN = 'transport-binding-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
delete process.env.WHEP_REQUIRE_AUTH;
delete require.cache[require.resolve('../../../src/config/flags')];

const { sign } = require('../../../src/auth/participantTokens');
const apiRouter = require('../../../src/handlers/api/index');

const A = 'arn:aws:ivs:us-east-1:000000000000:channel/bind-a';
const B = 'arn:aws:ivs:us-east-1:000000000000:channel/bind-b';
const enc = encodeURIComponent;

let closed = [];
function transport(id, roomId, type) {
  return {
    roomId,
    type,
    participantId: null,
    transport: {
      id,
      close() { closed.push(id); },
      appData: { consumers: new Map() },
      restartIce: async () => ({ usernameFragment: 'u', password: 'p' }),
    },
  };
}

const transports = new Map([
  ['cons-b', transport('cons-b', B, 'consumer')],
  ['prod-b', transport('prod-b', B, 'producer')],
]);

let server;
let base;

before(async () => {
  const app = express();
  app.use('/api', apiRouter({
    channelStore: {
      get: async (arn) => ({ arn, type: 'STANDARD' }),
      resolveByKey: async () => null,
    },
    roomManager: { getRoom: () => null, leaveRoom: async () => {} },
    transportManager: { transports, getProducer: () => null, getTransport: (id) => transports.get(id) },
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

async function call(method, path, { token, body, type = 'application/json' } = {}) {
  const headers = { 'content-type': type };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + path, { method, headers, body });
  return res.status;
}

describe('a resource URL for channel A cannot reach a transport in channel B', () => {
  const pubA = () => sign({ arn: A, role: 'publisher', participantId: 'pa' });

  it('WHEP DELETE', async () => {
    assert.equal(await call('DELETE', `/api/channels/${enc(A)}/whep/cons-b`, { token: pubA() }), 404);
    assert.deepEqual(closed, []);
  });

  it('WHEP PATCH', async () => {
    const status = await call('PATCH', `/api/channels/${enc(A)}/whep/cons-b`, {
      token: pubA(), type: 'application/trickle-ice-sdpfrag', body: 'a=ice-ufrag:x\r\na=ice-pwd:y\r\n',
    });
    assert.equal(status, 404);
  });

  it('WHEP layers', async () => {
    assert.equal(await call('POST', `/api/channels/${enc(A)}/whep/cons-b/layers`, { token: pubA(), body: '{"spatialLayer":0}' }), 404);
  });

  it('WHIP DELETE', async () => {
    assert.equal(await call('DELETE', `/api/channels/${enc(A)}/whip/prod-b`, { token: pubA() }), 404);
    assert.deepEqual(closed, []);
    assert.ok(transports.has('prod-b'));
  });

  it('even the admin token is held to the URL channel', async () => {
    assert.equal(await call('DELETE', `/api/channels/${enc(A)}/whip/prod-b`, { token: ADMIN }), 404);
    assert.equal(await call('DELETE', `/api/channels/${enc(A)}/whep/cons-b`, { token: ADMIN }), 404);
    assert.deepEqual(closed, []);
  });

  it('the right channel still works', async () => {
    const pubB = sign({ arn: B, role: 'publisher', participantId: 'pb' });
    assert.equal(await call('DELETE', `/api/channels/${enc(B)}/whep/cons-b`, { token: pubB }), 204);
  });
});

describe('WHEP_REQUIRE_AUTH defaults to true', () => {
  it('the flag is on when unset', () => {
    assert.equal(require('../../../src/config/flags').WHEP_REQUIRE_AUTH, true);
  });

  it('WHEP POST with no credential is refused even on a STANDARD channel', async () => {
    assert.equal(await call('POST', `/api/channels/${enc(A)}/whep`, { type: 'application/sdp', body: 'v=0\r\n' }), 401);
  });

  it('WHEP DELETE with no credential is refused', async () => {
    assert.equal(await call('DELETE', `/api/channels/${enc(B)}/whep/cons-b`), 401);
  });

  it("a publisher's token is enough to watch (hangout peers hold publisher tokens)", async () => {
    const pubA = sign({ arn: A, role: 'publisher', participantId: 'pa' });
    const status = await call('POST', `/api/channels/${enc(A)}/whep`, { token: pubA, type: 'application/sdp', body: 'v=0\r\n' });
    assert.ok(status !== 401 && status !== 403, `got ${status}`);
  });
});
