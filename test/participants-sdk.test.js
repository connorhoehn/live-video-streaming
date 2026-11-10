'use strict';
/**
 * @connorhoehn/lvs-client's participant resource and publish control against
 * the real server code, in process: the channels router (participants,
 * participant-tokens, WHIP over the inert media rig of
 * test/api/channels/whipRig.js), the real stage WebSocket server, the real
 * participant tracker, publish-control store and watcher, on a throwaway
 * redis-server. Proves the SDK's wire format and behaviour against what the
 * server actually does:
 *
 *   - the SDK's attribute bounds refuse exactly what the mint route refuses
 *   - a token minted through the SDK carries its attributes to the
 *     participant resource and to a viewer's remote participant
 *   - LVS records the SDK version from the WHIP header and the stage socket
 *   - a participant token reads the reduced view and cannot revoke
 *   - an owner revoke reaches the publisher's client over the stage socket:
 *     its publish is released without a DELETE, it keeps its stage socket,
 *     a later publish is refused with LVS_PUBLISH_REVOKED and not retried,
 *     and a viewer sees the remote participant marked
 *   - a grant lets it publish again, the WHIP asking for a fresh token
 *
 * Run: node test/run-unit-tests.js test/participants-sdk.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const express = require('express');
const WebSocket = require('ws');
const { createClient } = require('redis');
const { findRedisServer, startRedis } = require('./helpers/server-process');
const { makeWhipRig, OFFER } = require('./api/channels/whipRig');

delete process.env.ADMIN_TOKEN;
delete process.env.OPS_TOKEN;
delete process.env.JWT_SECRET;
delete process.env.LVS_PICKOFF_SECRET;
delete process.env.INSECURE_DEV_MODE;
process.env.RATE_LIMIT_PROFILE = 'internal-test';

const channelsRouter = require('../src/api/channels/index');
const stageWsServer = require('../src/ws/stageWsServer');
const ChannelStore = require('../src/services/channelStore');
const StreamEventsHub = require('../src/ws/streamEvents');
const { ParticipantStore, ParticipantTracker } = require('../src/services/participantStore');
const { PublishControl } = require('../src/services/publishControl');
const PublishControlWatcher = require('../src/workers/publishControlWatcher');

const haveRedis = Boolean(findRedisServer());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Enough of RTCPeerConnection for WhipPublisher: offers the rig's fixture SDP. */
class FixturePeerConnection {
  constructor() {
    this.iceGatheringState = 'complete';
    this.connectionState = 'new';
    this.localDescription = null;
    this.closed = false;
    this.senders = [];
    FixturePeerConnection.instances.push(this);
  }
  addTrack(track) { const s = { track, replaceTrack(t) { this.track = t; } }; this.senders.push(s); return s; }
  addTransceiver(track) { return { sender: this.addTrack(track) }; }
  getSenders() { return [...this.senders]; }
  async createOffer() { return { type: 'offer', sdp: OFFER }; }
  async setLocalDescription(d) { this.localDescription = d; }
  async setRemoteDescription(d) { this.remoteDescription = d; }
  async getStats() { return { forEach() {} }; }
  addEventListener() {}
  removeEventListener() {}
  close() { this.closed = true; }
}
FixturePeerConnection.instances = [];

function fakeTrack(kind) {
  return { kind, id: `${kind}-${Math.random().toString(36).slice(2, 8)}`, enabled: true, readyState: 'live', stop() {}, addEventListener() {}, removeEventListener() {} };
}

/** fetch that records every request (method, url, headers). */
function recordingFetch() {
  const calls = [];
  const fn = (url, init = {}) => {
    calls.push({ url: String(url), method: (init.method || 'GET').toUpperCase(), headers: { ...(init.headers || {}) } });
    return fetch(url, init);
  };
  fn.calls = calls;
  return fn;
}

function waitFor(emitter, event, pred = () => true, ms = 3000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { emitter.off(event, on); reject(new Error(`timed out waiting for ${event}`)); }, ms);
    function on(e) {
      if (!pred(e)) return;
      clearTimeout(t);
      emitter.off(event, on);
      resolve(e);
    }
    emitter.on(event, on);
  });
}

let sdk;
let redisProc;
let pod;

