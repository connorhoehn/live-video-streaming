'use strict';
/**
 * Cluster-wide viewer count (src/services/viewerCounts.js): local counting of
 * WHEP transports and HLS pollers, per-pod publication into one Redis hash
 * per channel, the cluster sum, expiry of a dead pod's count, coalesced
 * pushes with rounding at large counts, and peak viewers on the stream
 * session. The cross-pod cases run two instances against a throwaway
 * redis-server.
 *
 * Run: node --test test/services/viewer-counts.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createClient } = require('redis');
const { findRedisServer, startRedis } = require('../helpers/server-process');

const {
  ViewerCounts, viewerCountFields, displayCount, displayStep, countsKey,
} = require('../../src/services/viewerCounts');
const { keys: sessionKeys } = require('../../src/services/streamSessionStore');

const haveRedis = Boolean(findRedisServer());
const ARN = 'arn:local:ivs:channel/viewer-counts';

function clock(start = 1_000_000) {
  const c = { t: start, now: () => c.t, advance(ms) { c.t += ms; } };
  return c;
}

/** A transport map with `n` committed WHEP viewers on `arn` (keys k0..). */
function transportsWith(entries) {
  const m = new Map();
  let i = 0;
  for (const [arn, keys] of entries) {
    for (const key of keys) m.set(`t${i++}`, { type: 'consumer', roomId: arn, whepViewer: { key } });
  }
  return { transports: m };
}

function sink(arns) {
  const frames = [];
  return { frames, arns: () => arns, push: (arn, u) => frames.push({ arn, ...u }) };
}

describe('display rounding', () => {
  it('is exact below 1000 and three significant figures from there', () => {
    assert.equal(displayCount(0), 0);
    assert.equal(displayCount(999), 999);
    assert.equal(displayStep(999), 1);
    assert.equal(displayCount(1234), 1230);
    assert.equal(displayCount(12_345), 12_300);
    assert.equal(displayCount(123_456), 123_000);
    assert.equal(displayCount(1_234_567), 1_230_000);
    assert.equal(displayStep(100_000), 1000);
  });
});

describe('local counting (no shared store)', () => {
  it('counts committed WHEP transports once per viewer key, and ignores unmarked transports', () => {
    const tm = transportsWith([[ARN, ['member-a', 'member-a', 'transport:x']], ['arn:other', ['b']]]);
    tm.transports.set('publisher', { type: 'producer', roomId: ARN });
    tm.transports.set('negotiating', { type: 'consumer', roomId: ARN });
    const vc = new ViewerCounts({ nodeId: 'a', transportManager: tm });
    const local = vc.localCounts();
    assert.deepEqual(local.get(ARN), { whep: 2, hls: 0 });
    assert.deepEqual(local.get('arn:other'), { whep: 1, hls: 0 });
  });

  it('counts distinct HLS pollers seen within the window', () => {
    const c = clock();
    const vc = new ViewerCounts({ nodeId: 'a', hlsWindowMs: 30_000, now: c.now });
    vc.noteHlsViewer(ARN, 'v1');
    vc.noteHlsViewer(ARN, 'v1');
    vc.noteHlsViewer(ARN, 'v2');
    assert.deepEqual(vc.localCounts().get(ARN), { whep: 0, hls: 2 });
    c.advance(20_000);
    vc.noteHlsViewer(ARN, 'v2'); // still polling
    c.advance(15_000);           // v1 last seen 35 s ago
    assert.deepEqual(vc.localCounts().get(ARN), { whep: 0, hls: 1 });
    c.advance(31_000);
    assert.equal(vc.localCounts().has(ARN), false);
  });

  it('stops adding new HLS keys past the per-channel cap', () => {
    const vc = new ViewerCounts({ nodeId: 'a', hlsMaxPerChannel: 2 });
    for (const k of ['a', 'b', 'c', 'a']) vc.noteHlsViewer(ARN, k);
    assert.equal(vc.localCounts().get(ARN).hls, 2);
  });

  it('without any Redis the pod\'s own count is the channel count', async () => {
    const vc = new ViewerCounts({ nodeId: 'a', transportManager: transportsWith([[ARN, ['a', 'b']]]) });
    vc.noteHlsViewer(ARN, 'h');
    assert.deepEqual(await vc.getCounts(ARN), { total: 3, whep: 2, hls: 1 });
    assert.deepEqual(await viewerCountFields({ viewerCounts: vc }, ARN),
      { viewerCount: 3, viewerCountByTransport: { whep: 2, hls: 1 } });
    assert.equal(await vc.trackerView().getViewerCount(ARN), 3);
  });

  it('a configured Redis that is down reads as unmeasurable, not zero', async () => {
    const vc = new ViewerCounts({ nodeId: 'a', redis: { connected: false, client: null } });
    assert.equal(await vc.getCounts(ARN), null);
    assert.deepEqual(await viewerCountFields({ viewerCounts: vc }, ARN), { viewerCount: null });
    assert.deepEqual(await viewerCountFields({}, ARN), { viewerCount: null });
  });

  it('the tracker view feeds HLS adds into the window and ignores WHEP adds', async () => {
    const vc = new ViewerCounts({ nodeId: 'a' });
    const view = vc.trackerView();
    await view.addViewer(ARN, 'h1', 'hls');
    await view.addViewer(ARN, 'transport-1', 'whep');
    await view.removeViewer(ARN, 'h1', 'hls');
    assert.deepEqual(await view.getViewerCountsByKind(ARN), { total: 1, whep: 0, hls: 1 });
  });
});

