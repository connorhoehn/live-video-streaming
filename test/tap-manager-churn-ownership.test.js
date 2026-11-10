/**
 * TapManager: producer churn and cross-pod ownership.
 *
 *   - a tap whose producer closes tears its leg down (ffmpeg stopped, transport
 *     closed, WHIP resource DELETEd), is listed as `waiting`, and re-attaches
 *     to the replacement producer;
 *   - re-attach failures (a missing ffmpeg binary) are bounded and never crash
 *     the process;
 *   - a persisted tap runs on exactly one pod: the pod that owns its channel,
 *     adopting it only from a departed (stale) owner, a drained owner, or its
 *     own previous incarnation; a pod whose copy was adopted elsewhere stops it.
 *
 * Two TapManagers share one fake Redis; ownership is a shared map standing in
 * for the ChannelRouter's fenced channel lease. No mediasoup, no ffmpeg.
 */

'use strict';

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const Module = require('module');

// ── ffmpeg spawn double ────────────────────────────────────────────────────

const procs = [];
let spawnMode = 'ok'; // 'ok' | 'enoent'

function fakeSpawn() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.killed = false;
  if (spawnMode === 'enoent') {
    proc.pid = undefined;
    process.nextTick(() => proc.emit('error', Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' })));
  } else {
    proc.pid = 1000 + procs.length;
  }
  proc.kill = (signal) => {
    if (proc.exitCode != null || proc.signalCode != null || proc.pid === undefined) return false;
    proc.killed = true;
    setImmediate(() => { proc.signalCode = signal; proc.emit('exit', null, signal); });
    return true;
  };
  procs.push(proc);
  return proc;
}
const isRunning = (p) => p.pid !== undefined && p.exitCode == null && p.signalCode == null;

let TapManager;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tap-churn-'));

before(() => {
  process.env.TAP_TMP_DIR = tmpDir;
  const origRequire = Module.prototype.require;
  Module.prototype.require = function (id) {
    if (id === 'child_process') return { spawn: (...a) => fakeSpawn(...a) };
    return origRequire.apply(this, arguments);
  };
  try {
    delete require.cache[require.resolve('../src/taps/TapManager')];
    TapManager = require('../src/taps/TapManager');
  } finally {
    Module.prototype.require = origRequire;
  }
});
after(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {} });
afterEach(() => { spawnMode = 'ok'; });

// ── mediasoup doubles ──────────────────────────────────────────────────────

class MockConsumer extends EventEmitter {
  constructor(producerId, kind) {
    super();
    this.id = `consumer_${producerId}`;
    this.producerId = producerId;
    this.kind = kind;
    this.closed = false;
    this.rtpParameters = {
      codecs: [kind === 'video'
        ? { payloadType: 96, mimeType: 'video/VP8', clockRate: 90000 }
        : { payloadType: 111, mimeType: 'audio/opus', clockRate: 48000, channels: 2 }],
    };
  }
  async resume() {}
  close() { this.closed = true; }
}

class MockRouter {
  constructor(kindOf) { this.seq = 0; this.kindOf = kindOf; this.rtpCapabilities = { codecs: [] }; }
  async createPlainTransport() {
    const id = `plain_${++this.seq}`;
    const t = new EventEmitter();
    Object.assign(t, {
      id, closed: false, tuple: { localPort: 41000 + this.seq },
      async connect() {},
      consume: async ({ producerId }) => new MockConsumer(producerId, this.kindOf(producerId)),
      close() { t.closed = true; },
    });
    return t;
  }
}

function mockRedisMesh() {
  const hashes = new Map();
  const sets = new Map();
  return {
    connected: true,
    hashes,
    client: {
      async keys() { return [...hashes.keys()].filter((k) => k.startsWith('tap:')); },
      async hSet(key, fields) { hashes.set(key, { ...(hashes.get(key) || {}), ...fields }); },
      async hGetAll(key) { return { ...(hashes.get(key) || {}) }; },
      async del(key) { hashes.delete(key); },
      async sAdd(key, m) { if (!sets.has(key)) sets.set(key, new Set()); sets.get(key).add(m); },
      async sRem(key, m) { if (sets.has(key)) sets.get(key).delete(m); },
      async sUnion(keys) { const o = new Set(); for (const k of keys) for (const v of sets.get(k) || []) o.add(v); return [...o]; },
    },
  };
}

