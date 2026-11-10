'use strict';
/**
 * Participant resource (IVS ListParticipants / GetParticipant) and publish
 * revoke / grant, on two pods sharing a throwaway real redis-server and one
 * cluster pub/sub bus, each running the real channels router over the inert
 * WHIP media rig (./whipRig.js), the real stage WebSocket server, and the
 * real participant tracker, publish-control store and watcher.
 *
 *   - a participant publishing on pod A is listed by pod B: connected,
 *     published, its tracks (camera / screen, mute state from
 *     producer.state-changed), the token's identity and attributes, and the
 *     client information of the join request
 *   - a stage socket alone makes a participant (no media needed); closing it
 *     leaves the participant listed as DISCONNECTED with a disconnectTime
 *   - a WHEP viewer transport counts, keyed by the token's participantId
 *   - a pod that dies stops counting: its participants read DISCONNECTED
 *   - filters (state, user, published), pagination, the 1000-cap and the
 *     channel-delete purge
 *   - auth: admin / service token / stream key get the full view; a
 *     participant token of the channel gets the reduced view and may not
 *     revoke; other credentials 403; none 401
 *   - revoke on pod B closes the publisher transports on pod A, leaves the
 *     viewer transport and the stage socket up, and refuses WHIP with the
 *     same token and with a re-minted token for the same user, on either
 *     pod and on a freshly started pod (the store survives a restart)
 *   - grant lets the participant publish again; both emit stage frames and
 *     webhooks, once per change
 *
 * Run: node --test test/api/channels/participants.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const express = require('express');
const WebSocket = require('ws');
const { createClient } = require('redis');
const { findRedisServer, startRedis } = require('../../helpers/server-process');
const { makeWhipRig, OFFER } = require('./whipRig');

const ADMIN = 'participants-admin';
const SERVICE = 'participants-service';
process.env.ADMIN_TOKEN = ADMIN;
process.env.LVS_SERVICE_TOKEN = SERVICE;
delete process.env.OPS_TOKEN;
delete process.env.JWT_SECRET;
delete process.env.LVS_PICKOFF_SECRET;
delete process.env.INSECURE_DEV_MODE;
process.env.RATE_LIMIT_PROFILE = 'internal-test';

const channelsRouter = require('../../../src/api/channels/index');
const stageWsServer = require('../../../src/ws/stageWsServer');
const { sign } = require('../../../src/auth/participantTokens');
const { deriveMemberId } = require('../../../src/auth/memberId');
const ChannelStore = require('../../../src/services/channelStore');
const StreamEventsHub = require('../../../src/ws/streamEvents');
const { ParticipantStore, ParticipantTracker, keys: pkeys } = require('../../../src/services/participantStore');
const { PublishControl, keys: ckeys } = require('../../../src/services/publishControl');
const PublishControlWatcher = require('../../../src/workers/publishControlWatcher');
const { generatePlaybackToken } = require('../../../src/auth/playbackAuth');

const haveRedis = Boolean(findRedisServer());
const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CHROME_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const FIREFOX_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';

// The cluster pub/sub both pods share (dcore pubsub stand-in: async delivery
// to every subscriber, including the publisher's own, which filters itself).
const bus = new Map();
const pubsub = {
  subscribe(topic, fn) {
    if (!bus.has(topic)) bus.set(topic, new Set());
    bus.get(topic).add(fn);
    return `${topic}:${bus.get(topic).size}`;
  },
  publish(topic, payload) {
    for (const fn of bus.get(topic) || []) setImmediate(() => fn(topic, JSON.parse(JSON.stringify(payload))));
    return Promise.resolve();
  },
};

let redisProc;
const pods = {};
let viewerSerial = 0;

function makePod(nodeId, client) {
  const rig = makeWhipRig();
  const mesh = { client, connected: true };
  const transportEvents = new EventEmitter();
  const webhooks = [];
  const frames = [];
  const deps = {
    nodeId,
    redisMesh: mesh,
    channelRedis: mesh,
    channelStore: new ChannelStore({ redisMesh: mesh }),
    roomManager: rig.roomManager,
    transportManager: rig.transportManager,
    quotaEnforcer: {
      async checkConcurrentStreams() { return { allowed: true }; },
      async incrementStreams() {},
      async decrementStreams() {},
    },
    streamEventsHub: new StreamEventsHub(),
    webhookDispatcher: { async emit(arn, type, data) { webhooks.push({ arn, type, data }); } },
    metricsManager: {},
  };
  deps.streamEventsHub.subscribeAll({ _isInternal: true, emit: (_n, msg) => frames.push(msg) });
  deps.publishControl = new PublishControl({ redisMesh: mesh, nodeId, clusterAdapter: { pubsub } });
  deps.publishControlWatcher = new PublishControlWatcher({
    publishControl: deps.publishControl, transportManager: rig.transportManager,
  });
  deps.publishControlWatcher.start();
  deps.participants = new ParticipantTracker({
    store: new ParticipantStore({ getClient: () => client }), deps, heartbeatMs: 200,
  });
  // WHEP viewer transports share the rig's transport map, so the watcher
  // sees them next to the publisher transports; TransportManager's
  // transportCreated event comes from this emitter.
  deps.participants.observeTransports({
    on: transportEvents.on.bind(transportEvents),
    transports: rig.transportManager.transports,
  });
  const app = express();
  app.use('/api/channels', channelsRouter(deps));
  return { nodeId, rig, deps, app, client, transportEvents, webhooks, frames, tracker: deps.participants };
}

async function listen(pod) {
  pod.server = http.createServer(pod.app);
  pod.wss = stageWsServer.attach(pod.server, {
    streamEventsHub: pod.deps.streamEventsHub,
    roomManager: pod.deps.roomManager,
    transportManager: pod.deps.transportManager,
    nodeId: pod.nodeId,
  });
  pod.tracker.attachStageSockets(pod.wss);
  await new Promise((r) => pod.server.listen(0, '127.0.0.1', r));
  pod.base = `http://127.0.0.1:${pod.server.address().port}`;
}

async function startPod(nodeId) {
  const client = createClient({ url: redisProc.url });
  await client.connect();
  const pod = makePod(nodeId, client);
  await listen(pod);
  pods[nodeId] = pod;
  return pod;
}

async function stopPod(pod) {
  pod.tracker.stop();
  pod.deps.publishControlWatcher.stop();
  for (const ws of pod.wss.clients) ws.terminate();
  pod.wss.close();
  await new Promise((r) => pod.server.close(r));
  await pod.client.quit().catch(() => {});
}

before(async () => {
  if (!haveRedis) return;
  redisProc = await startRedis();
  await startPod('pod-a');
  await startPod('pod-b');
});

after(async () => {
  for (const pod of Object.values(pods)) await stopPod(pod);
  if (redisProc) await redisProc.stop();
});

async function call(pod, method, path, { token = ADMIN, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(pod.base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (_) { parsed = text; }
  return { status: res.status, body: parsed, headers: res.headers };
}

async function newChannel() {
  return pods['pod-a'].deps.channelStore.create({ name: `pt-${Math.random().toString(36).slice(2, 8)}` });
}

const pPath = (ch, rest = '') => `/api/channels/${enc(ch.arn)}/participants${rest}`;

/** WHIP with a token or a stream key; returns { status, transportId, body }. */
async function whip(pod, ch, { token, query = '', ua = CHROME_MAC, sdk } = {}) {
  const headers = { 'content-type': 'application/sdp', authorization: `Bearer ${token || ch.streamKey}`, 'user-agent': ua };
  if (sdk) headers['x-lvs-sdk-version'] = sdk;
  const res = await fetch(`${pod.base}/api/channels/${enc(ch.arn)}/whip${query}`, { method: 'POST', headers, body: OFFER });
  const text = await res.text();
  return { status: res.status, body: text, transportId: res.status === 201 ? res.headers.get('location').split('/').pop() : null };
}

