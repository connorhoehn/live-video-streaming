/**
 * Regression guard for MeshPipeManager.handleRemoteProduce idempotency.
 *
 * Without the guard, a duplicate POST to /api/mesh/pipe/produce (caused
 * by source-side retries, gossip-driven re-fanout, or HTTP retransmit)
 * would call pipeTransport.produce({id: X}) twice and trigger mediasoup's
 *
 *   "Channel request handler with ID <X> already exists [method:transport.produce]"
 *
 * — which was the load-bearing defect blocking dcore-mode cross-pod media
 * (.agent/DCORE-FLIP-FINDINGS-2026-05-12.md, defect 2).
 *
 * Run with: node test/mesh-pipe-remote-produce-idempotency.test.js
 */

'use strict';

const assert = require('assert');
const MeshPipeManager = require('../src/mesh/MeshPipeManager');

function runTest(name, fn) {
  return (async () => {
    try {
      await fn();
      console.log(`PASS  ${name}`);
      return true;
    } catch (err) {
      console.error(`FAIL  ${name}: ${err && err.message}`);
      if (err && err.stack) console.error(err.stack);
      return false;
    }
  })();
}

// Mock PipeTransport: track produce calls + simulate mediasoup's
// duplicate-handler error.
function makeMockPipeTransport() {
  const produced = new Set();
  const producers = new Map();
  return {
    produce: async ({ id, kind, rtpParameters, appData }) => {
      if (produced.has(id)) {
        // mirror mediasoup's actual error
        const err = new Error(`Channel request handler with ID ${id} already exists [method:transport.produce]`);
        throw err;
      }
      produced.add(id);
      // Track the close-handler so tests can trigger producerUnpiped
      // by calling producer.observer._fireClose().
      let closeHandler = null;
      const prod = {
        id,
        kind,
        observer: {
          once: (event, handler) => {
            if (event === 'close') closeHandler = handler;
          },
          _fireClose: () => { if (closeHandler) closeHandler(); },
        },
      };
      producers.set(id, prod);
      return prod;
    },
    _produced: produced,
    _producers: producers,
  };
}

function makeMockTransportManager(pipeTransport) {
  return {
    getPipeTransport: () => ({ transport: pipeTransport }),
  };
}

function makeMgr() {
  const pipeTransport = makeMockPipeTransport();
  const tm = makeMockTransportManager(pipeTransport);
  // MeshPipeManager constructor expects coordination + redisMesh; we can
  // give it minimal stubs because handleRemoteProduce doesn't touch them.
  const mgr = new MeshPipeManager({
    nodeId: 'sfu-1',
    router: { id: 'test-router' },
    transportManager: tm,
    coordination: { isConnected: () => false, getMembers: async () => [] },
  });
  // Pre-populate the pipe so handleRemoteProduce can resolve it.
  mgr.pipes.set('sfu-0', { localTransportId: 't1' });
  return { mgr, pipeTransport };
}

// ── Tests ────────────────────────────────────────────────────────────────

async function testFirstProduceSucceeds() {
  const { mgr, pipeTransport } = makeMgr();
  const result = await mgr.handleRemoteProduce({
    sourceNodeId: 'sfu-0',
    originalProducerId: 'orig-p1',
    id: 'piped-p1',
    kind: 'video',
    rtpParameters: { codecs: [] },
    paused: false,
    roomId: 'arn:test',
    participantId: 'pub-a',
  });
  assert.strictEqual(result.id, 'piped-p1');
  assert.ok(pipeTransport._produced.has('piped-p1'));
  assert.ok(mgr.pipedProducers.has('piped-p1'));
}

async function testDuplicateProduceIsIdempotent() {
  // Same id, same source — should return success without re-calling produce.
  const { mgr, pipeTransport } = makeMgr();
  const first = await mgr.handleRemoteProduce({
    sourceNodeId: 'sfu-0', originalProducerId: 'orig-p1', id: 'piped-p1',
    kind: 'video', rtpParameters: { codecs: [] }, paused: false,
    roomId: 'arn:test', participantId: 'pub-a',
  });
  assert.strictEqual(first.id, 'piped-p1');
  const calls1 = pipeTransport._produced.size;
  assert.strictEqual(calls1, 1, 'first call should produce');

  // Duplicate POST arrives.
  const second = await mgr.handleRemoteProduce({
    sourceNodeId: 'sfu-0', originalProducerId: 'orig-p1', id: 'piped-p1',
    kind: 'video', rtpParameters: { codecs: [] }, paused: false,
    roomId: 'arn:test', participantId: 'pub-a',
  });
  assert.strictEqual(second.id, 'piped-p1', 'idempotent retry returns same id');
  assert.strictEqual(pipeTransport._produced.size, 1, 'must NOT call produce a second time');
}

