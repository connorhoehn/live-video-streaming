'use strict';
/**
 * Call channels are PRIVATE, so knowing a call's arn is not enough to watch it.
 *
 * Before: POST /api/sessions created STANDARD channels, and WHEP / HLS on a
 * STANDARD channel need no credential (the IVS public-channel model), so the
 * arn alone started a WHEP subscription to a private call.
 *
 * Now sessions default to PRIVATE (pass `type: 'STANDARD'` for a public
 * broadcast) and WHEP/HLS on a private channel take any credential for the
 * arn: a participant token (what lvs-client sends), the stream key, the admin
 * token or a playback token.
 *
 * Run: node --test test/api/sessions/session-channels-private.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const SERVICE = 'session-private-service-token';
const ADMIN = 'session-private-admin';
process.env.LVS_SERVICE_TOKEN = SERVICE;
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.LVS_AUTH_BYPASS;
delete process.env.OPS_TOKEN;

const { sign } = require('../../../src/auth/participantTokens');
const { generatePlaybackToken } = require('../../../src/auth/playbackAuth');
const apiRouter = require('../../../src/handlers/api/index');

const channels = new Map();
let seq = 0;
const channelStore = {
  async create({ name, type }) {
    seq += 1;
    const arn = `arn:aws:ivs:us-east-1:000000000000:channel/call-${seq}`;
    const ch = { arn, name, type: type || 'STANDARD', createdAt: new Date().toISOString() };
    channels.set(arn, ch);
    return ch;
  },
  async get(arn) { return channels.get(arn) || null; },
  async resolveByKey() { return null; },
  async delete(arn) { return channels.delete(arn); },
};

let server;
let base;

before(async () => {
  const app = express();
  app.use('/api', apiRouter({
    channelStore,
    roomManager: { getRoom: () => null },
    transportManager: { transports: new Map() },
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

async function createSession(body) {
  const res = await fetch(`${base}/api/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${SERVICE}` },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 201);
  return res.json();
}

async function whep(arn, token) {
  const headers = { 'content-type': 'application/sdp' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}/api/channels/${encodeURIComponent(arn)}/whep`, {
    method: 'POST', headers, body: 'v=0\r\n',
  });
  return res.status;
}

describe('session channels are private', () => {
  it('a session creates a PRIVATE channel by default', async () => {
    const s = await createSession({ creatorId: 'alice', lobbyName: 'call-1' });
    assert.equal(channels.get(s.channelArn).type, 'PRIVATE');
  });

  it('an arn alone cannot start WHEP on a call channel', async () => {
    const s = await createSession({ creatorId: 'alice', lobbyName: 'call-2' });
    const status = await whep(s.channelArn);
    assert.ok(status === 401 || status === 403, `got ${status}`);
  });

  it('a token for another channel cannot either', async () => {
    const a = await createSession({ creatorId: 'alice', lobbyName: 'call-3' });
    const b = await createSession({ creatorId: 'bob', lobbyName: 'call-4' });
    const tok = sign({ arn: b.channelArn, role: 'publisher', participantId: 'bob' });
    assert.equal(await whep(a.channelArn, tok), 403);
  });

  it("a participant's own token gets past auth (lvs-client sends it)", async () => {
    const s = await createSession({ creatorId: 'alice', lobbyName: 'call-5' });
    const tok = sign({ arn: s.channelArn, role: 'publisher', participantId: 'alice' });
    const status = await whep(s.channelArn, tok);
    assert.ok(status !== 401 && status !== 403, `got ${status}`);
  });

  it('a playback token for the channel gets past auth', async () => {
    const s = await createSession({ creatorId: 'alice', lobbyName: 'call-6' });
    const status = await whep(s.channelArn, generatePlaybackToken(s.channelArn));
    assert.ok(status !== 401 && status !== 403, `got ${status}`);
  });

  it('HLS on a call channel needs a credential too', async () => {
    const s = await createSession({ creatorId: 'alice', lobbyName: 'call-7' });
    const res = await fetch(`${base}/api/channels/${encodeURIComponent(s.channelArn)}/hls/playlist.m3u8`);
    assert.ok(res.status === 401 || res.status === 403, `got ${res.status}`);
  });

  it('a broadcast can still opt into a STANDARD channel', async () => {
    const s = await createSession({ creatorId: 'alice', lobbyName: 'stage-1', type: 'STANDARD' });
    assert.equal(channels.get(s.channelArn).type, 'STANDARD');
  });
});