/** A stage socket subscribed with `token`; resolves once `subscribed` arrives. */
function stageSocket(pod, ch, token, { participantId, sdkVersion } = {}) {
  const q = sdkVersion ? `?sdkVersion=${enc(sdkVersion)}` : '';
  const ws = new WebSocket(`${pod.base.replace('http', 'ws')}/api/channels/${enc(ch.arn)}/ws${q}`, {
    headers: { 'user-agent': FIREFOX_WIN },
  });
  return new Promise((resolve, reject) => {
    ws.once('error', reject);
    ws.once('open', () => ws.send(JSON.stringify({ type: 'subscribe-channel', channelArn: ch.arn, token, participantId })));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'subscribed') resolve(ws);
    });
  });
}

/** A WHEP viewer transport as whep.js creates one: announced, then stamped with the token's identities. */
function viewerTransport(pod, ch, token) {
  const id = `viewer-${++viewerSerial}`;
  const observer = new EventEmitter();
  const transport = {
    id, observer, closed: false,
    close() { if (!this.closed) { this.closed = true; observer.emit('close'); } },
  };
  const ids = [];
  for (const v of [token.mid, token.participantId, token.sub]) if (v && !ids.includes(v)) ids.push(v);
  pod.rig.transportManager.transports.set(id, { transport, type: 'consumer', roomId: ch.arn, participantId: ids[0] });
  observer.once('close', () => pod.rig.transportManager.transports.delete(id));
  pod.transportEvents.emit('transportCreated', { transportId: id, type: 'consumer', roomId: ch.arn, participantId: ids[0] });
  pod.rig.transportManager.transports.get(id).tokenIdentities = ids;
  return transport;
}

