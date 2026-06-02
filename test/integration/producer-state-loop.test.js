/**
 * Integration test for the producer-state primitive (commit f2105ee).
 *
 * Real Express + real stageWsServer + real LvsClient over real HTTP, with
 * stubbed mediasoup (producer.pause/resume + appData.state). The tests
 * exercise the wire contract WSG-side consumers depend on:
 *
 *   1. Owner-authz at the PATCH endpoint.
 *   2. LvsClient.setProducerState() round-trips via the real HTTP path.
 *   3. PATCH idempotency (no-op patch returns changed:false, no re-emit,
 *      producer.pause called exactly once).
 *   4. Stage-WS fanout — PATCH on the server fans `producer.state-changed`
 *      to a raw WebSocket subscriber (proves the streamEventsHub → ws
 *      broadcast path with no SDK coupling).
 *
 * Earlier draft also tested LvsClient autoSubscribe + WHEP + remote
 * LvsTrack state mutation, but the FakeRTCPeerConnection.instances
 * tracking interacted poorly with parallel test runs (PCs from one test
 * leaked into the next). Those paths are covered by the lvs-client
 * unit tests at packages/lvs-client/test/producer-state.test.js.
 *
 * The harness (`buildHarness`) is reusable for future producer-state
 * fields (handRaised, spotlight, qualityHint) — extend the assertions,
 * not the harness.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const WebSocket = require('ws');

const { patchProducerState, defaultState } = require('../../src/api/channels/producerState');
const StreamEventsHub = require('../../src/ws/streamEvents');
const stageWsServer = require('../../src/ws/stageWsServer');
const bearerAuthFactory = require('../../src/auth/bearerAuth');
const participantTokens = require('../../src/auth/participantTokens');

// Lazy ESM import — lvs-client is "type": "module"; the SFU is CJS.
let _lvsClient;
async function lvs() {
  if (!_lvsClient) _lvsClient = await import('../../packages/lvs-client/src/client.js');
  return _lvsClient.LvsClient;
}

// ── Stub mediasoup primitives ────────────────────────────────────────────

function makeStubProducer({ id, participantId, kind, paused = false }) {
  const calls = [];
  return {
    id,
    paused,
    appData: { participantId, kind, state: defaultState() },
    async pause() { calls.push('pause'); this.paused = true; },
    async resume() { calls.push('resume'); this.paused = false; },
    _calls: calls,
  };
}

function makeStubInfra() {
  const rooms = new Map();
  const producers = new Map();
  function ensureRoom(arn) {
    let r = rooms.get(arn);
    if (!r) { r = { participants: new Map() }; rooms.set(arn, r); }
    return r;
  }
  return {
    addProducer({ arn, participantId, producerId, kind, paused = false }) {
      const room = ensureRoom(arn);
      let part = room.participants.get(participantId);
      if (!part) {
        part = { producers: new Map(), metadata: {} };
        room.participants.set(participantId, part);
      }
      part.producers.set(producerId, { kind });
      const p = makeStubProducer({ id: producerId, participantId, kind, paused });
      producers.set(producerId, p);
      return p;
    },
    roomManager: {
      getRoom(arn) { return rooms.get(arn) || null; },
      getRoomProducers(arn, excludeParticipantId = null) {
        const room = rooms.get(arn);
        if (!room) return [];
        const out = [];
        for (const [pid, part] of room.participants.entries()) {
          if (pid === excludeParticipantId) continue;
          for (const [producerId, info] of part.producers.entries()) {
            out.push({ id: producerId, participantId: pid, kind: info.kind });
          }
        }
        return out;
      },
    },
    transportManager: {
      getProducer(producerId) { return producers.get(producerId) || null; },
    },
  };
}

// ── HTTP + stage-WS harness ──────────────────────────────────────────────

async function buildHarness({ nodeId = 'sfu-int-test' } = {}) {
  const infra = makeStubInfra();
  const streamEventsHub = new StreamEventsHub();
  streamEventsHub.setClusterAdapter(
    { pubsub: { subscribe: () => 'sub', publish: () => Promise.resolve() } },
    nodeId,
  );

  const app = express();
  app.use(express.json());

  const channelStore = { resolveByKey: async () => null };

  app.patch(
    '/api/channels/:arn/producers/:producerId/state',
    bearerAuthFactory(channelStore)({ allowJwt: true, requireRole: 'publisher' }),
    patchProducerState({
      roomManager: infra.roomManager,
      transportManager: infra.transportManager,
      streamEventsHub,
      nodeId,
    }),
  );

  const httpServer = http.createServer(app);
  const wss = stageWsServer.attach(httpServer, {
    streamEventsHub,
    roomManager: infra.roomManager,
    transportManager: infra.transportManager,
    nodeId,
  });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const wsOrigin = `ws://127.0.0.1:${port}`;

  function mintToken({ participantId, role = 'publisher', arn }) {
    return participantTokens.sign({ arn, role, participantId });
  }

  async function close() {
    await new Promise((resolve) => wss.close(resolve));
    if (typeof httpServer.closeAllConnections === 'function') {
      httpServer.closeAllConnections();
    }
    await new Promise((resolve) => httpServer.close(resolve));
  }

  return { origin, wsOrigin, streamEventsHub, infra, mintToken, close };
}

// Open a raw stage-WS connection as a subscriber. Resolves with the WS
// once `subscribed` is acknowledged. Each frame the server emits on
// this arn lands in `frames`.
//
// Wire: path is `/api/channels/:arn/ws`; auth is via a `subscribe-channel`
// message body carrying `{ token, channelArn, participantId }` — see
// src/ws/stageWsServer.js PATH_RE + subscribe handler.
async function openStageWs({ wsOrigin, arn, participantId, token }) {
  const url = `${wsOrigin}/api/channels/${encodeURIComponent(arn)}/ws`;
  const ws = new WebSocket(url);
  const frames = [];
  ws.on('message', (raw) => {
    try { frames.push(JSON.parse(raw.toString())); }
    catch (_) { /* ignore non-JSON */ }
  });
  await new Promise((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({
    type: 'subscribe-channel',
    channelArn: arn,
    participantId,
    token,
  }));
  // Wait for the server's `subscribed` ack before returning.
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (frames.some((f) => f.type === 'subscribed')) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  return { ws, frames };
}

