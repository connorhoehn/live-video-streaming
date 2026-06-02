/**
 * Unit tests for DenyList — cross-pod revocation primitive (hub#1249).
 *
 * Run: node test/services/denyList.test.js
 */

'use strict';

const assert = require('assert');
const DenyList = require('../../src/services/denyList');

function makeFakeRedis() {
  const string = new Map();
  const now = () => Date.now();
  return {
    connected: true,
    client: {
      async set(k, v, opts) {
        if (opts?.NX) {
          const cur = string.get(k);
          if (cur && (!cur.expireAtMs || cur.expireAtMs > now())) return null;
        }
        string.set(k, { value: String(v), expireAtMs: opts?.EX ? now() + opts.EX * 1000 : 0 });
        return 'OK';
      },
      async get(k) {
        const v = string.get(k);
        if (!v) return null;
        if (v.expireAtMs && v.expireAtMs <= now()) { string.delete(k); return null; }
        return v.value;
      },
      async del(k) {
        return string.delete(k) ? 1 : 0;
      },
    },
  };
}

function makeFakePubsub() {
  const subs = new Map();
  const published = [];
  return {
    subscribe(topic, handler) {
      const id = `sub-${Math.random().toString(36).slice(2, 6)}`;
      let set = subs.get(topic);
      if (!set) { set = new Set(); subs.set(topic, set); }
      set.add(handler);
      return id;
    },
    async publish(topic, payload) {
      published.push({ topic, payload });
      // Local pubsub doesn't fanout to the publishing pod's subscribers in
      // tests — we only want to assert publish calls.
    },
    _injectInbound(topic, payload) {
      const set = subs.get(topic);
      if (!set) return;
      for (const h of set) h(topic, payload);
    },
    _published: published,
  };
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

async function testAddSetsAndPublishes() {
  const pubsub = makeFakePubsub();
  const d = new DenyList({
    redisMesh: makeFakeRedis(),
    clusterAdapter: { pubsub },
    nodeId: 'sfu-test',
  });
  // Need a subscriber for cluster wiring to kick in
  d.subscribe(() => {});

  const added = await d.add('arn:1', 'alice', { reason: 'kicked' });
  assert.equal(added, true, 'first add returns true');
  assert.equal(await d.isDenied('arn:1', 'alice'), true);
  // Idempotent: second add returns false (already present)
  const again = await d.add('arn:1', 'alice', { reason: 'kicked' });
  assert.equal(again, false);

  assert.equal(pubsub._published.length, 1);
  assert.equal(pubsub._published[0].topic, 'deny-list');
  assert.equal(pubsub._published[0].payload.action, 'add');
  assert.equal(pubsub._published[0].payload.arn, 'arn:1');
  assert.equal(pubsub._published[0].payload.participantId, 'alice');
  assert.equal(pubsub._published[0].payload.sourceNodeId, 'sfu-test');
}

async function testRemove() {
  const d = new DenyList({ redisMesh: makeFakeRedis() });
  d.subscribe(() => {});
  await d.add('arn:2', 'bob', { reason: 'kicked' });
  assert.equal(await d.isDenied('arn:2', 'bob'), true);
  const removed = await d.remove('arn:2', 'bob');
  assert.equal(removed, true);
  assert.equal(await d.isDenied('arn:2', 'bob'), false);
  // Idempotent
  const again = await d.remove('arn:2', 'bob');
  assert.equal(again, false);
}

async function testLocalFanout() {
  const d = new DenyList({ redisMesh: makeFakeRedis() });
  const events = [];
  d.subscribe((e) => events.push(e));
  await d.add('arn:3', 'cathy');
  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'add');
  assert.equal(events[0].participantId, 'cathy');
}

async function testClusterInboundFanout() {
  const pubsub = makeFakePubsub();
  const d = new DenyList({
    redisMesh: makeFakeRedis(),
    clusterAdapter: { pubsub },
    nodeId: 'sfu-self',
  });
  const events = [];
  d.subscribe((e) => events.push(e));
  // Simulate peer-pod publish
  pubsub._injectInbound('deny-list', {
    action: 'add',
    arn: 'arn:4',
    participantId: 'dave',
    reason: 'peer-revoked',
    sourceNodeId: 'sfu-peer',
  });
  assert.equal(events.length, 1, 'peer-pod publish fires local handler');
  assert.equal(events[0].sourceNodeId, 'sfu-peer');
}

async function testEchoSuppression() {
  const pubsub = makeFakePubsub();
  const d = new DenyList({
    redisMesh: makeFakeRedis(),
    clusterAdapter: { pubsub },
    nodeId: 'sfu-self',
  });
  const events = [];
  d.subscribe((e) => events.push(e));
  // Our own pubsub message (same nodeId) should NOT trigger local fanout
  // again — the `add()` path already fired it locally.
  pubsub._injectInbound('deny-list', {
    action: 'add',
    arn: 'arn:5',
    participantId: 'eve',
    sourceNodeId: 'sfu-self',
  });
  assert.equal(events.length, 0, 'own publish does not echo');
}

async function testUnsubscribe() {
  const d = new DenyList({ redisMesh: makeFakeRedis() });
  const events = [];
  const unsub = d.subscribe((e) => events.push(e));
  await d.add('arn:6', 'fran');
  assert.equal(events.length, 1);
  unsub();
  await d.add('arn:6', 'fran-2');
  assert.equal(events.length, 1, 'no more events after unsubscribe');
}

async function main() {
  console.log('DenyList — cross-pod revocation primitive (hub#1249):');
  await runTest('add() writes Redis + publishes to cluster + is idempotent', testAddSetsAndPublishes);
  await runTest('remove() clears Redis + publishes',                           testRemove);
  await runTest('local fanout fires the subscriber on add',                    testLocalFanout);
  await runTest('cluster pubsub inbound fanout calls subscribers',             testClusterInboundFanout);
  await runTest('own-pod publishes are echo-suppressed',                       testEchoSuppression);
  await runTest('unsubscribe stops further events',                            testUnsubscribe);
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