async function testDifferentIdsBothProduce() {
  // Different ids from same source — both should produce normally.
  const { mgr, pipeTransport } = makeMgr();
  await mgr.handleRemoteProduce({
    sourceNodeId: 'sfu-0', originalProducerId: 'orig-a', id: 'piped-a',
    kind: 'audio', rtpParameters: { codecs: [] }, paused: false,
    roomId: 'arn:test', participantId: 'pub-a',
  });
  await mgr.handleRemoteProduce({
    sourceNodeId: 'sfu-0', originalProducerId: 'orig-v', id: 'piped-v',
    kind: 'video', rtpParameters: { codecs: [] }, paused: false,
    roomId: 'arn:test', participantId: 'pub-a',
  });
  assert.strictEqual(pipeTransport._produced.size, 2);
  assert.ok(mgr.pipedProducers.has('piped-a'));
  assert.ok(mgr.pipedProducers.has('piped-v'));
}

async function testDuplicateIdFromDifferentSourceIsAlsoIdempotent() {
  // Same id from a DIFFERENT source: in production UUIDs from different
  // sources don't collide (UUIDv4 collision is astronomically unlikely).
  // But if it ever did, mediasoup throws "already exists" and we treat
  // that as idempotent success — there's no way to distinguish a
  // source-related collision from a same-source double-delivery at the
  // mediasoup level. Better to be silently-safe than to propagate an
  // error that would tear down a working pipe.
  const { mgr } = makeMgr();
  await mgr.handleRemoteProduce({
    sourceNodeId: 'sfu-0', originalProducerId: 'orig', id: 'piped-x',
    kind: 'video', rtpParameters: { codecs: [] }, paused: false,
    roomId: 'arn:test', participantId: 'pub-a',
  });

  mgr.pipes.set('sfu-2', { localTransportId: 't2' });
  const second = await mgr.handleRemoteProduce({
    sourceNodeId: 'sfu-2', originalProducerId: 'orig', id: 'piped-x',
    kind: 'video', rtpParameters: { codecs: [] }, paused: false,
    roomId: 'arn:test', participantId: 'pub-a',
  });
  assert.strictEqual(second.id, 'piped-x', 'cross-source duplicate is also idempotent');
}

async function testConcurrentDuplicateProduceIsSafe() {
  // The actual production failure mode: two POSTs with the same id arrive
  // concurrently. Without the in-flight guard, both would call
  // pipeTransport.produce(id=X), the first registers, the second collides
  // → mediasoup "Channel request handler ... already exists" error.
  // With the guard, the second call awaits the first and returns its result.
  const { mgr, pipeTransport } = makeMgr();

  // Make produce() take a non-trivial moment so two concurrent calls overlap.
  const origProduce = pipeTransport.produce;
  pipeTransport.produce = async (args) => {
    await new Promise((r) => setTimeout(r, 20));
    return origProduce.call(pipeTransport, args);
  };

  const [r1, r2] = await Promise.all([
    mgr.handleRemoteProduce({
      sourceNodeId: 'sfu-0', originalProducerId: 'orig', id: 'race-id',
      kind: 'video', rtpParameters: { codecs: [] }, paused: false,
      roomId: 'arn:test', participantId: 'pub-a',
    }),
    mgr.handleRemoteProduce({
      sourceNodeId: 'sfu-0', originalProducerId: 'orig', id: 'race-id',
      kind: 'video', rtpParameters: { codecs: [] }, paused: false,
      roomId: 'arn:test', participantId: 'pub-a',
    }),
  ]);

  assert.strictEqual(r1.id, 'race-id');
  assert.strictEqual(r2.id, 'race-id');
  assert.strictEqual(pipeTransport._produced.size, 1,
    'concurrent duplicate produce MUST call mediasoup produce only once');
}

