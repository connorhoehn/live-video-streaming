/**
 * Regression guard: MeshPipeManager outbound RPC rides distributed-core
 * PeerMessaging. The legacy HTTP fan-out path (POST /api/mesh/pipe/*) was
 * removed in hub#1007 — this file used to assert dual-transport gating via
 * `USE_DCORE_PEER_MESSAGING`; now it asserts the single-transport contract:
 *
 *   - Without peerMessaging+peerDispatcher: outbound RPC throws (no HTTP
 *     fallback exists). Pipe creation is impossible.
 *   - With peerMessaging+peerDispatcher: handshake/produce/reset handlers
 *     are registered on the dispatcher; outbound _sendProduceRpc and
 *     _sendResetTo route through PeerMessaging.requestPeer/sendToPeer.
 *
 * Run with: node test/mesh-pipe-dcore-transport.test.js
 */

'use strict';

const assert = require('assert');
const MeshPipeManager = require('../src/mesh/MeshPipeManager.js');

function makeMockPeerMessaging() {
  const calls = { requestPeer: [], sendToPeer: [] };
  return {
    requestPeer: async (peerId, topic, payload, opts) => {
      calls.requestPeer.push({ peerId, topic, payload, opts });
      if (topic === 'mesh.pipe.handshake') {
        return { transportId: 'remote-t', ip: '127.0.0.1', port: 9999, srtpParameters: null };
      }
      if (topic === 'mesh.pipe.produce') {
        return { id: 'piped-' + payload.originalProducerId };
      }
      return null;
    },
    sendToPeer: async (peerId, topic, payload) => {
      calls.sendToPeer.push({ peerId, topic, payload });
    },
    _calls: calls,
  };
}

function makeMockPeerDispatcher() {
  const handlers = new Map();
  return {
    handleRequest: (topic, fn) => { handlers.set(topic, { kind: 'request', fn }); },
    handle: (topic, fn) => { handlers.set(topic, { kind: 'oneway', fn }); },
    start: () => { /* no-op */ },
    _handlers: handlers,
  };
}

function makeMockCoordination(members) {
  return {
    isConnected: () => true,
    getMembers: async () => members,
    getMember: async (id) => members.find((m) => m.id === id) || null,
  };
}

function makeManager({ peerMessaging, peerDispatcher } = {}) {
  return new MeshPipeManager({
    nodeId: 'sfu-self',
    router: null,
    transportManager: { /* unused in these tests */ },
    redisMesh: null,
    coordination: makeMockCoordination([
      { id: 'sfu-self', host: '10.0.0.1', port: 3000 },
      { id: 'sfu-peer', host: '10.0.0.2', port: 3000 },
    ]),
    peerMessaging,
    peerDispatcher,
  });
}

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  ok — ${name}`);
  } catch (err) {
    console.error(`  FAIL — ${name}\n    ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

async function testWithoutPeerMessagingProduceThrows() {
  const mgr = makeManager(); // no peerMessaging, no dispatcher
  await assert.rejects(
    () => mgr._sendProduceRpc({ id: 'sfu-peer', host: '10.0.0.2', port: 3000 }, { foo: 'bar' }),
    /peerMessaging required/,
  );
}

async function testWithDispatcherRegistersHandlers() {
  const peerMessaging = makeMockPeerMessaging();
  const peerDispatcher = makeMockPeerDispatcher();
  const mgr = makeManager({ peerMessaging, peerDispatcher });
  mgr.start();
  assert.ok(peerDispatcher._handlers.has('mesh.pipe.handshake'), 'handshake handler registered');
  assert.ok(peerDispatcher._handlers.has('mesh.pipe.produce'), 'produce handler registered');
  assert.ok(peerDispatcher._handlers.has('mesh.pipe.reset'), 'reset handler registered');
  assert.strictEqual(peerDispatcher._handlers.get('mesh.pipe.handshake').kind, 'request');
  assert.strictEqual(peerDispatcher._handlers.get('mesh.pipe.reset').kind, 'oneway');
  mgr.stop();
}

async function testSendProduceRpcRoutesViaPeerMessaging() {
  const peerMessaging = makeMockPeerMessaging();
  const peerDispatcher = makeMockPeerDispatcher();
  const mgr = makeManager({ peerMessaging, peerDispatcher });

  const result = await mgr._sendProduceRpc(
    { id: 'sfu-peer', host: '10.0.0.2', port: 3000 },
    { originalProducerId: 'p1', sourceNodeId: 'sfu-self', kind: 'video' },
  );
  assert.deepStrictEqual(result, { id: 'piped-p1' });
  assert.strictEqual(peerMessaging._calls.requestPeer.length, 1);
  assert.strictEqual(peerMessaging._calls.requestPeer[0].topic, 'mesh.pipe.produce');
  assert.strictEqual(peerMessaging._calls.requestPeer[0].peerId, 'sfu-peer');
}

async function testSendResetRoutesViaPeerMessaging() {
  const peerMessaging = makeMockPeerMessaging();
  const peerDispatcher = makeMockPeerDispatcher();
  const mgr = makeManager({ peerMessaging, peerDispatcher });

  await mgr._sendResetTo('sfu-peer');
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(peerMessaging._calls.sendToPeer.length, 1);
  assert.strictEqual(peerMessaging._calls.sendToPeer[0].topic, 'mesh.pipe.reset');
  assert.deepStrictEqual(peerMessaging._calls.sendToPeer[0].payload, { sourceNodeId: 'sfu-self' });
}

async function testBroadcastResetRoutesViaPeerMessaging() {
  const peerMessaging = makeMockPeerMessaging();
  const peerDispatcher = makeMockPeerDispatcher();
  const mgr = makeManager({ peerMessaging, peerDispatcher });

  await mgr._broadcastReset();
  await new Promise((r) => setImmediate(r));
  // One peer (sfu-peer) — self is excluded.
  assert.strictEqual(peerMessaging._calls.sendToPeer.length, 1);
  assert.strictEqual(peerMessaging._calls.sendToPeer[0].peerId, 'sfu-peer');
  assert.strictEqual(peerMessaging._calls.sendToPeer[0].topic, 'mesh.pipe.reset');
}

async function main() {
  console.log('mesh-pipe dispatcher transport (single-transport, hub#1007):');
  const cases = [
    ['without peerMessaging — _sendProduceRpc rejects (no HTTP fallback)', testWithoutPeerMessagingProduceThrows],
    ['start() registers mesh.pipe.{handshake,produce,reset} on dispatcher', testWithDispatcherRegistersHandlers],
    ['_sendProduceRpc routes through PeerMessaging.requestPeer', testSendProduceRpcRoutesViaPeerMessaging],
    ['_sendResetTo routes through PeerMessaging.sendToPeer', testSendResetRoutesViaPeerMessaging],
    ['_broadcastReset routes through PeerMessaging.sendToPeer (per peer)', testBroadcastResetRoutesViaPeerMessaging],
  ];
  for (const [name, fn] of cases) {
    await runTest(name, fn);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
