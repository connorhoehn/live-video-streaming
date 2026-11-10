'use strict';
/**
 * WHIP publisher identity and kicks (SEC-6).
 *
 * A participant JWT fixes who the publisher is: `?memberId=` /
 * `?participantId=` may only repeat the token's own id (or its `:screen`
 * sub-publisher). The denylist is checked against every identity the token
 * carries (mid, participantId, sub), so a kicked user cannot return under a
 * new participantId with a fresh token. Stream-key and admin callers still
 * choose the id.
 *
 * Before: the id came straight from the query, so a guest could publish as
 * the host (and the supersede logic then closed the host's publisher), and
 * the denylist only tested that caller-chosen value.
 *
 * Run: node --test test/api/channels/whip-token-identity.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { makeWhipRig, OFFER } = require('./whipRig');

const ADMIN = 'whip-identity-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
delete process.env.JWT_SECRET;
// The production WHIP limiter allows 10 cold publishes a minute per caller.
process.env.RATE_LIMIT_PROFILE = 'internal-test';

const { sign, TOKEN_ISSUER } = require('../../../src/auth/participantTokens');
const { activeKey } = require('../../../src/auth/keys');
const { deriveMemberId } = require('../../../src/auth/memberId');
const apiRouter = require('../../../src/handlers/api/index');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/whip-identity';
const STREAM_KEY = 'sk_whip_identity_owner';
const enc = encodeURIComponent;

// In-memory stand-in for src/services/denyList.js (same key: arn + id).
const denied = new Set();
const denyList = {
  connected: true,
  async isDenied(arn, id) { return denied.has(`${arn}|${id}`); },
};

const rig = makeWhipRig(ARN);
let server;
let base;

before(async () => {
  const app = express();
  app.use('/api', apiRouter({
    channelStore: {
      get: async (arn) => (arn === ARN ? { arn: ARN } : null),
      resolveByKey: async (key) => (key === STREAM_KEY ? { arn: ARN } : null),
    },
    roomManager: rig.roomManager,
    transportManager: rig.transportManager,
    denyList,
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => { rig.reset(); denied.clear(); });

async function publish(token, query = {}) {
  const qs = new URLSearchParams(query).toString();
  const res = await fetch(`${base}/api/channels/${enc(ARN)}/whip${qs ? `?${qs}` : ''}`, {
    method: 'POST',
    headers: { 'content-type': 'application/sdp', authorization: `Bearer ${token}` },
    body: OFFER,
  });
  const body = await res.text();
  const transportId = res.status === 201 ? res.headers.get('location').split('/').pop() : null;
  const entry = transportId ? rig.transportManager.transports.get(transportId) : null;
  return { status: res.status, body, transportId, participantId: entry && entry.participantId, entry };
}

const pub = (participantId) => sign({ arn: ARN, role: 'publisher', participantId });
// Shape minted by POST /api/sessions/:id/participants: per-call participantId
// plus the stable sub/mid of the user.
const sessionToken = (userId, callSuffix) => sign({
  arn: ARN, role: 'publisher', userId, participantId: `${userId}-${callSuffix}`,
});

describe('a participant token fixes the publisher identity', () => {
  it("a guest cannot publish under the host's id, and the host's publisher survives", async () => {
    const host = await publish(pub('host'), { participantId: 'host' });
    assert.equal(host.status, 201);
    const guest = await publish(pub('guest'), { participantId: 'host' });
    assert.equal(guest.status, 403, guest.body);
    assert.equal(host.entry.transport.closed, false, 'host transport not superseded');
    assert.ok(rig.transportManager.transports.has(host.transportId));
  });

  it('memberId alias cannot name another identity either', async () => {
    assert.equal((await publish(pub('guest'), { memberId: 'host' })).status, 403);
    assert.equal((await publish(pub('guest'), { memberId: 'host', participantId: 'guest' })).status, 403);
  });

  it('the token participantId is accepted as given, and is the default with no query id', async () => {
    assert.equal((await publish(pub('seat-a'), { participantId: 'seat-a' })).participantId, 'seat-a');
    rig.reset();
    assert.equal((await publish(pub('seat-a'))).participantId, 'seat-a');
  });

  it('the screen-share sub-publisher is the only suffix allowed', async () => {
    const screen = await publish(pub('seat-a'), { participantId: 'seat-a:screen' });
    assert.equal(screen.status, 201);
    assert.equal(screen.participantId, 'seat-a:screen');
    for (const id of ['seat-a:camera', 'seat-a:screen:screen', 'seat-ab', 'host:screen']) {
      assert.equal((await publish(pub('seat-a'), { participantId: id })).status, 403, id);
    }
  });

  it('a session token publishes under its memberId or its participantId (lvs-client sends both)', async () => {
    const tok = sessionToken('user-1', 'k1');
    const mid = deriveMemberId(ARN, 'user-1');
    const both = await publish(tok, { participantId: 'user-1-k1', memberId: mid });
    assert.equal(both.status, 201, both.body);
    assert.equal(both.participantId, mid);
    rig.reset();
    assert.equal((await publish(tok, { participantId: `${mid}:screen` })).participantId, `${mid}:screen`);
    rig.reset();
    assert.equal((await publish(tok, { participantId: 'user-1-k1' })).participantId, 'user-1-k1');
    // sub is the app user id, not a media id.
    assert.equal((await publish(tok, { participantId: 'user-1' })).status, 403);
  });

  it('a token with no participant identity is refused', async () => {
    const key = activeKey();
    const bare = jwt.sign({ arn: ARN, role: 'publisher', aud: 'stage', iss: TOKEN_ISSUER }, key.privateKey,
      { algorithm: 'RS256', expiresIn: 60, keyid: key.kid });
    const res = await publish(bare, { participantId: 'anyone' });
    assert.equal(res.status, 403, res.body);
    assert.match(res.body, /no participant identity/);
  });

  it('the stream key and the admin token still choose the id', async () => {
    assert.equal((await publish(STREAM_KEY, { participantId: 'obs-encoder' })).participantId, 'obs-encoder');
    assert.equal((await publish(ADMIN, { memberId: 'operator-feed' })).participantId, 'operator-feed');
    const fallback = await publish(STREAM_KEY);
    assert.match(fallback.participantId, /^whip-\d+$/);
  });

  it('the verified token identities are stamped on the publisher transport', async () => {
    const tok = sessionToken('user-1', 'k1');
    const res = await publish(tok, { memberId: deriveMemberId(ARN, 'user-1') });
    assert.deepEqual(res.entry.tokenIdentities, [deriveMemberId(ARN, 'user-1'), 'user-1-k1', 'user-1']);
    rig.reset();
    assert.equal((await publish(STREAM_KEY, { participantId: 'x' })).entry.tokenIdentities, undefined);
  });
});

describe('a kick sticks across re-minted tokens', () => {
  it('a denylisted per-call participantId does not let the same user back with a new token', async () => {
    const mid = deriveMemberId(ARN, 'user-1');
    denied.add(`${ARN}|${mid}`);
    const fresh = sessionToken('user-1', 'k2');
    assert.equal((await publish(fresh, { participantId: 'user-1-k2' })).status, 403);
    assert.equal((await publish(fresh)).status, 403);
  });

  it('a denylisted user id (sub) refuses every token for that user', async () => {
    denied.add(`${ARN}|user-1`);
    assert.equal((await publish(sessionToken('user-1', 'k3'))).status, 403);
    assert.equal((await publish(sessionToken('user-2', 'k3'))).status, 201);
  });

  it('kicking the person also refuses their screen-share publish', async () => {
    denied.add(`${ARN}|seat-a`);
    assert.equal((await publish(pub('seat-a'), { participantId: 'seat-a:screen' })).status, 403);
  });

  it('a kick in another channel does not apply here', async () => {
    denied.add('arn:other|seat-a');
    assert.equal((await publish(pub('seat-a'))).status, 201);
  });

  it('stream-key publishes are still checked against the id they use', async () => {
    denied.add(`${ARN}|obs-encoder`);
    assert.equal((await publish(STREAM_KEY, { participantId: 'obs-encoder' })).status, 403);
    assert.equal((await publish(STREAM_KEY, { participantId: 'obs-encoder:screen' })).status, 403);
  });
});
