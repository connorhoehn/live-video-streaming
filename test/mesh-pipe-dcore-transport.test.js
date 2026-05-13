/**
 * Regression guard for Phase F: MeshPipeManager dual-transport (HTTP +
 * distributed-core PeerMessageDispatcher).
 *
 * Verifies:
 *   - Without peerMessaging+peerDispatcher: useDcorePeer is false; outbound
 *     RPC paths go through makeHttpRequest. (Unchanged baseline behavior.)
 *   - With both wired and USE_DCORE_PEER_MESSAGING=true: outbound RPC goes
 *     through PeerMessaging.requestPeer/sendToPeer; the dispatcher receives
 *     handler registrations for mesh.pipe.{handshake,produce,reset}.
 *   - With both wired but USE_DCORE_PEER_MESSAGING UNSET: still HTTP. The
 *     env flag is the explicit opt-in switch, default off.
 *
 * Run with: node test/mesh-pipe-dcore-transport.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

// Mock makeHttpRequest before requiring MeshPipeManager. Capture every call
// so the test can verify which transport was chosen.
let httpCalls = [];
const httpModulePath = path.resolve(__dirname, '../src/utils/http.js');

const Module = require('module');
const origLoad = Module._load;
Module._load = function patched(request, parent, ...rest) {
  if (request === '../utils/http' || request.endsWith('/utils/http')) {
    return {
      makeHttpRequest: async (opts, body) => {
        httpCalls.push({ opts, body });
        if (opts.path === '/api/mesh/pipe/handshake') {
          return JSON.stringify({ transportId: 't-remote', ip: '10.0.0.2', port: 40000, srtpParameters: null });
        }
        if (opts.path === '/api/mesh/pipe/produce') {
          return JSON.stringify({ id: body.id });
        }
        return '{}';
      },
    };
  }
  return origLoad.call(this, request, parent, ...rest);
};
delete require.cache[require.resolve('../src/mesh/MeshPipeManager')];
const MeshPipeManager = require('../src/mesh/MeshPipeManager');

function makeMockTransportManager() {
  return {
    createPipeTransport: async () => ({
      id: 't-local', ip: '10.0.0.1', port: 40010, srtpParameters: null
    }),
    connectPipeTransport: async () => {},
    getPipeTransport: () => ({ transport: {
      consume: async ({ producerId }) => ({
        id: `pipe-${producerId}`, kind: 'video',
        rtpParameters: { codecs: [] }, producerPaused: false,
      }),
      observer: { once: () => {} },
      closed: false,
      close: () => {},
    }}),
    pipeTransports: new Map(),
  };
}

function makeMockPeerMessaging() {
  const calls = { requestPeer: [], sendToPeer: [], started: false };
  return {
    _calls: calls,
    start() { calls.started = true; },
    stop() { calls.started = false; },
    async requestPeer(peerId, topic, payload, opts) {
      calls.requestPeer.push({ peerId, topic, payload, opts });
      if (topic === 'mesh.pipe.handshake') {
        return { transportId: 't-remote', ip: '10.0.0.2', port: 40000, srtpParameters: null };
      }
      if (topic === 'mesh.pipe.produce') {
        return { id: payload.id };
      }
      return {};
    },
    async sendToPeer(peerId, topic, payload) {
      calls.sendToPeer.push({ peerId, topic, payload });
    },
  };
}

function makeMockPeerDispatcher() {
  const calls = { handle: [], handleRequest: [], started: false };
  return {
    _calls: calls,
    handle(topic, fn) { calls.handle.push({ topic, fn }); },
    handleRequest(topic, fn) { calls.handleRequest.push({ topic, fn }); },
    start() { calls.started = true; },
    stop() { calls.started = false; },
  };
}

function makeMockCoordination(members) {
  return {
    isConnected: () => true,
    async getMembers() { return members; },
    async getMember(id) { return members.find(m => m.id === id) || null; },
  };
}

const PEERS = [
  { id: 'sfu-0', host: '10.0.0.1', port: 3001 },
  { id: 'sfu-1', host: '10.0.0.2', port: 3001 },
];

function makeManager({ peerMessaging, peerDispatcher, useDcoreFlag } = {}) {
  if (useDcoreFlag) process.env.USE_DCORE_PEER_MESSAGING = 'true';
  else delete process.env.USE_DCORE_PEER_MESSAGING;
  return new MeshPipeManager({
    nodeId: 'sfu-0',
    router: { id: 'router-test' },
    transportManager: makeMockTransportManager(),
    coordination: makeMockCoordination(PEERS),
    listenIp: '10.0.0.1',
    announcedIp: '10.0.0.1',
    peerMessaging: peerMessaging || null,
    peerDispatcher: peerDispatcher || null,
  });
}

async function runTest(name, fn) {
  httpCalls = [];
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────

async function testNoPeerMessagingFallsBackToHttp() {
  const mgr = makeManager({ useDcoreFlag: true }); // flag set but no messaging
  assert.strictEqual(mgr.useDcorePeer, false, 'flag alone is not enough — peerMessaging must be present');

  const fakeProducer = { id: 'prod-a' };
  await mgr.fanOutProducer({ producer: fakeProducer, roomId: 'arn:test', participantId: 'p1' });

  const produceCalls = httpCalls.filter(c => c.opts.path === '/api/mesh/pipe/produce');
  assert.ok(produceCalls.length >= 1, 'HTTP produce POST must have been issued');
}

async function testWithDispatcherButFlagOffStaysHttp() {
  const pm = makeMockPeerMessaging();
  const pd = makeMockPeerDispatcher();
  const mgr = makeManager({ peerMessaging: pm, peerDispatcher: pd, useDcoreFlag: false });
  assert.strictEqual(mgr.useDcorePeer, false, 'no env flag → HTTP path');

  const fakeProducer = { id: 'prod-b' };
  await mgr.fanOutProducer({ producer: fakeProducer, roomId: 'arn:test', participantId: 'p1' });
  assert.strictEqual(pm._calls.requestPeer.length, 0, 'must NOT use peerMessaging when flag off');
  const produceCalls = httpCalls.filter(c => c.opts.path === '/api/mesh/pipe/produce');
  assert.ok(produceCalls.length >= 1, 'HTTP produce POST must have been issued');
}

async function testWithDispatcherAndFlagOnUsesDcore() {
  const pm = makeMockPeerMessaging();
  const pd = makeMockPeerDispatcher();
  const mgr = makeManager({ peerMessaging: pm, peerDispatcher: pd, useDcoreFlag: true });
  assert.strictEqual(mgr.useDcorePeer, true);

  // start() must register handlers BEFORE peerDispatcher.start() runs.
  mgr.start();
  try {
    const topics = pd._calls.handleRequest.map(c => c.topic).concat(pd._calls.handle.map(c => c.topic));
    assert.ok(topics.includes('mesh.pipe.handshake'), 'handshake handler registered');
    assert.ok(topics.includes('mesh.pipe.produce'), 'produce handler registered');
    assert.ok(topics.includes('mesh.pipe.reset'), 'reset handler registered');
    assert.strictEqual(pd._calls.started, true, 'peerDispatcher.start() was called');

    // Outbound produce uses peerMessaging.requestPeer, not HTTP.
    const fakeProducer = { id: 'prod-c' };
    await mgr.fanOutProducer({ producer: fakeProducer, roomId: 'arn:test', participantId: 'p1' });
    assert.ok(
      pm._calls.requestPeer.some(c => c.topic === 'mesh.pipe.produce'),
      'produce must go via peerMessaging.requestPeer'
    );
    const produceHttpCalls = httpCalls.filter(c => c.opts.path === '/api/mesh/pipe/produce');
    assert.strictEqual(produceHttpCalls.length, 0, 'must NOT use HTTP for produce in dcore mode');

    // Reset broadcast also rides peerMessaging.sendToPeer.
    pm._calls.sendToPeer.length = 0;
    await mgr._broadcastReset();
    assert.ok(
      pm._calls.sendToPeer.some(c => c.topic === 'mesh.pipe.reset'),
      'reset broadcast must go via peerMessaging.sendToPeer in dcore mode'
    );
  } finally {
    mgr.stop();
  }
}

async function testEnsurePipeUsesDispatcherInDcoreMode() {
  const pm = makeMockPeerMessaging();
  const pd = makeMockPeerDispatcher();
  const mgr = makeManager({ peerMessaging: pm, peerDispatcher: pd, useDcoreFlag: true });

  await mgr.ensurePipe({ id: 'sfu-1', host: '10.0.0.2', port: 3001 });
  assert.ok(
    pm._calls.requestPeer.some(c => c.topic === 'mesh.pipe.handshake'),
    'handshake must go via peerMessaging.requestPeer'
  );
  const handshakeHttp = httpCalls.filter(c => c.opts.path === '/api/mesh/pipe/handshake');
  assert.strictEqual(handshakeHttp.length, 0, 'no HTTP handshake in dcore mode');
}

async function main() {
  console.log('\n=== MeshPipeManager dual-transport (Phase F) ===');
  const cases = [
    ['flag-only without peerMessaging falls back to HTTP', testNoPeerMessagingFallsBackToHttp],
    ['both peerMessaging+dispatcher but USE_DCORE_PEER_MESSAGING unset → HTTP', testWithDispatcherButFlagOffStaysHttp],
    ['both wired + flag on → registers handlers + outbound dcore', testWithDispatcherAndFlagOnUsesDcore],
    ['ensurePipe handshake uses dispatcher in dcore mode', testEnsurePipeUsesDispatcherInDcoreMode],
  ];
  const results = [];
  for (const [name, fn] of cases) {
    results.push(await runTest(name, fn));
  }
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  delete process.env.USE_DCORE_PEER_MESSAGING;
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => { console.error('crashed:', err); process.exit(2); });