describe('coalesced push', () => {
  it('sends the first value, then only changes, at most once per tick', async () => {
    const tm = transportsWith([]);
    const vc = new ViewerCounts({ nodeId: 'a', transportManager: tm });
    const s = sink([ARN]);
    vc.addSink(s);
    await vc.tick();
    assert.deepEqual(s.frames.map((f) => f.viewerCount), [0]);
    await vc.tick();
    assert.equal(s.frames.length, 1, 'unchanged value sends nothing');
    tm.transports.set('x', { type: 'consumer', roomId: ARN, whepViewer: { key: 'a' } });
    tm.transports.set('y', { type: 'consumer', roomId: ARN, whepViewer: { key: 'b' } });
    await vc.tick();
    assert.deepEqual(s.frames.map((f) => [f.arn, f.viewerCount, f.approximate]), [[ARN, 0, false], [ARN, 2, false]]);
    assert.deepEqual(vc.current(ARN).viewerCount, 2);
  });

  it('at large counts rounds, flags approximate, and ignores movement under one step', async () => {
    const c = clock();
    const vc = new ViewerCounts({ nodeId: 'a', now: c.now, hlsMaxPerChannel: 1_000_000 });
    const s = sink([ARN]);
    vc.addSink(s);
    let next = 0;
    const join = (n) => { for (let i = 0; i < n; i++) vc.noteHlsViewer(ARN, `v${next++}`); };
    join(123_456);
    await vc.tick();
    assert.deepEqual(s.frames.at(-1), { arn: ARN, viewerCount: 123_000, approximate: true, occurredAt: s.frames.at(-1).occurredAt });
    join(500); // 123,956: under one step (1000) from what was sent
    await vc.tick();
    assert.equal(s.frames.length, 1);
    join(600); // 124,556: a full step away
    await vc.tick();
    assert.equal(s.frames.length, 2);
    assert.equal(s.frames.at(-1).viewerCount, 125_000);
  });

  it('forgets a channel once no socket or viewer here cares about it', async () => {
    const arns = [ARN];
    const vc = new ViewerCounts({ nodeId: 'a' });
    vc.addSink({ arns: () => arns, push: () => {} });
    await vc.tick();
    assert.ok(vc.current(ARN));
    arns.pop();
    await vc.tick();
    assert.equal(vc.current(ARN), null);
  });
});

