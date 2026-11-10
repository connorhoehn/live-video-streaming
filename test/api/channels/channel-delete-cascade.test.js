'use strict';
/**
 * DELETE /api/channels/:arn tears the channel down on this pod.
 *
 * Before: the route guarded on `transportManager.closeRoomTransports`, which
 * did not exist, so publishers kept publishing and viewers kept watching a
 * deleted channel. It also removed `<recordingDir>/<arn's dir>` before checking
 * the channel existed, and an arn of '..' passes the directory-name filter,
 * so an operator call could remove the recording root's parent. It also left
 * the channel's taps running, so their ffmpeg processes and plain transports
 * outlived the channel. Its chat history, slow-mode setting and ban list
 * stayed in Redis.
 *
 * Uses the real TransportManager over a fake mediasoup router.
 *
 * Run: node --test test/api/channels/channel-delete-cascade.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

const ADMIN = 'channel-delete-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
process.env.REAPER_TICK_INTERVAL_MS = '30000';

const TransportManager = require('../../../src/managers/TransportManager');
const ChatHub = require('../../../src/chat/ChatHub');
const { slowModeKey } = require('../../../src/chat/chatLimits');
const apiRouter = require('../../../src/handlers/api/index');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/del-a';
const OTHER = 'arn:aws:ivs:us-east-1:000000000000:channel/del-b';
const UNKNOWN = 'arn:aws:ivs:us-east-1:000000000000:channel/del-missing';
const safe = (arn) => arn.replace(/[^a-zA-Z0-9._-]/g, '_');

let nextId = 1;
function fakeTransport() {
  const closeHandlers = [];
  let closed = false;
  return {
    id: `t-${nextId++}`,
    iceParameters: {}, iceCandidates: [], dtlsParameters: {},
    on() {},
    observer: { once(ev, fn) { if (ev === 'close') closeHandlers.push(fn); } },
    close() {
      if (closed) return;
      closed = true;
      for (const h of closeHandlers) h();
    },
    get closed() { return closed; },
    async setMaxIncomingBitrate() {},
    async setMinOutgoingBitrate() {},
    async setMaxOutgoingBitrate() {},
  };
}

const made = new Map();
const router = {
  id: 'router-1',
  canConsume: () => true,
  createWebRtcTransport: async () => { const t = fakeTransport(); made.set(t.id, t); return t; },
};

// The recording root sits below a scratch dir we own, so a delete that
// escapes the root is visible (and harmless) here.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-chan-del-'));
const recRoot = path.join(scratch, 'recordings');
for (const arn of [ARN, OTHER, UNKNOWN]) fs.mkdirSync(path.join(recRoot, safe(arn), 'r1'), { recursive: true });
fs.writeFileSync(path.join(scratch, 'sentinel'), 'keep');

const known = new Set([ARN, OTHER, '..']);
const deletedFromStore = [];
// TapManager stand-in with the same listTaps(arn) / deleteTap(tapId) contract.
const taps = new Map([
  ['tap_a1', { tapId: 'tap_a1', arn: ARN }],
  ['tap_a2', { tapId: 'tap_a2', arn: ARN }],
  ['tap_b1', { tapId: 'tap_b1', arn: OTHER }],
]);
const tapManager = {
  listTaps: (arn) => [...taps.values()].filter((t) => !arn || t.arn === arn),
  deleteTap: async (id) => taps.delete(id),
};
// Connected Redis mesh with the commands ChatHub uses here.
const kv = new Map();
const chatMesh = {
  connected: true,
  client: {
    async get(k) { return kv.has(k) ? kv.get(k) : null; },
    async set(k, v) { kv.set(k, String(v)); return 'OK'; },
    async del(keys) {
      let n = 0;
      for (const k of [].concat(keys)) if (kv.delete(k)) n += 1;
      return n;
    },
    async rPush(k, v) { const l = kv.get(k) || []; l.push(v); kv.set(k, l); return l.length; },
    async lTrim() { return 'OK'; },
    async sAdd(k, v) { const st = kv.get(k) || new Set(); st.add(v); kv.set(k, st); return 1; },
    async sMembers(k) { return [...(kv.get(k) || [])]; },
  },
};
const chatHub = new ChatHub({ redisMesh: chatMesh });

let tm;
let server;

before(async () => {
  tm = new TransportManager(router, {});
  if (tm._reaper) tm._reaper.stop();
  const app = express();
  app.use('/api', apiRouter({
    channelStore: {
      get: async (arn) => (known.has(arn) ? { arn } : null),
      resolveByKey: async () => null,
      delete: async (arn) => { deletedFromStore.push(arn); return known.delete(arn); },
    },
    roomManager: { getRoom: () => null },
    transportManager: tm,
    tapManager,
    chatHub,
    recordingManager: { outputDir: recRoot, stopRecording: async () => {}, listRecordings: async () => [] },
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
});

after(async () => {
  await new Promise((r) => server.close(r));
  if (tm._reaper) tm._reaper.stop();
  fs.rmSync(scratch, { recursive: true, force: true });
});

// Raw path so the client does not normalise '..' segments away.
function del(rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: server.address().port, path: rawPath, method: 'DELETE',
      headers: { authorization: `Bearer ${ADMIN}` },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end();
  });
}

describe('DELETE /api/channels/:arn', () => {
  it('setup: both channels have chat history, slow mode and bans', async () => {
    // Runs first: the next test deletes ARN.
    for (const arn of [ARN, OTHER]) {
      await chatHub.setSlowMode(arn, 30);
      await chatHub._persist(arn, { Type: 'MESSAGE', Id: `m-${arn}` });
      await chatMesh.client.sAdd(`chatbans:${arn}`, 'troll');
      await chatMesh.client.set(`chatban:${arn}:troll`, 'meta');
    }
    const keysFor = (arn) => [slowModeKey(arn), chatHub._arnKey(arn), `chatbans:${arn}`, `chatban:${arn}:troll`];
    assert.ok(keysFor(ARN).every((k) => kv.has(k)), 'fixture seeded');
    assert.equal(await chatHub.getSlowMode(ARN), 30);
  });

  it("closes the channel's publisher and viewer transports, and only those", async () => {
    const pub = await tm.createProducerTransport({ roomId: ARN, participantId: 'p' });
    const sub = await tm.createConsumerTransport({ roomId: ARN, participantId: 'v' });
    const keep = await tm.createProducerTransport({ roomId: OTHER, participantId: 'p2' });

    assert.equal(await del(`/api/channels/${encodeURIComponent(ARN)}`), 204);

    assert.equal(made.get(pub.id).closed, true, 'publisher transport closed');
    assert.equal(made.get(sub.id).closed, true, 'viewer transport closed');
    assert.equal(made.get(keep.id).closed, false, 'other channel untouched');
    assert.equal(tm.hasTransportForArn(ARN), false);
    assert.equal(tm.hasTransportForArn(OTHER), true);
    assert.equal(fs.existsSync(path.join(recRoot, safe(ARN))), false, 'recording dir removed');
    assert.equal(fs.existsSync(path.join(recRoot, safe(OTHER))), true, "other channel's recordings kept");
  });

  it("deletes the channel's chat history, slow mode and bans, and only those", async () => {
    for (const k of [slowModeKey(ARN), chatHub._arnKey(ARN), `chatbans:${ARN}`, `chatban:${ARN}:troll`]) {
      assert.equal(kv.has(k), false, `${k} deleted`);
    }
    assert.equal(await chatHub.getSlowMode(ARN), 0, "this pod's slow-mode copy cleared too");
    for (const k of [slowModeKey(OTHER), chatHub._arnKey(OTHER), `chatbans:${OTHER}`, `chatban:${OTHER}:troll`]) {
      assert.equal(kv.has(k), true, `${k} kept`);
    }
  });

  it("deletes the channel's taps, and only those", async () => {
    // The first test already deleted ARN; its taps went with it.
    assert.deepEqual([...taps.keys()], ['tap_b1']);
  });

  it('an unknown channel is 404 and nothing is torn down or removed', async () => {
    const t = await tm.createProducerTransport({ roomId: UNKNOWN, participantId: 'p' });
    assert.equal(await del(`/api/channels/${encodeURIComponent(UNKNOWN)}`), 404);
    assert.equal(made.get(t.id).closed, false);
    assert.equal(fs.existsSync(path.join(recRoot, safe(UNKNOWN), 'r1')), true);
    assert.ok(!deletedFromStore.includes(UNKNOWN));
  });

  it("an arn of '..' never removes the recording root's parent", async () => {
    assert.equal(await del('/api/channels/%2E%2E'), 204);
    assert.equal(fs.readFileSync(path.join(scratch, 'sentinel'), 'utf8'), 'keep');
    assert.equal(fs.existsSync(path.join(recRoot, safe(OTHER))), true);
  });
});