/** One channel's producers, shared by the pods that see them. */
function makeRoom() {
  const participants = new Map();
  return {
    participants,
    set(pid, producerId, kind) {
      if (!participants.has(pid)) participants.set(pid, { producers: new Map() });
      participants.get(pid).producers.set(producerId, { id: producerId, kind });
    },
    remove(pid, producerId) { const p = participants.get(pid); if (p) p.producers.delete(producerId); },
  };
}

const kindOf = (producerId) => (producerId.includes('video') ? 'video' : 'audio');

/**
 * One pod. `channelOwners` (arn -> nodeId) is the shared stand-in for the
 * fenced channel lease; `clock.offset` shifts this pod's view of time.
 */
function makePod({ nodeId, redisMesh, rooms, channelOwners, whipPost, whipDelete, ownership = true, opts = {} }) {
  const roomManager = new EventEmitter();
  roomManager.getRoom = (arn) => rooms[arn] || null;
  const meshPipeManager = new EventEmitter();
  meshPipeManager.pipedProducers = new Map();
  const transportManager = { transports: new Map() };
  const clock = { offset: 0 };
  const mgr = new TapManager({
    router: new MockRouter(kindOf),
    transportManager,
    channelStore: {},
    roomManager,
    meshPipeManager,
    redisMesh,
    whipPost,
    whipDelete,
    reattachSettleMs: 5,
    ownerStaleMs: 60000,
    now: () => Date.now() + clock.offset,
    ownership: ownership ? {
      nodeId,
      isLocalOwner: (arn) => channelOwners.get(arn) === nodeId,
      ownerNodeIdOf: async (arn) => channelOwners.get(arn) || null,
    } : null,
    ...opts,
  });
  return { nodeId, mgr, roomManager, meshPipeManager, transportManager, clock };
}