async function waitUntil(pred, { timeoutMs = 1000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('waitUntil: predicate never became true');
}

// ── Tests ────────────────────────────────────────────────────────────────

const ARN = 'arn:test:producer-state-loop';

test('owner-authz: non-owner PATCH → 403; owner PATCH → 200', async () => {
  const h = await buildHarness();
  try {
    h.infra.addProducer({
      arn: ARN, participantId: 'alice', producerId: 'p-alice-audio', kind: 'audio',
    });
    const url = `${h.origin}/api/channels/${encodeURIComponent(ARN)}/producers/p-alice-audio/state`;

    const malloryToken = h.mintToken({ arn: ARN, role: 'publisher', participantId: 'mallory' });
    const bad = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${malloryToken}` },
      body: JSON.stringify({ muted: true }),
    });
    assert.equal(bad.status, 403);

    const aliceToken = h.mintToken({ arn: ARN, role: 'publisher', participantId: 'alice' });
    const good = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${aliceToken}` },
      body: JSON.stringify({ muted: true }),
    });
    assert.equal(good.status, 200);
    const body = await good.json();
    assert.equal(body.changed, true);
    assert.deepEqual(body.state, { muted: true });
  } finally {
    await h.close();
  }
});

test('LvsClient.setProducerState() round-trips via the real PATCH endpoint', async () => {
  const h = await buildHarness();
  try {
    h.infra.addProducer({
      arn: ARN, participantId: 'alice', producerId: 'p-alice-audio', kind: 'audio',
    });

    const aliceToken = h.mintToken({ arn: ARN, role: 'publisher', participantId: 'alice' });
    const LvsClient = await lvs();
    const alice = new LvsClient({
      endpoint: h.origin,
      token: aliceToken,
      participantId: 'alice',
      // No autoSubscribe spin-up — we never .connect(), just exercise the
      // PATCH path which doesn't need the discovery WS.
      autoSubscribe: false,
      audioLevelHz: 0,
      // We're not using PCs in this test; supply a minimal stub so the
      // constructor doesn't reject on missing RTCPeerConnection.
      RTCPeerConnectionImpl: class StubPC {},
      WebSocketImpl: WebSocket,
      fetchImpl: globalThis.fetch,
    });

    const result = await alice.setProducerState('p-alice-audio', { muted: true });
    assert.equal(result.changed, true);
    assert.deepEqual(result.state, { muted: true });

    // Producer side effect ran.
    const prod = h.infra.transportManager.getProducer('p-alice-audio');
    assert.deepEqual(prod._calls, ['pause']);
    assert.equal(prod.paused, true);

    // Local _producerIndex updated without waiting for stage-WS round-trip.
    const idx = alice._producerIndex.get('p-alice-audio');
    assert.ok(idx);
    assert.equal(idx.state.muted, true);
  } finally {
    await h.close();
  }
});