async function startPod() {
  const client = createClient({ url: redisProc.url });
  await client.connect();
  const rig = makeWhipRig();
  const mesh = { client, connected: true };
  const transportEvents = new EventEmitter();
  const deps = {
    nodeId: 'pod-sdk',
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
    webhookDispatcher: { async emit() {} },
    metricsManager: {},
  };
  deps.publishControl = new PublishControl({ redisMesh: mesh, nodeId: 'pod-sdk' });
  deps.publishControlWatcher = new PublishControlWatcher({ publishControl: deps.publishControl, transportManager: rig.transportManager });
  deps.publishControlWatcher.start();
  deps.participants = new ParticipantTracker({ store: new ParticipantStore({ getClient: () => client }), deps, heartbeatMs: 200 });
  deps.participants.observeTransports({ on: transportEvents.on.bind(transportEvents), transports: rig.transportManager.transports });
  const app = express();
  app.use('/api/channels', channelsRouter(deps));
  const server = http.createServer(app);
  const wss = stageWsServer.attach(server, {
    streamEventsHub: deps.streamEventsHub,
    roomManager: deps.roomManager,
    transportManager: deps.transportManager,
    nodeId: deps.nodeId,
  });
  deps.participants.attachStageSockets(wss);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { client, rig, deps, server, wss, endpoint: `http://127.0.0.1:${server.address().port}` };
}

before(async () => {
  sdk = await import('../packages/lvs-client/src/index.js');
  if (!haveRedis) return;
  redisProc = await startRedis();
  pod = await startPod();
});

after(async () => {
  if (pod) {
    pod.deps.participants.stop();
    pod.deps.publishControlWatcher.stop();
    for (const ws of pod.wss.clients) ws.terminate();
    pod.wss.close();
    await new Promise((r) => pod.server.close(r));
    await pod.client.quit().catch(() => {});
  }
  if (redisProc) await redisProc.stop();
});