async function testProducerPipedEventEmitted() {
  // BUG #7 from the 2026-06-04 screen-share follow-up sweep: cross-pod
  // producers fanned-out mid-recording were silently absent from the
  // recording because MeshPipeManager didn't emit any event for them.
  // RecordingManager._wireProducerLifecycle subscribed only to
  // RoomManager.producerAdded. Fix: emit producerPiped after the
  // pipedProducers.set. This test locks the event contract.
  const { mgr } = makeMgr();
  const events = [];
  mgr.on('producerPiped', (e) => events.push(e));
  await mgr.handleRemoteProduce({
    sourceNodeId: 'sfu-0', originalProducerId: 'orig-screen', id: 'piped-screen',
    kind: 'video', rtpParameters: { codecs: [] }, paused: false,
    roomId: 'arn:test', participantId: 'alice:screen',
  });
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].roomId, 'arn:test');
  assert.strictEqual(events[0].participantId, 'alice:screen');
  assert.strictEqual(events[0].producerId, 'piped-screen');
  assert.strictEqual(events[0].kind, 'video');
  assert.strictEqual(events[0].sourceNodeId, 'sfu-0');
  assert.strictEqual(events[0].originalProducerId, 'orig-screen');
}

async function testProducerUnpipedEventEmittedOnClose() {
  // Symmetric: piped producer closes (sharer disconnects, pipe torn
  // down) — emit producerUnpiped so RecordingManager closes the leg
  // cleanly (SIGINT to ffmpeg, participantEvents.left stamp). Without
  // this, ffmpeg keeps reading silenced input until the consumer
  // auto-closes — no clean moov, no left event in the timeline.
  const { mgr, pipeTransport } = makeMgr();
  const events = [];
  mgr.on('producerUnpiped', (e) => events.push(e));
  await mgr.handleRemoteProduce({
    sourceNodeId: 'sfu-0', originalProducerId: 'orig-v', id: 'piped-v',
    kind: 'video', rtpParameters: { codecs: [] }, paused: false,
    roomId: 'arn:test', participantId: 'bob',
  });
  // Trigger the producer's close-handler — same path as mediasoup's
  // real observer.once('close', ...) firing when the producer dies.
  pipeTransport._producers.get('piped-v').observer._fireClose();
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].roomId, 'arn:test');
  assert.strictEqual(events[0].participantId, 'bob');
  assert.strictEqual(events[0].producerId, 'piped-v');
  assert.strictEqual(events[0].kind, 'video');
  // pipedProducers map is also cleared (existing behavior).
  assert.strictEqual(mgr.pipedProducers.has('piped-v'), false);
}

async function testProducerPipedNotEmittedOnIdempotentRetry() {
  // Defense: duplicate handleRemoteProduce returns the same producer id
  // but should NOT emit producerPiped twice — otherwise a retried
  // RPC would double-register the leg in RecordingManager (the sameProducer
  // guard at RecordingManager.js:2259 catches it eventually but no point
  // doing the work).
  const { mgr } = makeMgr();
  const events = [];
  mgr.on('producerPiped', (e) => events.push(e));
  await mgr.handleRemoteProduce({
    sourceNodeId: 'sfu-0', originalProducerId: 'o1', id: 'p1',
    kind: 'video', rtpParameters: { codecs: [] }, paused: false,
    roomId: 'arn:test', participantId: 'alice',
  });
  await mgr.handleRemoteProduce({
    sourceNodeId: 'sfu-0', originalProducerId: 'o1', id: 'p1',
    kind: 'video', rtpParameters: { codecs: [] }, paused: false,
    roomId: 'arn:test', participantId: 'alice',
  });
  // The duplicate retry path returns the same producer without calling
  // produce again — the producerPiped emit lives in the produce-success
  // branch only.
  assert.strictEqual(events.length, 1);
}

async function main() {
  console.log('\n=== MeshPipeManager.handleRemoteProduce idempotency ===');
  const cases = [
    ['first produce succeeds', testFirstProduceSucceeds],
    ['duplicate produce from same source is idempotent (no error)', testDuplicateProduceIsIdempotent],
    ['different ids both produce normally', testDifferentIdsBothProduce],
    ['cross-source duplicate id is also idempotent (mediasoup already_exists → safe)', testDuplicateIdFromDifferentSourceIsAlsoIdempotent],
    ['concurrent duplicate produce is safe (in-flight guard)', testConcurrentDuplicateProduceIsSafe],
    ['producerPiped event is emitted on successful produce', testProducerPipedEventEmitted],
    ['producerUnpiped event is emitted when the piped producer closes', testProducerUnpipedEventEmittedOnClose],
    ['producerPiped is NOT emitted on idempotent duplicate retry', testProducerPipedNotEmittedOnIdempotentRetry],
  ];
  const results = [];
  for (const [name, fn] of cases) {
    results.push(await runTest(name, fn));
  }
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => { console.error('crashed:', err); process.exit(2); });