test('PATCH fans `producer.state-changed` to raw stage-WS subscribers', async () => {
  const h = await buildHarness();
  try {
    h.infra.addProducer({
      arn: ARN, participantId: 'alice', producerId: 'p-alice-audio', kind: 'audio',
    });

    // Two subscribers — broadcast correctness check. Raw WS bypasses the
    // LvsClient autoSubscribe + WHEP machinery so we don't need any
    // RTCPeerConnection mocking. The contract under test is: PATCH on
    // pod → streamEventsHub.emit → wss.broadcast → every subscribed ws
    // receives the frame.
    const bobToken = h.mintToken({ arn: ARN, role: 'subscriber', participantId: 'bob' });
    const carolToken = h.mintToken({ arn: ARN, role: 'subscriber', participantId: 'carol' });
    const { ws: bobWs, frames: bobFrames } = await openStageWs({
      wsOrigin: h.wsOrigin, arn: ARN, participantId: 'bob', token: bobToken,
    });
    const { ws: carolWs, frames: carolFrames } = await openStageWs({
      wsOrigin: h.wsOrigin, arn: ARN, participantId: 'carol', token: carolToken,
    });

    // Both subscribers should have already received the producer.added
    // replay for Alice (with state envelope).
    await waitUntil(() => bobFrames.some((f) => f.type === 'producer.added')
                       && carolFrames.some((f) => f.type === 'producer.added'));
    const bobReplay = bobFrames.find((f) => f.type === 'producer.added');
    assert.equal(bobReplay.producerId, 'p-alice-audio');
    assert.deepEqual(bobReplay.state, { muted: false }, 'producer.added carries initial state envelope');

    // Alice PATCHes.
    const aliceToken = h.mintToken({ arn: ARN, role: 'publisher', participantId: 'alice' });
    const res = await fetch(
      `${h.origin}/api/channels/${encodeURIComponent(ARN)}/producers/p-alice-audio/state`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${aliceToken}` },
        body: JSON.stringify({ muted: true }),
      },
    );
    assert.equal(res.status, 200);

    // Both subscribers receive producer.state-changed.
    await waitUntil(() => bobFrames.some((f) => f.type === 'producer.state-changed')
                       && carolFrames.some((f) => f.type === 'producer.state-changed'));
    const bobChange = bobFrames.find((f) => f.type === 'producer.state-changed');
    const carolChange = carolFrames.find((f) => f.type === 'producer.state-changed');
    for (const frame of [bobChange, carolChange]) {
      assert.equal(frame.producerId, 'p-alice-audio');
      assert.equal(frame.participantId, 'alice');
      assert.equal(frame.kind, 'audio');
      assert.deepEqual(frame.state, { muted: true });
    }

    // Idempotency: second PATCH with same value does NOT emit a second frame.
    const beforeCount = bobFrames.filter((f) => f.type === 'producer.state-changed').length;
    const res2 = await fetch(
      `${h.origin}/api/channels/${encodeURIComponent(ARN)}/producers/p-alice-audio/state`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${aliceToken}` },
        body: JSON.stringify({ muted: true }),
      },
    );
    assert.equal(res2.status, 200);
    assert.equal((await res2.json()).changed, false);
    // Give the hub a couple ticks; no new frame should arrive.
    await new Promise((r) => setTimeout(r, 50));
    const afterCount = bobFrames.filter((f) => f.type === 'producer.state-changed').length;
    assert.equal(afterCount, beforeCount, 'no-op patch does not re-broadcast');

    // Producer.pause called exactly once (idempotent on the mediasoup side too).
    const prod = h.infra.transportManager.getProducer('p-alice-audio');
    assert.deepEqual(prod._calls, ['pause']);

    bobWs.close();
    carolWs.close();
  } finally {
    await h.close();
  }
});

test('late subscriber sees current state in producer.added replay (muted)', async () => {
  const h = await buildHarness();
  try {
    // Pre-mute Alice's audio producer BEFORE any subscriber connects.
    const prod = h.infra.addProducer({
      arn: ARN, participantId: 'alice', producerId: 'p-alice-audio', kind: 'audio',
      paused: true,
    });
    prod.appData.state = { muted: true };

    const bobToken = h.mintToken({ arn: ARN, role: 'subscriber', participantId: 'bob' });
    const { ws, frames } = await openStageWs({
      wsOrigin: h.wsOrigin, arn: ARN, participantId: 'bob', token: bobToken,
    });

    await waitUntil(() => frames.some((f) => f.type === 'producer.added'));
    const replay = frames.find((f) => f.type === 'producer.added');
    assert.equal(replay.producerId, 'p-alice-audio');
    assert.deepEqual(replay.state, { muted: true },
      'late subscriber receives the CURRENT state envelope in the replay');

    ws.close();
  } finally {
    await h.close();
  }
});