async function settle(ch) {
  await sleep(20);
  for (const pod of Object.values(pods)) await pod.tracker.flush(ch.arn);
}

async function list(pod, ch, query = '', opts) {
  const r = await call(pod, 'GET', pPath(ch, query), opts);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

/** A /api/sessions-shaped token: user id, memberId, per-join participantId. */
function sessionToken(ch, userId, joinId, { role = 'publisher', attributes, displayName } = {}) {
  return sign({ arn: ch.arn, role, userId, participantId: joinId, displayName, attributes });
}
const claimsOf = (tok) => JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8'));

describe('participants', { skip: !haveRedis && 'redis-server not on PATH' }, () => {
  const A = () => pods['pod-a'];
  const B = () => pods['pod-b'];

  beforeEach(() => {
    A().rig.reset();
    B().rig.reset();
    for (const pod of Object.values(pods)) { pod.webhooks.length = 0; pod.frames.length = 0; }
  });

  it('a participant publishing on pod A is listed by pod B with its identity, attributes, tracks and client', async () => {
    const ch = await newChannel();
    const tok = sessionToken(ch, 'dana', 'dana-j1', { displayName: 'Dana', attributes: { seat: 'guest', avatar: 'https://x/d.png' } });
    const mid = deriveMemberId(ch.arn, 'dana');
    const r = await whip(A(), ch, { token: tok, query: `?memberId=${mid}`, sdk: 'lvs-client/0.6.0' });
    assert.equal(r.status, 201, r.body);
    // The token's attributes ride producer.added.
    const added = A().frames.filter((f) => f.type === 'producer.added');
    assert.equal(added.length, 2);
    assert.deepEqual(added[0].data.attributes, { seat: 'guest', avatar: 'https://x/d.png' });
    // And sit on the room's producer records, for snapshot / replay readers.
    assert.deepEqual(A().rig.roomManager.getRoomProducers(ch.arn).map((x) => x.attributes),
      [{ seat: 'guest', avatar: 'https://x/d.png' }, { seat: 'guest', avatar: 'https://x/d.png' }]);
    await settle(ch);

    const all = await list(B(), ch);
    assert.equal(all.length, 1);
    const p = all[0];
    assert.equal(p.participantId, 'dana-j1', 'keyed by the token participantId, not the memberId WHIP published under');
    assert.equal(p.channelArn, ch.arn);
    assert.equal(p.userId, 'dana');
    assert.equal(p.memberId, mid);
    assert.equal(p.displayName, 'Dana');
    assert.deepEqual(p.attributes, { seat: 'guest', avatar: 'https://x/d.png' });
    assert.equal(p.state, 'CONNECTED');
    assert.equal(p.published, true);
    assert.deepEqual(p.publishing.map((t) => [t.kind, t.source, t.muted]).sort(), [['audio', 'camera', false], ['video', 'camera', false]]);
    assert.equal(p.role, 'publisher');
    assert.deepEqual(p.capabilities, ['PUBLISH', 'SUBSCRIBE']);
    assert.ok(p.firstJoinTime);
    assert.equal(p.disconnectTime, null);
    assert.equal(p.publishRevoked, false);
    assert.equal(p.publishPermission, null);
    assert.equal(p.credential, 'participantToken');
    assert.deepEqual(p.connections, { stageSocket: 0, whip: 1, whep: 0 });
    assert.deepEqual([...p.identities].sort(), [mid, 'dana', 'dana-j1'].sort());
    assert.equal(p.browserName, 'Chrome');
    assert.equal(p.browserVersion, '131.0.0.0');
    assert.equal(p.osName, 'macOS');
    assert.equal(p.osVersion, '10.15.7');
    assert.equal(p.sdkVersion, 'lvs-client/0.6.0');

    // GetParticipant on either pod.
    const one = await call(A(), 'GET', pPath(ch, '/dana-j1'));
    assert.equal(one.status, 200);
    assert.deepEqual(one.body, p);
    assert.equal((await call(B(), 'GET', pPath(ch, '/nobody'))).status, 404);

    // A screen share is the same participant, with a screen track.
    const scr = await whip(A(), ch, { token: tok, query: `?memberId=${enc(`${mid}:screen`)}` });
    assert.equal(scr.status, 201, scr.body);
    await settle(ch);
    const withScreen = (await list(B(), ch))[0];
    assert.equal(withScreen.publishing.filter((t) => t.source === 'screen').length, 2);
    assert.equal(withScreen.connections.whip, 2);

    // Mute state follows producer.state-changed for the pod's own producers.
    const video = added.find((f) => f.data.kind === 'video').data.producerId;
    A().deps.streamEventsHub.emit(ch.arn, 'producer.state-changed', { producerId: video, participantId: mid, kind: 'video', state: { muted: true } });
    await settle(ch);
    const muted = (await call(B(), 'GET', pPath(ch, '/dana-j1'))).body.publishing.find((t) => t.producerId === video);
    assert.equal(muted.muted, true);

    // Unpublishing everything: still connected? No connection left → DISCONNECTED, still listed, still `published`.
    await A().rig.transportManager.closeTransport(r.transportId);
    await A().rig.transportManager.closeTransport(scr.transportId);
    await settle(ch);
    const gone = (await list(B(), ch))[0];
    assert.equal(gone.state, 'DISCONNECTED');
    assert.ok(gone.disconnectTime);
    assert.equal(gone.published, true);
    assert.deepEqual(gone.publishing, []);
  });

  it('a stage socket alone makes a participant; closing it leaves a DISCONNECTED record', async () => {
    const ch = await newChannel();
    const tok = sessionToken(ch, 'erin', 'erin-j1', { role: 'subscriber' });
    const ws = await stageSocket(B(), ch, tok, { participantId: claimsOf(tok).mid, sdkVersion: 'lvs-react/0.8.0' });
    await settle(ch);
    let p = (await call(A(), 'GET', pPath(ch, '/erin-j1'))).body;
    assert.equal(p.state, 'CONNECTED');
    assert.equal(p.published, false);
    assert.equal(p.role, 'subscriber');
    assert.deepEqual(p.capabilities, ['SUBSCRIBE']);
    assert.deepEqual(p.connections, { stageSocket: 1, whip: 0, whep: 0 });
    assert.equal(p.browserName, 'Firefox');
    assert.equal(p.osName, 'Windows');
    assert.equal(p.sdkVersion, 'lvs-react/0.8.0');

    ws.close();
    await new Promise((r) => ws.once('close', r));
    await settle(ch);
    p = (await call(A(), 'GET', pPath(ch, '/erin-j1'))).body;
    assert.equal(p.state, 'DISCONNECTED');
    assert.ok(Date.parse(p.disconnectTime) >= Date.parse(p.firstJoinTime));
  });

  it('a socket that never sends a valid subscribe frame is not a participant', async () => {
    const ch = await newChannel();
    const other = await newChannel();
    const ws = new WebSocket(`${B().base.replace('http', 'ws')}/api/channels/${enc(ch.arn)}/ws`);
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'subscribe-channel', token: sessionToken(other, 'x', 'x-1') }));
    await new Promise((r) => ws.once('close', r));
    await settle(ch);
    assert.deepEqual(await list(A(), ch), []);
  });

  it('a WHEP viewer transport counts, keyed by the token participantId', async () => {
    const ch = await newChannel();
    const tok = sessionToken(ch, 'finn', 'finn-j1', { role: 'subscriber' });
    const t = viewerTransport(A(), ch, claimsOf(tok));
    await settle(ch);
    let p = (await call(B(), 'GET', pPath(ch, '/finn-j1'))).body;
    assert.equal(p.state, 'CONNECTED');
    assert.equal(p.userId, 'finn');
    assert.deepEqual(p.connections, { stageSocket: 0, whip: 0, whep: 1 });
    // A token minted without a user (the stream-key mint route): one identity.
    const solo = sign({ arn: ch.arn, role: 'subscriber', participantId: 'solo-1' });
    viewerTransport(A(), ch, claimsOf(solo));
    await settle(ch);
    assert.equal((await call(B(), 'GET', pPath(ch, '/solo-1'))).body.state, 'CONNECTED');
    // An anonymous viewer is not a participant.
    const id = 'anon-viewer';
    A().rig.transportManager.transports.set(id, { transport: { id, observer: new EventEmitter() }, type: 'consumer', roomId: ch.arn, participantId: 'whep-1' });
    A().transportEvents.emit('transportCreated', { transportId: id, type: 'consumer', roomId: ch.arn });
    await settle(ch);
    assert.equal((await list(B(), ch)).length, 2);
    t.close();
    await settle(ch);
    p = (await call(B(), 'GET', pPath(ch, '/finn-j1'))).body;
    assert.equal(p.state, 'DISCONNECTED');
  });

  it('participants of a pod that died read DISCONNECTED on the other pod', async () => {
    const ch = await newChannel();
    const pod = await startPod('pod-c');
    try {
      const r = await whip(pod, ch, { query: '?participantId=encoder-1' });
      assert.equal(r.status, 201, r.body);
      await settle(ch);
      let p = (await call(B(), 'GET', pPath(ch, '/encoder-1'))).body;
      assert.equal(p.state, 'CONNECTED');
      assert.equal(p.credential, 'streamKey');
      // pod-c's process dies: its heartbeat stops and its key expires.
      pod.tracker.stop();
      await A().client.del(pkeys.podKey(pod.tracker.pod()));
      p = (await call(B(), 'GET', pPath(ch, '/encoder-1'))).body;
      assert.equal(p.state, 'DISCONNECTED');
      assert.deepEqual(p.publishing, []);
      assert.ok(p.disconnectTime);
    } finally {
      delete pods['pod-c'];
      await stopPod(pod);
    }
  });

  it('filters by state, user and published, and paginates oldest first', async () => {
    const ch = await newChannel();
    await whip(A(), ch, { token: sessionToken(ch, 'gus', 'gus-j1') });
    await sleep(5);
    const ws = await stageSocket(B(), ch, sessionToken(ch, 'hana', 'hana-j1', { role: 'subscriber' }));
    await sleep(5);
    const ws2 = await stageSocket(B(), ch, sessionToken(ch, 'ivan', 'ivan-j1', { role: 'subscriber' }));
    await settle(ch);
    ws2.close();
    await new Promise((r) => ws2.once('close', r));
    await settle(ch);

    const ids = (body) => body.map((p) => p.participantId);
    assert.deepEqual(ids(await list(A(), ch)), ['gus-j1', 'hana-j1', 'ivan-j1']);
    assert.deepEqual(ids(await list(A(), ch, '?filterByState=CONNECTED')), ['gus-j1', 'hana-j1']);
    assert.deepEqual(ids(await list(A(), ch, '?state=disconnected')), ['ivan-j1']);
    assert.deepEqual(ids(await list(A(), ch, '?filterByUserId=hana')), ['hana-j1']);
    assert.deepEqual(ids(await list(A(), ch, '?filterByPublished=true')), ['gus-j1']);
    assert.deepEqual(ids(await list(A(), ch, '?filterByPublished=false&filterByState=CONNECTED')), ['hana-j1']);
    for (const bad of ['?filterByState=GONE', '?filterByPublished=yes', '?maxResults=0', '?nextToken=zzz']) {
      assert.equal((await call(A(), 'GET', pPath(ch, bad))).status, 400, bad);
    }

    const p1 = await list(A(), ch, '?maxResults=2');
    assert.deepEqual(ids(p1.participants), ['gus-j1', 'hana-j1']);
    assert.ok(p1.nextToken);
    const p2 = await list(B(), ch, `?maxResults=2&nextToken=${p1.nextToken}`);
    assert.deepEqual(ids(p2.participants), ['ivan-j1']);
    assert.equal(p2.nextToken, undefined);
    ws.close();
  });

  it('keeps at most LVS_PARTICIPANTS_MAX per channel, evicting the oldest disconnected', async () => {
    const ch = await newChannel();
    const store = new ParticipantStore({ getClient: () => A().client, maxParticipants: 2 });
    const tracker = new ParticipantTracker({ store, deps: { nodeId: 'pod-cap' }, heartbeatMs: 0 });
    const open = (id) => tracker.connectionOpened({ arn: ch.arn, participantId: id, connId: `c-${id}`, kind: 'stage-socket' });
    await open('one');
    await sleep(3);
    await open('two');
    await tracker.connectionClosed({ arn: ch.arn, participantId: 'one', connId: 'c-one' });
    await sleep(3);
    await open('three'); // evicts 'one', the oldest disconnected
    let all = await tracker.readAll(ch.arn);
    assert.deepEqual(all.participants.map((p) => p.rec.participantId), ['two', 'three']);
    assert.equal(all.truncated, false);
    await open('four'); // every stored one is connected: not stored
    all = await tracker.readAll(ch.arn);
    assert.deepEqual(all.participants.map((p) => p.rec.participantId), ['two', 'three']);
    assert.equal(all.truncated, true);
    // Every key carries the retention TTL.
    const ttl = await A().client.ttl(pkeys.recKey(ch.arn, 'two'));
    assert.ok(ttl > 0 && ttl <= store.retentionSec, String(ttl));
    tracker.stop();
  });

  it('auth: owner credentials get the full view, participant tokens the reduced one', async () => {
    const ch = await newChannel();
    const other = await newChannel();
    await whip(A(), ch, { token: sessionToken(ch, 'jo', 'jo-j1', { attributes: { seat: 'host' } }) });
    await settle(ch);
    for (const token of [ADMIN, SERVICE, ch.streamKey]) {
      const r = await call(B(), 'GET', pPath(ch), { token });
      assert.equal(r.status, 200);
      assert.ok('connections' in r.body[0] && 'publishPermission' in r.body[0]);
    }
    const peer = sessionToken(ch, 'kim', 'kim-j1', { role: 'subscriber' });
    const reduced = await call(B(), 'GET', pPath(ch), { token: peer });
    assert.equal(reduced.status, 200);
    const v = reduced.body[0];
    assert.deepEqual(v.attributes, { seat: 'host' }, 'attributes are visible to peers, as in IVS');
    for (const k of ['connections', 'publishPermission', 'publishRevoked', 'identities', 'credential', 'userAgent', 'browserName', 'sdkVersion']) {
      assert.equal(k in v, false, `${k} is not in the reduced view`);
    }
    assert.equal((await call(B(), 'GET', pPath(ch, '/jo-j1'), { token: peer })).status, 200);
    assert.equal((await call(B(), 'POST', pPath(ch, '/jo-j1/revoke-publish'), { token: peer })).status, 403);
    assert.equal((await call(B(), 'GET', pPath(ch), { token: other.streamKey })).status, 403);
    assert.equal((await call(B(), 'GET', pPath(ch), { token: sessionToken(other, 'z', 'z-1') })).status, 403);
    assert.equal((await call(B(), 'GET', pPath(ch), { token: generatePlaybackToken(ch.arn) })).status, 403);
    assert.equal((await call(B(), 'GET', pPath(ch), { token: null })).status, 401);
    assert.equal((await call(B(), 'GET', `/api/channels/${enc('arn:aws:ivs:us-east-1:0:channel/none')}/participants`)).status, 404);
  });

  it('revoke on pod B closes the publisher transports on pod A, keeps the viewer and socket, and refuses WHIP everywhere', async () => {
    const ch = await newChannel();
    const tok = sessionToken(ch, 'lea', 'lea-j1');
    const c = claimsOf(tok);
    const ws = await stageSocket(B(), ch, tok, { participantId: c.mid });
    const viewer = viewerTransport(A(), ch, c);
    const cam = await whip(A(), ch, { token: tok, query: `?memberId=${c.mid}` });
    const screen = await whip(A(), ch, { token: tok, query: `?memberId=${enc(`${c.mid}:screen`)}` });
    const otherPub = await whip(A(), ch, { token: sessionToken(ch, 'max', 'max-j1') });
    assert.equal(cam.status, 201);
    assert.equal(screen.status, 201);
    assert.equal(otherPub.status, 201);
    await settle(ch);

    const r = await call(B(), 'POST', pPath(ch, '/lea-j1/revoke-publish'), { body: { reason: 'off topic' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.changed, true);
    assert.equal(r.body.publishRevoked, true);
    assert.equal(r.body.publishPermission.state, 'revoked');
    assert.equal(r.body.publishPermission.reason, 'off topic');
    assert.equal(r.body.publishPermission.by, 'admin');

    // Pod A hears it over the bus and closes only lea's publisher transports.
    await sleep(30);
    await A().deps.publishControlWatcher.idle();
    const tm = A().rig.transportManager.transports;
    assert.equal(tm.has(cam.transportId), false, 'camera transport closed');
    assert.equal(tm.has(screen.transportId), false, 'screen transport closed');
    assert.equal(tm.has(viewer.id), true, 'viewer transport stays up');
    assert.equal(tm.has(otherPub.transportId), true, "another participant's publish stays up");
    assert.equal(ws.readyState, WebSocket.OPEN, 'stage socket stays up');

    await settle(ch);
    const p = (await call(A(), 'GET', pPath(ch, '/lea-j1'))).body;
    assert.equal(p.state, 'CONNECTED');
    assert.deepEqual(p.publishing, []);
    assert.equal(p.publishRevoked, true);
    assert.deepEqual(p.capabilities, ['SUBSCRIBE']);
    assert.deepEqual(p.connections, { stageSocket: 1, whip: 0, whep: 1 });

    // WHIP refused with the same token on both pods, under any identity it
    // carries, and with a re-minted token for the same user.
    for (const [pod, token, query] of [
      [A(), tok, `?memberId=${c.mid}`],
      [B(), tok, ''],
      [B(), tok, `?memberId=${enc(`${c.mid}:screen`)}`],
      [A(), sessionToken(ch, 'lea', 'lea-j2'), ''],
    ]) {
      const again = await whip(pod, ch, { token, query });
      assert.equal(again.status, 403, `${pod.nodeId} ${query}: ${again.body}`);
      assert.equal(JSON.parse(again.body).reason, 'publish_revoked');
    }

    // Stage frame and webhook, once.
    assert.deepEqual(B().frames.filter((f) => f.type === 'participant.publish-revoked').map((f) => f.data),
      [{ participantId: 'lea-j1', userId: 'lea', reason: 'off topic' }]);
    assert.deepEqual(B().webhooks.filter((w) => w.type === 'participant.publish-revoked').map((w) => w.data),
      [{ participantId: 'lea-j1', userId: 'lea', reason: 'off topic' }]);
    const repeat = await call(A(), 'POST', pPath(ch, '/lea-j1/revoke-publish'), { token: SERVICE });
    assert.equal(repeat.body.changed, false);
    assert.equal(A().frames.filter((f) => f.type === 'participant.publish-revoked').length, 0, 'no event when nothing changed');

    // Entries carry the TTL, for every identity.
    for (const id of ['lea-j1', 'lea', c.mid]) {
      const ttl = await A().client.ttl(ckeys.idKey(ch.arn, id));
      assert.ok(ttl > 0 && ttl <= A().deps.publishControl.ttlSec, `${id}: ${ttl}`);
    }

    // A freshly started pod (a restart) refuses it too: the store is Redis.
    const fresh = await startPod('pod-d');
    try {
      const again = await whip(fresh, ch, { token: tok, query: `?memberId=${c.mid}` });
      assert.equal(again.status, 403, again.body);
    } finally {
      delete pods['pod-d'];
      await stopPod(fresh);
    }

    // Grant: WHIP works again; events once.
    const g = await call(A(), 'POST', pPath(ch, '/lea-j1/grant-publish'), { token: ch.streamKey });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    assert.equal(g.body.changed, true);
    assert.equal(g.body.publishRevoked, false);
    assert.equal(g.body.participant.publishPermission.state, 'granted');
    assert.deepEqual(g.body.participant.capabilities, ['PUBLISH', 'SUBSCRIBE']);
    assert.equal(g.body.publishPermission.by, 'streamKey');
    assert.equal((await whip(B(), ch, { token: tok, query: `?memberId=${c.mid}` })).status, 201);
    assert.deepEqual(A().webhooks.filter((w) => w.type === 'participant.publish-granted').map((w) => w.data),
      [{ participantId: 'lea-j1', userId: 'lea' }]);
    assert.equal(A().frames.filter((f) => f.type === 'participant.publish-granted').length, 1);
    ws.close();
  });

  it('a stream-key publisher can be revoked and granted too', async () => {
    const ch = await newChannel();
    const r = await whip(A(), ch, { query: '?participantId=studio' });
    assert.equal(r.status, 201);
    await settle(ch);
    assert.equal((await call(B(), 'POST', pPath(ch, '/studio/revoke-publish'), { token: ch.streamKey })).status, 200);
    await sleep(30);
    await A().deps.publishControlWatcher.idle();
    assert.equal(A().rig.transportManager.transports.has(r.transportId), false);
    assert.equal((await whip(A(), ch, { query: '?participantId=studio' })).status, 403);
    assert.equal((await whip(A(), ch, { query: '?participantId=studio:screen' })).status, 403);
    assert.equal((await whip(A(), ch, { query: '?participantId=other' })).status, 201);
    await call(B(), 'POST', pPath(ch, '/studio/grant-publish'));
    assert.equal((await whip(A(), ch, { query: '?participantId=studio' })).status, 201);
  });

  it('a revocation that lands while a WHIP is being set up refuses it before the answer', async () => {
    const ch = await newChannel();
    // A writer that is not on the bus: only the Redis entry exists, so no
    // watcher closes anything and the handler's own last check must refuse.
    const quiet = new PublishControl({ redisMesh: { client: A().client, connected: true }, nodeId: 'pod-quiet' });
    const tm = A().rig.transportManager;
    const realCreate = tm.createProducer;
    tm.createProducer = async (transportId, data) => {
      await quiet.revoke(ch.arn, { participantId: 'late', identities: ['late'] });
      return realCreate.call(tm, transportId, data);
    };
    try {
      const r = await whip(A(), ch, { query: '?participantId=late' });
      assert.equal(r.status, 403, r.body);
      assert.equal(JSON.parse(r.body).reason, 'publish_revoked');
      assert.equal([...tm.transports.values()].filter((e) => e.type === 'producer').length, 0, 'transport closed');
    } finally {
      tm.createProducer = realCreate;
    }
  });

  it('revoke and grant: input and failure answers', async () => {
    const ch = await newChannel();
    assert.equal((await call(A(), 'POST', pPath(ch, '/ghost/revoke-publish'))).status, 404);
    await whip(A(), ch, { query: '?participantId=p1' });
    await settle(ch);
    assert.equal((await call(A(), 'POST', pPath(ch, '/p1/revoke-publish'), { body: { reason: 5 } })).status, 400);
    assert.equal((await call(A(), 'POST', pPath(ch, '/p1/revoke-publish'), { body: { reason: 'x'.repeat(300) } })).status, 400);
    assert.equal((await call(A(), 'POST', pPath(ch, '/p1/revoke-publish'), { token: null })).status, 401);
    const off = A().deps.publishControl;
    A().deps.publishControl = null;
    try {
      assert.equal((await call(A(), 'POST', pPath(ch, '/p1/revoke-publish'))).status, 503);
    } finally {
      A().deps.publishControl = off;
    }
  });

  it('channel deletion purges participants and publish permissions', async () => {
    const ch = await newChannel();
    await whip(A(), ch, { query: '?participantId=p1' });
    await settle(ch);
    await call(A(), 'POST', pPath(ch, '/p1/revoke-publish'));
    await A().deps.channelStore.delete(ch.arn);
    assert.equal(await A().client.exists(pkeys.indexKey(ch.arn)), 0);
    assert.equal(await A().client.exists(pkeys.recKey(ch.arn, 'p1')), 0);
    assert.equal(await A().client.exists(ckeys.idKey(ch.arn, 'p1')), 0);
    assert.equal(await A().client.exists(ckeys.idsKey(ch.arn)), 0);
  });
});
