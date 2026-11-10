'use strict';
/**
 * Promotion and demotion of a /api/sessions participant through publish
 * grant / revoke, against a throwaway real redis-server with the real
 * sessions and channels routers:
 *
 *   - refresh keeps the joined role and re-mints the join's attributes;
 *     asking for another role is a 409 (SEC-9)
 *   - after POST .../participants/:id/grant-publish the participant's
 *     refresh mints a publisher token (also when asked for one), and that
 *     token publishes
 *   - after revoke-publish refresh mints a subscriber token, asking for
 *     publisher is a 409, and the earlier publisher token cannot publish
 *   - the grant is recorded on the session participant, so it outlives the
 *     publish-control entry
 *   - join refuses attributes outside the token bounds
 *
 * Run: node --test test/api/sessions/session-publish-grant.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createClient } = require('redis');
const { findRedisServer, startRedis } = require('../../helpers/server-process');
const { makeWhipRig, OFFER } = require('../channels/whipRig');

const ADMIN = 'grant-admin';
const SERVICE = 'grant-service';
process.env.ADMIN_TOKEN = ADMIN;
process.env.LVS_SERVICE_TOKEN = SERVICE;
delete process.env.LVS_AUTH_BYPASS;
delete process.env.JWT_SECRET;
process.env.RATE_LIMIT_PROFILE = 'internal-test';

const sessionsRouter = require('../../../src/api/sessions/index');
const channelsRouter = require('../../../src/api/channels/index');
const ChannelStore = require('../../../src/services/channelStore');
const SessionStore = require('../../../src/services/sessionStore');
const StreamEventsHub = require('../../../src/ws/streamEvents');
const { ParticipantStore, ParticipantTracker } = require('../../../src/services/participantStore');
const { PublishControl, keys: ckeys } = require('../../../src/services/publishControl');
const PublishControlWatcher = require('../../../src/workers/publishControlWatcher');
const { deriveMemberId } = require('../../../src/auth/memberId');

const haveRedis = Boolean(findRedisServer());
const enc = encodeURIComponent;
const claimsOf = (tok) => JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8'));

let redisProc;
let client;
let server;
let base;
let rig;
let watcher;

before(async () => {
  if (!haveRedis) return;
  redisProc = await startRedis();
  client = createClient({ url: redisProc.url });
  await client.connect();
  const mesh = { client, connected: true };
  rig = makeWhipRig();
  const deps = {
    nodeId: 'pod-a',
    redisMesh: mesh,
    channelRedis: mesh,
    channelStore: new ChannelStore({ redisMesh: mesh }),
    sessionStore: new SessionStore({ redisMesh: mesh }),
    roomManager: rig.roomManager,
    transportManager: rig.transportManager,
    quotaEnforcer: {
      async checkConcurrentStreams() { return { allowed: true }; },
      async incrementStreams() {},
      async decrementStreams() {},
    },
    streamEventsHub: new StreamEventsHub(),
    metricsManager: {},
  };
  deps.publishControl = new PublishControl({ redisMesh: mesh, nodeId: 'pod-a' });
  deps.publishControlWatcher = new PublishControlWatcher({ publishControl: deps.publishControl, transportManager: rig.transportManager });
  deps.publishControlWatcher.start();
  watcher = deps.publishControlWatcher;
  deps.participants = new ParticipantTracker({ store: new ParticipantStore({ getClient: () => client }), deps, heartbeatMs: 0 });
  const app = express();
  app.use('/api/sessions', sessionsRouter(deps));
  app.use('/api/channels', channelsRouter(deps));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (client) await client.quit().catch(() => {});
  if (redisProc) await redisProc.stop();
});

async function post(path, body, token = SERVICE) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return { status: res.status, body: await res.json() };
}

async function whip(arn, token) {
  const res = await fetch(`${base}/api/channels/${enc(arn)}/whip?memberId=${enc(claimsOf(token).mid)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/sdp', authorization: `Bearer ${token}` },
    body: OFFER,
  });
  await res.text();
  return res.status;
}

describe('session participant promotion through publish grant', { skip: !haveRedis && 'redis-server not on PATH' }, () => {
  it('grant promotes through refresh, revoke demotes, and the earlier publisher token stops publishing', async () => {
    const created = await post('/api/sessions', { creatorId: 'host-1', lobbyName: `grant-${Date.now()}` });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const arn = created.body.channelArn;
    const sid = enc(arn);

    const joined = await post(`/api/sessions/${sid}/join`, { userId: 'nia', displayName: 'Nia', attributes: { seat: 'audience' } });
    assert.equal(joined.status, 200, JSON.stringify(joined.body));
    assert.equal(joined.body.role, 'subscriber');
    assert.deepEqual(joined.body.attributes, { seat: 'audience' });
    assert.deepEqual(claimsOf(joined.body.token).attributes, { seat: 'audience' });
    const pid = joined.body.participantId;

    // Refresh: joined role, attributes re-minted; another role is a 409.
    let r = await post(`/api/sessions/${sid}/refresh-token`, { participantId: pid });
    assert.equal(r.status, 200);
    assert.equal(r.body.role, 'subscriber');
    assert.deepEqual(claimsOf(r.body.token).attributes, { seat: 'audience' });
    r = await post(`/api/sessions/${sid}/refresh-token`, { participantId: pid, role: 'publisher' });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /grant-publish/);

    // Promote.
    const g = await post(`/api/channels/${sid}/participants/${enc(pid)}/grant-publish`, { reason: 'invited on stage' });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    assert.equal(g.body.changed, true);
    assert.equal(g.body.participant, null, 'never connected: no participant record yet');
    r = await post(`/api/sessions/${sid}/refresh-token`, { participantId: pid, role: 'publisher' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.role, 'publisher');
    const pubToken = r.body.token;
    assert.equal(claimsOf(pubToken).role, 'publisher');
    assert.deepEqual(claimsOf(pubToken).attributes, { seat: 'audience' });
    assert.equal(await whip(arn, pubToken), 201);

    // The grant is recorded on the session participant too: it holds after
    // the publish-control entry is gone (expired).
    const ids = [pid, 'nia', deriveMemberId(arn, 'nia')];
    await client.del(ids.map((id) => ckeys.idKey(arn, id)));
    r = await post(`/api/sessions/${sid}/refresh-token`, { participantId: pid });
    assert.equal(r.body.role, 'publisher');

    // Demote.
    const rv = await post(`/api/channels/${sid}/participants/${enc(pid)}/revoke-publish`, {});
    assert.equal(rv.status, 200, JSON.stringify(rv.body));
    // The WHIP made a participant record; its only connection was that
    // publish, which the revocation closed before the answer.
    assert.equal(rv.body.participant.participantId, pid);
    assert.equal(rv.body.participant.publishRevoked, true);
    assert.equal(rv.body.participant.state, 'DISCONNECTED');
    assert.deepEqual(rv.body.participant.publishing, []);
    await watcher.idle();
    assert.equal([...rig.transportManager.transports.values()].filter((e) => e.type === 'producer').length, 0);
    r = await post(`/api/sessions/${sid}/refresh-token`, { participantId: pid });
    assert.equal(r.body.role, 'subscriber');
    r = await post(`/api/sessions/${sid}/refresh-token`, { participantId: pid, role: 'publisher' });
    assert.equal(r.status, 409);
    assert.equal(await whip(arn, pubToken), 403, 'the earlier publisher token cannot publish');
  });

  it('join refuses attributes outside the token bounds', async () => {
    const created = await post('/api/sessions', { creatorId: 'host-2', lobbyName: `grant-b-${Date.now()}` });
    const sid = enc(created.body.channelArn);
    for (const attributes of [{ big: 'x'.repeat(1100) }, { n: 1 }, ['a']]) {
      const r = await post(`/api/sessions/${sid}/join`, { userId: 'olu', attributes });
      assert.equal(r.status, 400, JSON.stringify(attributes));
    }
  });
});