describe('lvs-client participants and publish control against the server', { skip: !haveRedis && 'redis-server not on PATH' }, () => {
  const clients = [];
  after(async () => {
    for (const c of clients) { await c.leave().catch(() => {}); c.destroy(); }
    // Let the server finish the writes the last publish and the leaves started.
    await sleep(100);
  });

  function stageClient(token, opts = {}) {
    const fetchImpl = recordingFetch();
    const c = new sdk.LvsClient({
      endpoint: pod.endpoint,
      token,
      WebSocketImpl: WebSocket,
      RTCPeerConnectionImpl: FixturePeerConnection,
      fetchImpl,
      autoSubscribe: false,
      simulcast: false,
      audioLevelHz: 0,
      qualityHz: 0,
      ...opts,
    });
    c.on('error', () => {});
    c.fetchCalls = fetchImpl.calls;
    clients.push(c);
    return c;
  }

  it('the SDK attribute bounds refuse exactly what the mint route refuses', async () => {
    const ch = await pod.deps.channelStore.create({ name: `sdk-attr-${Date.now()}` });
    const many = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, '']));
    const cases = [
      { k: 'x'.repeat(1023) },
      { k: 'x'.repeat(1024) },
      { k: 'é'.repeat(511) },
      { k: 'é'.repeat(512) },
      { ['a'.repeat(128)]: '' },
      { ['a'.repeat(129)]: '' },
      { ['é'.repeat(64)]: '' },
      { ['é'.repeat(65)]: '' },
      many(64),
      many(65),
      { '': 'x' },
      { 'a\tb': 'x' },
      { n: 5 },
      ['a'],
    ];
    for (const attributes of cases) {
      let sdkRefused = false;
      try { sdk.validateParticipantAttributes(attributes); } catch (err) {
        assert.ok(err instanceof sdk.LvsAttributesError);
        sdkRefused = true;
      }
      const res = await fetch(`${pod.endpoint}/api/channels/${encodeURIComponent(ch.arn)}/participant-tokens`, {
        method: 'POST',
        headers: { authorization: `Bearer ${ch.streamKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'subscriber', attributes }),
      });
      assert.equal(sdkRefused, res.status === 400, `${JSON.stringify(attributes).slice(0, 60)}: sdk ${sdkRefused}, server ${res.status}`);
    }
  });

  it('attributes, SDK version, reduced view, revoke over the stage socket, refusal, grant', async () => {
    const ch = await pod.deps.channelStore.create({ name: `sdk-pc-${Date.now()}` });
    const owner = new sdk.LvsParticipantsClient({ endpoint: pod.endpoint, channelArn: ch.arn, token: ch.streamKey });

    // Mint through the SDK, with attributes.
    const minted = await owner.createParticipantToken({ role: 'publisher', participantId: 'guest-1', displayName: 'Guest', attributes: { seat: 'guest' } });
    assert.deepEqual(minted.participantToken.attributes, { seat: 'guest' });
    const guestToken = minted.participantToken.token;
    const viewerToken = (await owner.createParticipantToken({ role: 'subscriber', participantId: 'viewer-1' })).participantToken.token;

    const tokenCalls = [];
    const guest = stageClient(guestToken, { getAuthToken: async (ctx) => { tokenCalls.push(ctx); return guestToken; } });
    assert.deepEqual(guest.localParticipant.attributes, { seat: 'guest' });
    await guest.connect();
    await guest.publishCamera({ audio: fakeTrack('audio'), video: fakeTrack('video') });
    const whip = guest.fetchCalls.find((c) => c.method === 'POST' && /\/whip\?/.test(c.url));
    assert.equal(whip.headers['X-LVS-SDK-Version'], sdk.SDK_VERSION);

    // A viewer joining now gets the guest, with its attributes, from the subscribed snapshot.
    const viewer = stageClient(viewerToken);
    assert.equal(viewer.canPublish, false, 'a subscriber token');
    await viewer.connect();
    const remote = viewer.participants().find((p) => p.id === 'guest-1');
    assert.ok(remote, 'the guest is in the viewer roster');
    assert.equal(remote.attributes.seat, 'guest');
    assert.equal(remote.attributes.displayName, 'Guest');

    // The owner-level view: attributes and the SDK version LVS recorded.
    await sleep(20);
    await pod.deps.participants.flush(ch.arn);
    const page = await owner.listParticipants({ filterByPublished: true });
    assert.equal(page.nextToken, null);
    const rec = page.participants.find((p) => p.participantId === 'guest-1');
    assert.ok(rec, JSON.stringify(page));
    assert.deepEqual(rec.attributes, { seat: 'guest' });
    assert.equal(rec.sdkVersion, sdk.SDK_VERSION);
    assert.equal(rec.state, 'CONNECTED');
    assert.equal(rec.publishRevoked, false);
    assert.equal(rec.connections.whip, 1);
    assert.ok(rec.connections.stageSocket >= 1);

    // A participant token reads the reduced view and cannot revoke.
    const own = await guest.getParticipant('guest-1');
    assert.equal(own.participantId, 'guest-1');
    assert.equal('publishRevoked' in own, false);
    assert.equal('sdkVersion' in own, false);
    await assert.rejects(guest.revokePublish('viewer-1'), (err) => err.code === 'LVS_FORBIDDEN' && err.status === 403);
    await assert.rejects(owner.getParticipant('nobody'), (err) => err.code === 'LVS_NOT_FOUND');

    // Revoke: reaches the guest over its stage socket.
    const guestRevoked = waitFor(guest, 'publishRevoked');
    const viewerSaw = waitFor(viewer, 'publishRevoked');
    const r = await owner.revokePublish('guest-1', { reason: 'off topic' });
    assert.equal(r.changed, true);
    assert.equal(r.publishPermission.state, 'revoked');
    const ev = await guestRevoked;
    assert.equal(ev.isLocal, true);
    assert.equal(ev.reason, 'off topic');
    assert.equal(guest.publishRevoked, true);
    assert.equal(guest.canPublish, false);
    assert.equal(guest.localParticipant.tracks.length, 0);
    assert.equal(guest.fetchCalls.filter((c) => c.method === 'DELETE').length, 0, 'no DELETE for a transport LVS closed');
    assert.equal(guest.connectionState, 'connected', 'still in the stage, viewing');
    const producerTransports = [...pod.rig.transportManager.transports.values()].filter((e) => e.type === 'producer');
    assert.equal(producerTransports.length, 0, 'LVS closed the publisher transport');
    const seen = await viewerSaw;
    assert.equal(seen.isLocal, false);
    assert.equal(seen.participantId, 'guest-1');
    assert.equal(seen.participant, remote);
    assert.equal(remote.publishRevoked, true);

    // A publish now is refused for good: one POST, typed error.
    const postsBefore = guest.fetchCalls.filter((c) => c.method === 'POST' && /\/whip\?/.test(c.url)).length;
    await assert.rejects(guest.publishCamera({ audio: fakeTrack('audio') }),
      (err) => err.code === 'LVS_PUBLISH_REVOKED' && err.status === 403 && err.final === true);
    await sleep(50);
    assert.equal(guest.fetchCalls.filter((c) => c.method === 'POST' && /\/whip\?/.test(c.url)).length, postsBefore + 1);

    // Grant: announced, and the next WHIP asks for a fresh token and succeeds.
    const granted = waitFor(guest, 'publishGranted');
    const g = await owner.grantPublish('guest-1');
    assert.equal(g.changed, true);
    assert.equal((await granted).isLocal, true);
    assert.equal(guest.canPublish, true);
    tokenCalls.length = 0;
    await guest.publishCamera({ audio: fakeTrack('audio') });
    assert.deepEqual(tokenCalls[0], { forceRefresh: true, reason: 'publish-granted' });
    assert.equal([...pod.rig.transportManager.transports.values()].filter((e) => e.type === 'producer').length, 1);
  });
});
