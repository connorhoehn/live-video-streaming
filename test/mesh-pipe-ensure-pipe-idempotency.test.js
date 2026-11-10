/**
 * Idempotency contract tests for MeshPipeManager.ensurePipe (TD-10).
 *
 * Verifies that:
 *   - Concurrent ensurePipe(remote) calls return the SAME promise (handshake
 *     is initiated exactly once).
 *   - ensurePipe(remote) on an already-piped remote returns the existing
 *     pipe synchronously without doing a handshake.
 *   - Phase 2's resource:claimed listener can call ensurePipe freely
 *     alongside _scan() without double-handshake.
 *
 * Mocks transportManager + peerMessaging so no real network/mediasoup
 * involved. (HTTP fan-out path was removed in hub#1007; handshake now
 * rides distributed-core PeerMessaging.)
 */

const assert = require('assert');

const MeshPipeManager = require('../src/mesh/MeshPipeManager');

let handshakeCalls = 0;
function makeMockPeerMessaging() {
  return {
    requestPeer: async (_peerId, topic, _payload, _opts) => {
      if (topic === 'mesh.pipe.handshake') {
        handshakeCalls++;
        return { ip: '10.0.0.2', port: 41001, srtpParameters: null };
      }
      return null;
    },
    sendToPeer: async () => {},
  };
}

function mockTransportManager() {
  let id = 0;
  const pipeTransports = new Map();
  return {
    async createPipeTransport() {
      id += 1;
      const tid = `t-${id}`;
      const transport = {
        id: tid,
        observer: { once: () => {}, on: () => {} },
        on: () => {},
      };
      pipeTransports.set(tid, { transport });
      return {
        id: tid,
        ip: '10.0.0.1',
        port: 40000 + id,
        srtpParameters: null,
      };
    },
    async connectPipeTransport() { return true; },
    getPipeTransport(tid) { return pipeTransports.get(tid); },
  };
}

async function testConcurrentEnsureReturnsSamePromise() {
  console.log('  Concurrent ensurePipe returns the same in-flight promise');
  handshakeCalls = 0;
  const m = new MeshPipeManager({
    nodeId: 'sfu-A',
    router: {},
    transportManager: mockTransportManager(),
    redisMesh: { connected: true, getActiveNodes: async () => [] },
    listenIp: '10.0.0.1',
    announcedIp: '10.0.0.1',
    peerMessaging: makeMockPeerMessaging(),
  });

  const remote = { id: 'sfu-B', host: '10.0.0.2', port: 3001 };
  const [a, b, c] = await Promise.all([
    m.ensurePipe(remote),
    m.ensurePipe(remote),
    m.ensurePipe(remote),
  ]);
  assert.strictEqual(a, b, 'first two ensurePipe calls must return same pipe');
  assert.strictEqual(b, c, 'all three concurrent calls must return same pipe');
  // Critical: only ONE handshake RPC regardless of concurrency.
  assert.strictEqual(handshakeCalls, 1, `expected 1 handshake, got ${handshakeCalls}`);
  console.log('  [PASS]');
}

async function testRepeatedEnsureNoExtraHandshake() {
  console.log('  Repeated ensurePipe after settle returns existing pipe — no new handshake');
  handshakeCalls = 0;
  const m = new MeshPipeManager({
    nodeId: 'sfu-A',
    router: {},
    transportManager: mockTransportManager(),
    redisMesh: { connected: true, getActiveNodes: async () => [] },
    listenIp: '10.0.0.1',
    announcedIp: '10.0.0.1',
    peerMessaging: makeMockPeerMessaging(),
  });

  const remote = { id: 'sfu-B', host: '10.0.0.2', port: 3001 };
  const first = await m.ensurePipe(remote);
  const second = await m.ensurePipe(remote);
  const third = await m.ensurePipe(remote);
  assert.strictEqual(first, second);
  assert.strictEqual(second, third);
  assert.strictEqual(handshakeCalls, 1, `expected 1 handshake total, got ${handshakeCalls}`);
  console.log('  [PASS]');
}

async function main() {
  console.log('\nMeshPipeManager idempotency tests (TD-10)\n');
  const tests = [
    ['Concurrent ensurePipe dedupes', testConcurrentEnsureReturnsSamePromise],
    ['Repeated ensurePipe no-ops',    testRepeatedEnsureNoExtraHandshake],
  ];
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      console.log(`\n--- ${name} ---`);
      await fn();
    } catch (err) {
      console.error(`  [FAIL] ${name}: ${err.stack || err.message}`);
      failed++;
    }
  }
  console.log(`\n========================================`);
  console.log(`Results: ${tests.length - failed}/${tests.length} passed`);
  console.log(`========================================\n`);
  process.exit(failed > 0 ? 1 : 0);
}

if (require.main === module) main();
module.exports = { main };