describe('across pods (throwaway redis-server)', { skip: !haveRedis && 'redis-server not on PATH' }, () => {
  let redisProc;
  let clients = [];
  const connect = async () => {
    const c = createClient({ url: redisProc.url });
    c.on('error', () => {});
    await c.connect();
    clients.push(c);
    return c;
  };

  before(async () => { redisProc = await startRedis(); });
  after(async () => {
    for (const c of clients) { try { await c.quit(); } catch (_) { /* gone */ } }
    clients = [];
    if (redisProc) await redisProc.stop();
  });
  beforeEach(async () => { const c = await connect(); await c.flushAll(); });

  it('each pod publishes its own count and every pod reads the sum', async () => {
    const c = clock(Date.now());
    const a = new ViewerCounts({ nodeId: 'pod-a', redis: await connect(), now: c.now, transportManager: transportsWith([[ARN, ['a1', 'a2']]]) });
    const b = new ViewerCounts({ nodeId: 'pod-b', redis: await connect(), now: c.now, transportManager: transportsWith([[ARN, ['b1']]]) });
    b.noteHlsViewer(ARN, 'h1');
    b.noteHlsViewer(ARN, 'h2');
    await a.publish();
    await b.publish();
    const expected = { total: 5, whep: 3, hls: 2 };
    assert.deepEqual(await a.getCounts(ARN), expected);
    assert.deepEqual(await b.getCounts(ARN), expected);
    const raw = await clients[0].hGetAll(countsKey(ARN));
    assert.deepEqual(Object.keys(raw).sort(), ['pod-a', 'pod-b']);
    const ttl = await clients[0].pTTL(countsKey(ARN));
    assert.ok(ttl > 0 && ttl <= a.staleMs, `key expiry ${ttl}`);
  });

  it('a pod that stops publishing drops out of the total once its entry is stale', async () => {
    const c = clock(Date.now());
    const a = new ViewerCounts({ nodeId: 'pod-a', redis: await connect(), now: c.now, transportManager: transportsWith([[ARN, ['a1']]]) });
    const dead = new ViewerCounts({ nodeId: 'pod-dead', redis: await connect(), now: c.now, transportManager: transportsWith([[ARN, ['d1', 'd2']]]) });
    await a.publish();
    await dead.publish();
    assert.equal((await a.getCounts(ARN)).total, 3);
    c.advance(a.staleMs + 1);
    await a.publish(); // the live pod keeps writing; the dead one does not
    assert.equal((await a.getCounts(ARN)).total, 1);
    await new Promise((r) => setTimeout(r, 20));
    const raw = await clients[0].hGetAll(countsKey(ARN));
    assert.deepEqual(Object.keys(raw), ['pod-a'], 'the stale field is deleted by the reader');
  });

  it('a pod whose viewers left withdraws its field; stop() withdraws everything', async () => {
    const tm = transportsWith([[ARN, ['a1']]]);
    const a = new ViewerCounts({ nodeId: 'pod-a', redis: await connect(), transportManager: tm });
    const b = new ViewerCounts({ nodeId: 'pod-b', redis: await connect(), transportManager: transportsWith([[ARN, ['b1']]]) });
    await a.publish();
    await b.publish();
    tm.transports.clear();
    await a.publish();
    assert.deepEqual(Object.keys(await clients[0].hGetAll(countsKey(ARN))), ['pod-b']);
    await b.stop();
    assert.equal(await clients[0].exists(countsKey(ARN)), 0);
  });

  it('pushes the cluster total to a pod that only has sockets for the channel', async () => {
    const viewerPod = new ViewerCounts({ nodeId: 'pod-a', redis: await connect(), transportManager: transportsWith([[ARN, ['a1', 'a2', 'a3']]]) });
    const socketPod = new ViewerCounts({ nodeId: 'pod-b', redis: await connect(), transportManager: transportsWith([]) });
    const s = sink([ARN]);
    socketPod.addSink(s);
    await viewerPod.tick();
    await socketPod.tick();
    assert.deepEqual(s.frames.map((f) => f.viewerCount), [3]);
    assert.ok(!(await clients[0].hExists(countsKey(ARN), 'pod-b')), 'a pod with no viewers writes nothing');
    const all = await socketPod.getAllCounts();
    assert.equal(all.get(ARN), 3);
  });

  it('raises peakViewers on the open stream session and never lowers it', async () => {
    const admin = clients[0];
    const streamId = 'st-000000000000000000000001';
    await admin.set(sessionKeys.currentKey(ARN), streamId);
    await admin.hSet(sessionKeys.sessionKey(ARN, streamId), { streamId, channelArn: ARN });
    const tm = transportsWith([[ARN, ['a', 'b', 'c']]]);
    const vc = new ViewerCounts({ nodeId: 'pod-a', redis: await connect(), transportManager: tm });
    await vc.tick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await admin.hGet(sessionKeys.sessionKey(ARN, streamId), 'peakViewers'), '3');
    tm.transports.delete('t0');
    await vc.tick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await admin.hGet(sessionKeys.sessionKey(ARN, streamId), 'peakViewers'), '3');
    // A second pod that saw a higher total (its own viewers plus these) wins.
    const other = new ViewerCounts({ nodeId: 'pod-b', redis: await connect(), transportManager: transportsWith([[ARN, ['x', 'y']]]) });
    await other.tick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await admin.hGet(sessionKeys.sessionKey(ARN, streamId), 'peakViewers'), '4');
    // A closed session is left alone.
    await admin.hSet(sessionKeys.sessionKey(ARN, streamId), { endTime: new Date().toISOString() });
    tm.transports.set('more', { type: 'consumer', roomId: ARN, whepViewer: { key: 'z' } });
    tm.transports.set('more2', { type: 'consumer', roomId: ARN, whepViewer: { key: 'z2' } });
    tm.transports.set('more3', { type: 'consumer', roomId: ARN, whepViewer: { key: 'z3' } });
    await vc.tick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await admin.hGet(sessionKeys.sessionKey(ARN, streamId), 'peakViewers'), '4');
  });
});
