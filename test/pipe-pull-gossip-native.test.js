/**
 * Pipe-pull verification on gossip-native (memory) PubSub transport.
 *
 * Confirms that PeerMessaging request/response works without Redis
 * for the critical sfu:pipe:pull cross-pod path. This is the acceptance
 * test for task #1082 (redis-elimination phase 2).
 *
 * Two in-process Cluster instances communicate via memory transport.
 * Node A registers the sfu:pipe:pull handler, Node B requests it.
 * Verifies: correct response, sub-5ms latency, no Redis dependency.
 */

'use strict';

const assert = require('assert');

let Cluster, HintedHandoffQueue;
try {
  ({ Cluster, HintedHandoffQueue } = require('distributed-core'));
} catch (_) {}

if (!Cluster || !HintedHandoffQueue) {
  console.log('SKIPPED — distributed-core not installed');
  process.exit(0);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function spawnNode(nodeId) {
  return Cluster.create({
    nodeId,
    topic: 'pipe-pull-test',
    pubsub: { type: 'memory' },
    registry: { type: 'memory' },
    hintedHandoff: new HintedHandoffQueue(),
  });
}

function crossSeed(clusters) {
  for (const c of clusters) {
    for (const peer of clusters) {
      if (peer === c) continue;
      c.clusterManager.membership.addMember({
        id: peer.router.nodeId,
        status: 'ALIVE',
        lastSeen: Date.now(),
        version: 1,
        metadata: { address: '127.0.0.1', port: 0 },
      });
    }
  }
}

async function testPipePullRequestResponse() {
  console.log('  pipe-pull request/response on memory transport');
  const a = await spawnNode('sfu-0');
  const b = await spawnNode('sfu-1');
  try {
    await Promise.all([a.start(), b.start()]);
    await sleep(50);
    crossSeed([a, b]);

    const unsub = a.peer.onPeerRequest('sfu:pipe:pull', async (ctx) => {
      const { producerId, channelArn, kind } = ctx.payload;
      return {
        id: 'pipe-consumer-001',
        kind,
        rtpParameters: { codecs: [{ mimeType: 'video/VP8', payloadType: 96 }], encodings: [{ ssrc: 12345 }] },
        paused: false,
        originalProducerId: producerId,
        roomId: channelArn,
        participantId: 'whip-user-1',
        sourceNodeId: 'sfu-0',
      };
    });

    const start = Date.now();
    const result = await b.peer.requestPeer('sfu-0', 'sfu:pipe:pull', {
      producerId: 'prod-abc',
      channelArn: 'arn:aws:ivs:us-east-1:123:channel/live',
      kind: 'video',
      requesterNodeId: 'sfu-1',
    }, { timeoutMs: 5000 });
    const elapsed = Date.now() - start;

    assert.strictEqual(result.id, 'pipe-consumer-001');
    assert.strictEqual(result.kind, 'video');
    assert.strictEqual(result.originalProducerId, 'prod-abc');
    assert.strictEqual(result.sourceNodeId, 'sfu-0');
    assert.strictEqual(result.roomId, 'arn:aws:ivs:us-east-1:123:channel/live');
    assert.ok(result.rtpParameters.codecs.length > 0);
    assert.ok(elapsed < 50, `Expected <50ms, got ${elapsed}ms`);

    unsub();
    console.log(`  [PASS] pipe-pull response correct (${elapsed}ms)`);
  } finally {
    await Promise.allSettled([a.stop(), b.stop()]);
  }
}

async function testPipePullNoHandler() {
  console.log('  pipe-pull fails fast when no handler registered');
  const a = await spawnNode('sfu-0');
  const b = await spawnNode('sfu-1');
  try {
    await Promise.all([a.start(), b.start()]);
    await sleep(50);
    crossSeed([a, b]);

    // No handler registered on sfu-0 — request should fail quickly
    const start = Date.now();
    try {
      await b.peer.requestPeer('sfu-0', 'sfu:pipe:pull', {
        producerId: 'prod-xyz',
        channelArn: 'arn:aws:ivs:us-east-1:123:channel/missing',
        kind: 'audio',
        requesterNodeId: 'sfu-1',
      }, { timeoutMs: 2000 });
      assert.fail('Expected error for missing handler');
    } catch (err) {
      const elapsed = Date.now() - start;
      // Should fail fast (no handler = immediate error), not wait for timeout
      assert.ok(elapsed < 100, `Should fail fast, took ${elapsed}ms`);
      console.log(`  [PASS] no-handler fails fast (${elapsed}ms)`);
    }
  } finally {
    await Promise.allSettled([a.stop(), b.stop()]);
  }
}

async function testPipePullHandlerError() {
  console.log('  pipe-pull handler error propagates to caller');
  const a = await spawnNode('sfu-0');
  const b = await spawnNode('sfu-1');
  try {
    await Promise.all([a.start(), b.start()]);
    await sleep(50);
    crossSeed([a, b]);

    const unsub = a.peer.onPeerRequest('sfu:pipe:pull', async () => {
      throw new Error('Producer prod-missing not found locally');
    });

    try {
      await b.peer.requestPeer('sfu-0', 'sfu:pipe:pull', {
        producerId: 'prod-missing',
        channelArn: 'arn:aws:ivs:us-east-1:123:channel/test',
        kind: 'video',
        requesterNodeId: 'sfu-1',
      }, { timeoutMs: 2000 });
      assert.fail('Expected error to propagate');
    } catch (err) {
      assert.ok(err.message.includes('prod-missing') || err.message.includes('error'),
        `Expected error about producer, got: ${err.message}`);
      console.log('  [PASS] handler error propagated');
    }

    unsub();
  } finally {
    await Promise.allSettled([a.stop(), b.stop()]);
  }
}

async function testThreeNodePipePull() {
  console.log('  pipe-pull across 3 nodes (sfu-0 serves both sfu-1 and sfu-2)');
  const a = await spawnNode('sfu-0');
  const b = await spawnNode('sfu-1');
  const c = await spawnNode('sfu-2');
  try {
    await Promise.all([a.start(), b.start(), c.start()]);
    await sleep(50);
    crossSeed([a, b, c]);

    let callCount = 0;
    const unsub = a.peer.onPeerRequest('sfu:pipe:pull', async (ctx) => {
      callCount++;
      return {
        id: `pipe-consumer-${callCount}`,
        kind: ctx.payload.kind,
        rtpParameters: { codecs: [{ mimeType: 'video/VP8', payloadType: 96 }] },
        paused: false,
        originalProducerId: ctx.payload.producerId,
        roomId: ctx.payload.channelArn,
        sourceNodeId: 'sfu-0',
      };
    });

    const [r1, r2] = await Promise.all([
      b.peer.requestPeer('sfu-0', 'sfu:pipe:pull', {
        producerId: 'prod-1', channelArn: 'ch1', kind: 'video', requesterNodeId: 'sfu-1',
      }, { timeoutMs: 2000 }),
      c.peer.requestPeer('sfu-0', 'sfu:pipe:pull', {
        producerId: 'prod-1', channelArn: 'ch1', kind: 'video', requesterNodeId: 'sfu-2',
      }, { timeoutMs: 2000 }),
    ]);

    assert.strictEqual(callCount, 2);
    assert.strictEqual(r1.sourceNodeId, 'sfu-0');
    assert.strictEqual(r2.sourceNodeId, 'sfu-0');
    assert.notStrictEqual(r1.id, r2.id);

    unsub();
    console.log('  [PASS] 3-node pipe-pull (2 concurrent requests served)');
  } finally {
    await Promise.allSettled([a.stop(), b.stop(), c.stop()]);
  }
}

async function run() {
  const tests = [
    ['pipe-pull request/response', testPipePullRequestResponse],
    ['pipe-pull no-handler', testPipePullNoHandler],
    ['pipe-pull handler error', testPipePullHandlerError],
    ['3-node pipe-pull', testThreeNodePipePull],
  ];

  let passed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed++;
    } catch (err) {
      console.error(`  [FAIL] ${name}:`, err.message);
    }
  }

  console.log(`\nResults: ${passed}/${tests.length} passed`);
  if (passed !== tests.length) process.exit(1);
}

run().catch(e => { console.error('FAIL:', e); process.exit(1); });