async function waitFor(pred, { timeoutMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('waitFor timed out');
}

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/tapped';
const settle = () => new Promise((r) => setTimeout(r, 30));

// ── producer churn ─────────────────────────────────────────────────────────

describe('tap producer churn', () => {
  it('an RTP tap tears its leg down on producerclose and re-attaches to the replacement producer', async () => {
    const room = makeRoom();
    room.set('pub', 'prod_audio_1', 'audio');
    const pod = makePod({ nodeId: 'sfu-a', redisMesh: mockRedisMesh(), rooms: { [ARN]: room }, channelOwners: new Map([[ARN, 'sfu-a']]) });
    const tap = await pod.mgr.createTap({ arn: ARN, kinds: ['audio'], destination: { type: 'rtp', target: '198.51.100.7:9000' } });
    const s = pod.mgr.taps.get(tap.tapId);
    const [oldTransport] = s.transports;
    const [oldConsumer] = s.consumers;
    assert.equal(pod.mgr.listTaps(ARN)[0].state, 'active');

    // Publisher reconnects: old producer closes...
    room.remove('pub', 'prod_audio_1');
    oldConsumer.emit('producerclose');
    assert.equal(pod.mgr.listTaps(ARN)[0].state, 'waiting');
    await settle();
    assert.ok(oldConsumer.closed && oldTransport.closed, 'old leg closed');
    assert.ok(!pod.transportManager.transports.has(oldTransport.id), 'old transport unregistered');

    // ...and a new one is published.
    room.set('pub', 'prod_audio_2', 'audio');
    pod.roomManager.emit('producerAdded', { roomId: ARN, participantId: 'pub', producerId: 'prod_audio_2', kind: 'audio' });
    await waitFor(() => pod.mgr.listTaps(ARN)[0].state === 'active');
    const listed = pod.mgr.listTaps(ARN);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].tapId, tap.tapId, 'same tap id after re-attach');
    assert.equal(pod.mgr.taps.get(tap.tapId).consumers[0].producerId, 'prod_audio_2');
    await pod.mgr.deleteTap(tap.tapId);
  });

  it('room producerRemoved alone (no consumer event) also tears the leg down', async () => {
    const room = makeRoom();
    room.set('pub', 'prod_audio_1', 'audio');
    const pod = makePod({ nodeId: 'sfu-a', redisMesh: mockRedisMesh(), rooms: { [ARN]: room }, channelOwners: new Map([[ARN, 'sfu-a']]) });
    const tap = await pod.mgr.createTap({ arn: ARN, kinds: ['audio'], destination: { type: 'rtp', target: '198.51.100.7:9000' } });
    room.remove('pub', 'prod_audio_1');
    pod.roomManager.emit('producerRemoved', { roomId: ARN, participantId: 'pub', producerId: 'prod_audio_1' });
    assert.equal(pod.mgr.listTaps(ARN)[0].state, 'waiting');
    await pod.mgr.deleteTap(tap.tapId);
  });

  it('a webhook-pcm tap stops its ffmpeg on producerclose and starts one new ffmpeg for the replacement', async () => {
    const room = makeRoom();
    room.set('pub', 'prod_audio_1', 'audio');
    const pod = makePod({ nodeId: 'sfu-a', redisMesh: mockRedisMesh(), rooms: { [ARN]: room }, channelOwners: new Map([[ARN, 'sfu-a']]) });
    const tap = await pod.mgr.createTap({ arn: ARN, kinds: ['audio'], destination: { type: 'webhook-pcm', url: 'http://127.0.0.1:9/pcm' } });
    const s = pod.mgr.taps.get(tap.tapId);
    const firstProc = s.ffmpegProc;
    assert.ok(isRunning(firstProc));

    room.remove('pub', 'prod_audio_1');
    s.consumers[0].emit('producerclose');
    await waitFor(() => !isRunning(firstProc));

    room.set('pub', 'prod_audio_2', 'audio');
    pod.roomManager.emit('producerAdded', { roomId: ARN, producerId: 'prod_audio_2' });
    await waitFor(() => pod.mgr.listTaps(ARN)[0].state === 'active');
    const secondProc = pod.mgr.taps.get(tap.tapId).ffmpegProc;
    assert.notEqual(secondProc, firstProc);
    assert.ok(isRunning(secondProc));
    await pod.mgr.deleteTap(tap.tapId);
    await waitFor(() => !isRunning(secondProc));
  });

  it('a per-participant tap drops the child whose producer closed and starts one for the replacement', async () => {
    const room = makeRoom();
    room.set('alice', 'prod_audio_alice_1', 'audio');
    room.set('bob', 'prod_audio_bob', 'audio');
    const pod = makePod({ nodeId: 'sfu-a', redisMesh: mockRedisMesh(), rooms: { [ARN]: room }, channelOwners: new Map([[ARN, 'sfu-a']]) });
    const tap = await pod.mgr.createTap({ arn: ARN, kinds: ['audio'], destination: { type: 'webhook-pcm', url: 'http://127.0.0.1:9/pcm', perParticipant: true } });
    const s = pod.mgr.taps.get(tap.tapId);
    const aliceChild = s.children.get('prod_audio_alice_1');

    room.remove('alice', 'prod_audio_alice_1');
    aliceChild.consumers[0].emit('producerclose');
    assert.ok(!s.children.has('prod_audio_alice_1'), 'child removed at once, not at the next poll');
    await waitFor(() => !isRunning(aliceChild.ffmpegProc));

    room.set('alice', 'prod_audio_alice_2', 'audio');
    pod.roomManager.emit('producerAdded', { roomId: ARN, producerId: 'prod_audio_alice_2' });
    await waitFor(() => s.children.has('prod_audio_alice_2'));
    assert.deepEqual([...s.children.keys()].sort(), ['prod_audio_alice_2', 'prod_audio_bob']);
    await pod.mgr.deleteTap(tap.tapId);
  });

  it('a WHIP tap DELETEs its resource on producerclose and renegotiates for the replacement', async () => {
    const room = makeRoom();
    room.set('pub', 'prod_audio_1', 'audio');
    const posts = [];
    const deletes = [];
    const whipPost = async (url, offer) => {
      posts.push(offer);
      return { answerSdp: 'v=0\r\no=- 1 1 IN IP4 203.0.113.5\r\ns=-\r\nc=IN IP4 203.0.113.5\r\nt=0 0\r\nm=audio 5004 RTP/AVP 111\r\na=recvonly\r\n', locationUrl: `https://whip.example/r/${posts.length}` };
    };
    const whipDelete = async (loc) => { deletes.push(loc); return true; };
    const pod = makePod({ nodeId: 'sfu-a', redisMesh: mockRedisMesh(), rooms: { [ARN]: room }, channelOwners: new Map([[ARN, 'sfu-a']]), whipPost, whipDelete });
    const tap = await pod.mgr.createTap({ arn: ARN, kinds: ['audio'], destination: { type: 'whip', url: 'https://whip.example/ingest' } });
    room.remove('pub', 'prod_audio_1');
    pod.mgr.taps.get(tap.tapId).consumers[0].emit('producerclose');
    await waitFor(() => deletes.length === 1);
    assert.equal(deletes[0], 'https://whip.example/r/1');

    room.set('pub', 'prod_audio_2', 'audio');
    pod.roomManager.emit('producerAdded', { roomId: ARN, producerId: 'prod_audio_2' });
    await waitFor(() => pod.mgr.listTaps(ARN)[0].state === 'active');
    assert.equal(posts.length, 2);
    await pod.mgr.deleteTap(tap.tapId);
    assert.deepEqual(deletes, ['https://whip.example/r/1', 'https://whip.example/r/2']);
  });

  it('a missing ffmpeg binary never crashes the process and re-attach stops after the failure bound', async () => {
    spawnMode = 'enoent';
    const room = makeRoom();
    room.set('pub', 'prod_audio_1', 'audio');
    const pod = makePod({
      nodeId: 'sfu-a', redisMesh: mockRedisMesh(), rooms: { [ARN]: room }, channelOwners: new Map([[ARN, 'sfu-a']]),
      opts: { maxReattachFailures: 3 },
    });
    const spawnedBefore = procs.length;
    const tap = await pod.mgr.createTap({ arn: ARN, kinds: ['audio'], destination: { type: 'webhook-pcm', url: 'http://127.0.0.1:9/pcm' } });
    for (let i = 0; i < 10; i++) {
      await settle();
      pod.clock.offset += 120000; // skip the backoff
      await pod.mgr.restoreFromRedis();
    }
    const state = pod.mgr.listTaps(ARN)[0].state;
    assert.equal(state, 'failed');
    assert.equal(procs.length - spawnedBefore, 3, 'exactly maxReattachFailures spawn attempts');
    assert.ok(await pod.mgr.deleteTap(tap.tapId), 'a failed tap can still be deleted');
  });
});

