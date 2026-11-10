'use strict';
/**
 * Channel control actions reach the pod that owns the channel.
 *
 * Two in-process pods, each running the REAL API router
 * (src/handlers/api/index.js: the channels router with its OWNED_PATTERNS
 * middleware, StopStream mounted after it, the sessions router, the admin
 * disconnect routes, and /api/proxy/:nodeId/* with its raw body parser),
 * share one channel store and one ownership registry, as Redis and the
 * entity registry make them do in a cluster. Pod A owns the channel (it has
 * the publisher's transports, the HLS muxer, the taps); every call below is
 * sent to pod B.
 *
 * Before:
 *   - timed metadata on a non-owner answered 421 (no HLS muxer there);
 *   - StopStream answered 409 "no active stream on this pod" and took the
 *     read-tier admin token;
 *   - channel DELETE removed the row but left the owner's transports, taps
 *     and recording running;
 *   - session end deleted only the row, on whichever pod it hit;
 *   - admin DisconnectParticipant closed transports on the pod it hit only,
 *     and the participant could reconnect at once.
 *
 * Routing is checked with and without LVS_PICKOFF_SECRET (signed and
 * unsigned hops), and a relayed request never travels more than one hop,
 * even when the two pods disagree about the owner.
 *
 * Run: node --test test/integration/cross-pod-owner-routing.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const express = require('express');

const ADMIN = 'xpod-admin';
const OPS = 'xpod-ops';
const SERVICE = 'xpod-service';
process.env.ADMIN_TOKEN = ADMIN;
process.env.OPS_TOKEN = OPS;
process.env.LVS_SERVICE_TOKEN = SERVICE;
process.env.REAPER_TICK_INTERVAL_MS = '30000';
delete process.env.LVS_AUTH_BYPASS;
delete process.env.HLS_INBAND_METADATA_ENABLED;
const SAVED_SECRET = process.env.LVS_PICKOFF_SECRET;

const TransportManager = require('../../src/managers/TransportManager');
const ChannelRouter = require('../../src/cluster/ChannelRouter');
const DenyList = require('../../src/services/denyList');
const DenyListWatcher = require('../../src/workers/denyListWatcher');
const StreamEventsHub = require('../../src/ws/streamEvents');
const { TimedMetadataQueue } = require('../../src/hls/TimedMetadata');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/xpod-live';
const IDLE = 'arn:aws:ivs:us-east-1:000000000000:channel/xpod-idle';
const enc = encodeURIComponent;
const silent = { info() {}, warn() {}, error() {}, debug() {}, child() { return silent; } };

function withSecret(value) {
  if (value) process.env.LVS_PICKOFF_SECRET = value;
  else delete process.env.LVS_PICKOFF_SECRET;
}

// ── Cluster-wide state (Redis / entity registry stand-ins) ──────────────────

const channels = new Map();      // channel rows
const rowDeletes = [];           // [nodeId, arn] per channelStore.delete
const owners = new Map();        // arn -> owning nodeId (shared registry)
const ports = {};                // nodeId -> HTTP port
const kv = new Map();            // denylist keys
const bus = new Map();           // pubsub topic -> Set<fn>

const sharedRedis = {
  connected: true,
  client: {
    async set(k, v, opts = {}) {
      if (opts.NX && kv.has(k)) return null;
      kv.set(k, v);
      return 'OK';
    },
    async get(k) { return kv.has(k) ? kv.get(k) : null; },
    async del(k) { return kv.delete(k) ? 1 : 0; },
  },
};
const pubsub = {
  subscribe(topic, fn) {
    if (!bus.has(topic)) bus.set(topic, new Set());
    bus.get(topic).add(fn);
    return `${topic}:${bus.get(topic).size}`;
  },
  publish(topic, payload) {
    for (const fn of bus.get(topic) || []) setImmediate(() => fn(topic, payload));
    return Promise.resolve();
  },
};

// ── Fake mediasoup transports for the real TransportManager ─────────────────

let nextId = 1;
function fakeMediasoupRouter(made) {
  return {
    id: `router-${nextId++}`,
    canConsume: () => true,
    async createWebRtcTransport() {
      const closeHandlers = [];
      let closed = false;
      const t = {
        id: `t-${nextId++}`,
        iceParameters: {}, iceCandidates: [], dtlsParameters: {},
        on() {},
        observer: { once(ev, fn) { if (ev === 'close') closeHandlers.push(fn); } },
        close() { if (closed) return; closed = true; for (const h of closeHandlers) h(); },
        get closed() { return closed; },
        async setMaxIncomingBitrate() {},
        async setMinOutgoingBitrate() {},
        async setMaxOutgoingBitrate() {},
      };
      made.set(t.id, t);
      return t;
    },
  };
}

// ── Pod ─────────────────────────────────────────────────────────────────────

function makeChannelRouter(nodeId, pod) {
  const resourceRouter = Object.assign(new EventEmitter(), {
    isLocal: (rid) => pod.ownerOf(rid.replace(/^channels:/, '')) === nodeId,
    async route(rid) {
      const owner = pod.ownerOf(rid.replace(/^channels:/, ''));
      return owner ? { nodeId: owner, isLocal: owner === nodeId } : null;
    },
    async claim() { throw new Error('not used'); },
    async release(rid) { owners.delete(rid.replace(/^channels:/, '')); },
    getAllResources: () => [],
    getOwnedResources: () => [],
  });
  const membership = new Map(['pod-A', 'pod-B'].map((id) => [id, { status: 'ALIVE', metadata: { address: '127.0.0.1' } }]));
  const cr = new ChannelRouter({
    cluster: { router: resourceRouter, clusterManager: { getMembership: () => membership } },
    nodeId,
    logger: silent,
  });
  // Every pod listens on the same port in a real cluster; here each has its own.
  cr.getOwnerHttpAddress = (id) => (ports[id] ? { host: '127.0.0.1', port: ports[id] } : null);
  return cr;
}

async function buildPod(nodeId) {
  const pod = {
    nodeId,
    made: new Map(),
    hits: [],
    viewOverride: null,
    taps: new Map(),
    frames: [],
    recordingStops: [],
    producers: new Map(),
    useDenyList: true,
  };
  pod.ownerOf = (arn) => (pod.viewOverride ? pod.viewOverride(arn) : owners.get(arn) || null);

  pod.tm = new TransportManager(fakeMediasoupRouter(pod.made), {});
  if (pod.tm._reaper) pod.tm._reaper.stop();
  const realGetProducer = pod.tm.getProducer.bind(pod.tm);
  pod.tm.getProducer = (id) => pod.producers.get(id) || realGetProducer(id);

  const rooms = new Map();
  pod.rooms = rooms;
  const roomManager = {
    getRoom: (arn) => rooms.get(arn) || null,
    async leaveRoom(pid, arn) { const r = rooms.get(arn); if (r) r.participants.delete(pid); },
    async deleteRoom(arn) { rooms.delete(arn); },
  };

  pod.hub = new StreamEventsHub();
  pod.hub.subscribe(ARN, { emit: (_e, msg) => pod.frames.push(msg) });
  pod.queue = new TimedMetadataQueue();
  pod.denyList = new DenyList({ redisMesh: sharedRedis, clusterAdapter: { pubsub }, nodeId });
  new DenyListWatcher({ denyList: pod.denyList, transportManager: pod.tm, streamEventsHub: pod.hub }).start();

  const coordination = {
    isConnected: () => true,
    async getMember(id) { return ports[id] ? { host: '127.0.0.1', port: ports[id] } : null; },
    async routeChannel(arn) { const o = pod.ownerOf(arn); return o ? { nodeId: o } : null; },
  };

  const deps = {
    nodeId,
    channelStore: {
      get: async (arn) => channels.get(arn) || null,
      resolveByKey: async () => null,
      delete: async (arn) => { rowDeletes.push([nodeId, arn]); return channels.delete(arn); },
    },
    channelOwnership: { resolve: coordination.routeChannel },
    coordination,
    redisMesh: { connected: true },
    channelRouter: makeChannelRouter(nodeId, pod),
    transportManager: pod.tm,
    roomManager,
    tapManager: {
      listTaps: (arn) => [...pod.taps.values()].filter((t) => !arn || t.arn === arn),
      deleteTap: async (id) => pod.taps.delete(id),
    },
    timedMetadataQueue: pod.queue,
    hlsMuxer: {
      isRunning: (arn) => pod.ownerOf(arn) === nodeId,
      isAbrEnabled: () => false,
      channelDir: () => '/nonexistent',
    },
    streamEventsHub: pod.hub,
    recordingManager: {
      async stopRecording(arn) { pod.recordingStops.push(arn); return null; },
      async startRecording() { return null; },
      listRecordings: async () => [],
    },
    metricsManager: {},
  };
  Object.defineProperty(deps, 'denyList', { get: () => (pod.useDenyList ? pod.denyList : null), enumerable: true });
  pod.deps = deps;

  // A fresh copy of the API router module per pod: it builds its router at
  // module scope.
  delete require.cache[require.resolve('../../src/handlers/api/index')];
  const apiRouter = require('../../src/handlers/api/index');
  const app = express();
  app.use((req, _res, next) => { pod.hits.push(`${req.method} ${req.originalUrl}`); next(); });
  app.use('/api', apiRouter(deps));
  await new Promise((r) => { pod.server = app.listen(0, '127.0.0.1', r); });
  ports[nodeId] = pod.server.address().port;
  pod.base = `http://127.0.0.1:${ports[nodeId]}`;
  return pod;
}

let A;
let B;

before(async () => {
  A = await buildPod('pod-A');
  B = await buildPod('pod-B');
});

after(async () => {
  for (const p of [A, B]) {
    await new Promise((r) => p.server.close(r));
    if (p.tm._reaper) p.tm._reaper.stop();
  }
  withSecret(SAVED_SECRET);
});

beforeEach(() => {
  channels.clear();
  channels.set(ARN, { arn: ARN, createdAt: new Date(Date.now() - 1000).toISOString() });
  channels.set(IDLE, { arn: IDLE, createdAt: new Date().toISOString() });
  owners.clear();
  owners.set(ARN, 'pod-A');
  rowDeletes.length = 0;
  kv.clear();
  for (const p of [A, B]) {
    p.hits.length = 0;
    p.frames.length = 0;
    p.recordingStops.length = 0;
    p.queue.clear();
    p.taps.clear();
    p.producers.clear();
    p.rooms.clear();
    p.viewOverride = null;
    p.useDenyList = true;
  }
  A.taps.set('tap_1', { tapId: 'tap_1', arn: ARN, kinds: ['audio'], destination: { type: 'rtp' }, state: 'active' });
});

// The owner's live stage: one publisher with an audio producer.
async function publishOnOwner() {
  const pub = await A.tm.createProducerTransport({ roomId: ARN, participantId: 'host' });
  const producer = { id: 'prod-host-audio', closed: false, close() { this.closed = true; } };
  A.producers.set(producer.id, producer);
  A.rooms.set(ARN, { participants: new Map([['host', { producers: new Map([[producer.id, {}]]) }]]) });
  return { pub, producer };
}

for (const secret of [null, 'xpod-hop-secret']) {
  const mode = secret ? 'with LVS_PICKOFF_SECRET (signed hops)' : 'without LVS_PICKOFF_SECRET (unsigned hops)';

  describe(`owner routing ${mode}`, () => {
    beforeEach(() => withSecret(secret));

    it('timed metadata: the non-owner answers 307, and the JSON body reaches the owner through the proxy', async () => {
      const body = JSON.stringify({ payload: '{"cue":"goal"}', id: 'cue-1' });
      const headers = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
      const first = await fetch(`${B.base}/api/channels/${enc(ARN)}/timed-metadata`, {
        method: 'POST', headers, body, redirect: 'manual',
      });
      assert.equal(first.status, 307);
      const location = first.headers.get('location');
      assert.equal(location, `/api/proxy/pod-A/api/channels/${enc(ARN)}/timed-metadata`);

      // The client re-sends method and body to the Location (307 semantics).
      const second = await fetch(`${B.base}${location}`, { method: 'POST', headers, body });
      assert.equal(second.status, 202, await second.clone().text());
      const out = await second.json();
      assert.equal(out.id, 'cue-1');
      assert.equal(out.hls, true);
      assert.equal(A.queue.active(ARN).length, 1, 'queued on the owner');
      assert.equal(A.queue.active(ARN)[0].payload, '{"cue":"goal"}');
      assert.equal(B.queue.active(ARN).length, 0, 'nothing queued on the non-owner');
      assert.deepEqual(A.frames.map((f) => [f.type, f.data.payload]), [['timed.metadata', '{"cue":"goal"}']]);
    });

    it('timed metadata: a client that follows redirects gets the owner\'s 202 in one call', async () => {
      const r = await fetch(`${B.base}/api/channels/${enc(ARN)}/timed-metadata`, {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ payload: 'followed' }),
      });
      assert.equal(r.status, 202);
      assert.equal(A.queue.active(ARN)[0].payload, 'followed');
    });

    it('StopStream on the non-owner stops the stream on the owner', async () => {
      const { pub, producer } = await publishOnOwner();
      const r = await fetch(`${B.base}/api/channels/${enc(ARN)}/stream/stop`, {
        method: 'POST', headers: { authorization: `Bearer ${OPS}` },
      });
      assert.equal(r.status, 200, await r.clone().text());
      assert.equal((await r.json()).arn, ARN);
      assert.equal(producer.closed, true, "owner's producer closed");
      assert.equal(A.rooms.get(ARN).participants.size, 0, 'publisher left the room');
      assert.equal(pub && typeof pub.id, 'string');
    });

    it('StopStream refuses the read-tier admin token once OPS_TOKEN is set', async () => {
      await publishOnOwner();
      const r = await fetch(`${B.base}/api/channels/${enc(ARN)}/stream/stop`, {
        method: 'POST', headers: { authorization: `Bearer ${ADMIN}` },
      });
      assert.equal(r.status, 401);
      assert.equal(A.producers.get('prod-host-audio').closed, false);
    });

    it('channel DELETE on the non-owner tears the channel down on the owner and removes the row once', async () => {
      const { pub } = await publishOnOwner();
      const viewer = await A.tm.createConsumerTransport({ roomId: ARN, participantId: 'viewer' });
      const r = await fetch(`${B.base}/api/channels/${enc(ARN)}`, {
        method: 'DELETE', headers: { authorization: `Bearer ${OPS}` },
      });
      assert.equal(r.status, 204);
      assert.equal(A.made.get(pub.id).closed, true, "owner's publisher transport closed");
      assert.equal(A.made.get(viewer.id).closed, true, "owner's viewer transport closed");
      assert.deepEqual([...A.taps.keys()], [], "owner's taps deleted");
      assert.deepEqual(A.recordingStops, [ARN], 'recording stopped on the owner');
      assert.deepEqual(B.recordingStops, [], 'the non-owner ran no teardown');
      assert.deepEqual(rowDeletes, [['pod-A', ARN]], 'row removed once, by the owner');
      assert.equal(owners.has(ARN), false, 'ownership released');
    });

    it('channel DELETE of a channel nobody owns is handled where it lands', async () => {
      const r = await fetch(`${B.base}/api/channels/${enc(IDLE)}`, {
        method: 'DELETE', headers: { authorization: `Bearer ${OPS}` },
      });
      assert.equal(r.status, 204);
      assert.deepEqual(rowDeletes, [['pod-B', IDLE]]);
      assert.ok(!B.hits.some((h) => h.includes('/api/proxy/')), 'no proxy hop');
    });

    it('GET /:arn stays local (it only reads the row)', async () => {
      const r = await fetch(`${B.base}/api/channels/${enc(ARN)}`, {
        headers: { authorization: `Bearer ${ADMIN}` }, redirect: 'manual',
      });
      assert.notEqual(r.status, 307);
    });

    it("tap list and delete on the non-owner reach the owner's taps", async () => {
      const list = await fetch(`${B.base}/api/channels/${enc(ARN)}/taps`, { headers: { authorization: `Bearer ${ADMIN}` } });
      assert.equal(list.status, 200);
      assert.deepEqual((await list.json()).map((t) => t.tapId), ['tap_1']);
      const del = await fetch(`${B.base}/api/channels/${enc(ARN)}/taps/tap_1`, {
        method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` },
      });
      assert.equal(del.status, 204);
      assert.equal(A.taps.size, 0);
    });

    it('session end on the non-owner is relayed to the owner, which tears the call down', async () => {
      const { pub } = await publishOnOwner();
      const r = await fetch(`${B.base}/api/sessions/${enc(ARN)}/end`, {
        method: 'POST',
        headers: { authorization: `Bearer ${SERVICE}`, 'content-type': 'application/json' },
        body: JSON.stringify({ hard: true, reason: 'host ended' }),
      });
      assert.equal(r.status, 200, await r.clone().text());
      assert.equal((await r.json()).sessionId, ARN);
      assert.equal(A.made.get(pub.id).closed, true, "owner's transports closed");
      assert.equal(A.tm.hasTransportForArn(ARN), false);
      assert.deepEqual(A.recordingStops, [ARN]);
      assert.deepEqual(B.recordingStops, []);
      assert.deepEqual(rowDeletes, [['pod-A', ARN]]);
      assert.equal(A.hits.filter((h) => h.endsWith('/end')).length, 1, 'one relayed request');
    });

    it('a relayed session end travels one hop even when the pods disagree about the owner', async () => {
      B.viewOverride = () => 'pod-A';
      A.viewOverride = () => 'pod-B';
      const r = await fetch(`${B.base}/api/sessions/${enc(ARN)}/end`, {
        method: 'POST',
        headers: { authorization: `Bearer ${SERVICE}`, 'content-type': 'application/json' },
        body: JSON.stringify({ hard: true }),
      });
      assert.equal(r.status, 200);
      assert.equal(B.hits.filter((h) => h.endsWith('/end')).length, 1, 'B: the client request only');
      assert.equal(A.hits.filter((h) => h.endsWith('/end')).length, 1, 'A: one relayed request, served there');
      assert.deepEqual(rowDeletes, [['pod-A', ARN]]);
    });

    it('admin DisconnectParticipant on the non-owner is cluster-wide and sticks (denylist)', async () => {
      const guest = await A.tm.createProducerTransport({ roomId: ARN, participantId: 'guest-1' });
      const other = await A.tm.createProducerTransport({ roomId: ARN, participantId: 'host' });
      const r = await fetch(`${B.base}/api/admin/channels/${enc(ARN)}/participants/guest-1`, {
        method: 'DELETE', headers: { authorization: `Bearer ${OPS}` },
      });
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.deepEqual(
        { ok: body.ok, arn: body.arn, participantId: body.participantId, denylisted: body.denylisted },
        { ok: true, arn: ARN, participantId: 'guest-1', denylisted: true },
      );
      assert.equal(typeof body.transportsClosed, 'number');
      // The owner's watcher closes its copy when the pub/sub event lands.
      for (let i = 0; i < 50 && !A.made.get(guest.id).closed; i++) await new Promise((res) => setImmediate(res));
      assert.equal(A.made.get(guest.id).closed, true, "owner's transport for the participant closed");
      assert.equal(A.made.get(other.id).closed, false, 'other participants untouched');
      assert.equal(await A.denyList.isDenied(ARN, 'guest-1'), true, 'the participant stays out');
      assert.ok(A.frames.some((f) => f.type === 'participant.disconnected' && f.data.participantId === 'guest-1'));
    });

    it('admin DisconnectParticipant without a denylist is relayed to the owner', async () => {
      A.useDenyList = false;
      B.useDenyList = false;
      const guest = await A.tm.createProducerTransport({ roomId: ARN, participantId: 'guest-2' });
      const r = await fetch(`${B.base}/api/admin/channels/${enc(ARN)}/participants/guest-2`, {
        method: 'DELETE', headers: { authorization: `Bearer ${OPS}` },
      });
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.equal(body.transportsClosed, 1, "closed on the owner (the owner's count)");
      assert.equal(body.denylisted, false);
      assert.equal(A.made.get(guest.id).closed, true);
    });
  });
}