// ── ownership ──────────────────────────────────────────────────────────────

describe('tap ownership across pods', () => {
  function cluster() {
    const redisMesh = mockRedisMesh();
    const room = makeRoom();
    room.set('pub', 'prod_audio_1', 'audio');
    // Both pods see the producer: sfu-a locally, sfu-b as a viewer pod.
    const rooms = { [ARN]: room };
    const channelOwners = new Map([[ARN, 'sfu-a']]);
    return { redisMesh, room, rooms, channelOwners };
  }
  const running = (...pods) => pods.filter((p) => p.mgr.taps.size > 0).map((p) => p.nodeId);
  const record = async (redisMesh, tapId) => redisMesh.client.hGetAll(`tap:${tapId}`);
  const pcm = { type: 'webhook-pcm', url: 'http://127.0.0.1:9/pcm' };

  it('persists the running pod as owner', async () => {
    const c = cluster();
    const a = makePod({ nodeId: 'sfu-a', ...c });
    const tap = await a.mgr.createTap({ arn: ARN, kinds: ['audio'], destination: pcm });
    const rec = await record(c.redisMesh, tap.tapId);
    assert.equal(rec.owner, 'sfu-a');
    assert.ok(Number(rec.ownerSeenAt) > 0);
    assert.ok(!('owner' in tap), 'the API body is unchanged');
    await a.mgr.stopAll();
  });

  it('after a restart only the channel-owning pod restores the tap (no duplicate on a viewer pod)', async () => {
    const c = cluster();
    const a1 = makePod({ nodeId: 'sfu-a', ...c });
    const tap = await a1.mgr.createTap({ arn: ARN, kinds: ['audio'], destination: pcm });
    a1.mgr.taps.clear(); // sfu-a crashed: nothing ran stopAll

    const b = makePod({ nodeId: 'sfu-b', ...c });
    const a2 = makePod({ nodeId: 'sfu-a', ...c });
    assert.equal(await b.mgr.restoreFromRedis(), 0, 'viewer pod does not run it');
    assert.equal(await a2.mgr.restoreFromRedis(), 1, 'restarted owner re-arms it');
    assert.deepEqual(running(a2, b), ['sfu-a']);
    assert.equal(a2.mgr.listTaps(ARN)[0].tapId, tap.tapId);
    await a2.mgr.stopAll();
  });

  it('when the owner pod is gone, the new channel owner adopts the tap only once the owner is stale', async () => {
    const c = cluster();
    const a = makePod({ nodeId: 'sfu-a', ...c });
    const tap = await a.mgr.createTap({ arn: ARN, kinds: ['audio'], destination: pcm });
    a.mgr.taps.clear(); // sfu-a died
    c.channelOwners.set(ARN, 'sfu-b'); // publisher reconnected to sfu-b

    const b = makePod({ nodeId: 'sfu-b', ...c });
    assert.equal(await b.mgr.restoreFromRedis(), 0, 'owner still fresh: wait');
    b.clock.offset = 61000;
    assert.equal(await b.mgr.restoreFromRedis(), 1, 'owner stale: adopt');
    assert.equal((await record(c.redisMesh, tap.tapId)).owner, 'sfu-b');
    await b.mgr.stopAll();
  });

  it('a drained pod keeps the record and releases it so the new owner adopts at once', async () => {
    const c = cluster();
    const a = makePod({ nodeId: 'sfu-a', ...c });
    const tap = await a.mgr.createTap({ arn: ARN, kinds: ['audio'], destination: pcm });
    const proc = a.mgr.taps.get(tap.tapId).ffmpegProc;
    await a.mgr.stopAll();
    await waitFor(() => !isRunning(proc));
    const rec = await record(c.redisMesh, tap.tapId);
    assert.equal(rec.tapId, tap.tapId, 'record survives drain');
    assert.equal(rec.owner, '');

    c.channelOwners.set(ARN, 'sfu-b');
    const b = makePod({ nodeId: 'sfu-b', ...c });
    assert.equal(await b.mgr.restoreFromRedis(), 1);
    assert.deepEqual(running(a, b), ['sfu-b']);
    await b.mgr.stopAll();
  });

  it('a pod whose copy was adopted elsewhere stops it at its next tick', async () => {
    const c = cluster();
    const a = makePod({ nodeId: 'sfu-a', ...c });
    const tap = await a.mgr.createTap({ arn: ARN, kinds: ['audio'], destination: pcm });
    const aProc = a.mgr.taps.get(tap.tapId).ffmpegProc;
    // sfu-a is cut off from Redis long enough to look dead; sfu-b takes the channel.
    c.channelOwners.set(ARN, 'sfu-b');
    const b = makePod({ nodeId: 'sfu-b', ...c });
    b.clock.offset = 61000;
    assert.equal(await b.mgr.restoreFromRedis(), 1);
    assert.deepEqual(running(a, b), ['sfu-a', 'sfu-b'], 'briefly two copies');
    await a.mgr.restoreFromRedis();
    assert.deepEqual(running(a, b), ['sfu-b'], 'sfu-a yielded');
    await waitFor(() => !isRunning(aProc));
    await b.mgr.stopAll();
  });

  it('a waiting tap for a channel another pod now owns is handed off to that pod', async () => {
    const c = cluster();
    const a = makePod({ nodeId: 'sfu-a', ...c });
    const tap = await a.mgr.createTap({ arn: ARN, kinds: ['audio'], destination: pcm });
    // The publisher leaves sfu-a and republishes on sfu-b.
    c.room.remove('pub', 'prod_audio_1');
    a.mgr.taps.get(tap.tapId).consumers[0].emit('producerclose');
    c.channelOwners.set(ARN, 'sfu-b');
    const b = makePod({ nodeId: 'sfu-b', ...c });
    assert.equal(await b.mgr.restoreFromRedis(), 0, 'sfu-a still owns the tap');

    await a.mgr.restoreFromRedis();
    assert.equal(a.mgr.taps.size, 0, 'sfu-a handed it off');
    assert.equal((await record(c.redisMesh, tap.tapId)).owner, '');

    c.room.set('pub', 'prod_audio_2', 'audio');
    assert.equal(await b.mgr.restoreFromRedis(), 1);
    assert.equal(b.mgr.listTaps(ARN)[0].state, 'active');
    assert.deepEqual(running(a, b), ['sfu-b']);
    await b.mgr.stopAll();
  });

  it('the channel owner adopts into waiting when no producer is up yet, then attaches on producerAdded', async () => {
    const c = cluster();
    const a = makePod({ nodeId: 'sfu-a', ...c });
    const tap = await a.mgr.createTap({ arn: ARN, kinds: ['audio'], destination: pcm });
    await a.mgr.stopAll();
    c.room.remove('pub', 'prod_audio_1');
    const a2 = makePod({ nodeId: 'sfu-a', ...c });
    assert.equal(await a2.mgr.restoreFromRedis(), 1);
    assert.equal(a2.mgr.listTaps(ARN)[0].state, 'waiting', 'listed and deletable while waiting');
    c.room.set('pub', 'prod_audio_2', 'audio');
    a2.roomManager.emit('producerAdded', { roomId: ARN, producerId: 'prod_audio_2' });
    await waitFor(() => a2.mgr.listTaps(ARN)[0].state === 'active');
    assert.equal(a2.mgr.listTaps(ARN)[0].tapId, tap.tapId);
    await a2.mgr.stopAll();
  });

  it('derives ownership from the MeshPipeManager node id and ownership fence when not injected', async () => {
    const c = cluster();
    const a = makePod({ nodeId: 'sfu-a', ...c, ownership: false });
    const b = makePod({ nodeId: 'sfu-b', ...c, ownership: false });
    for (const p of [a, b]) {
      p.meshPipeManager.nodeId = p.nodeId;
      p.meshPipeManager.ownershipFence = {
        fencingToken: (arn) => (c.channelOwners.get(arn) === p.nodeId ? 7 : null),
        readLeaseOwner: async (arn) => ({ nodeId: c.channelOwners.get(arn) || null }),
      };
    }
    const tap = await a.mgr.createTap({ arn: ARN, kinds: ['audio'], destination: pcm });
    assert.equal((await record(c.redisMesh, tap.tapId)).owner, 'sfu-a');
    a.mgr.taps.clear();
    assert.equal(await b.mgr.restoreFromRedis(), 0, 'not the channel owner');
    await a.mgr.stopAll();
  });
});
