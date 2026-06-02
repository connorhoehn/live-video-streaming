/**
 * Unit tests for DenyListWatcher — closes local transports when the
 * denylist fires (hub#1249 third quarter).
 *
 * Run: node test/workers/denyListWatcher.test.js
 */

'use strict';

const assert = require('assert');
const DenyListWatcher = require('../../src/workers/denyListWatcher');

function makeFakeDenyList() {
  const subs = new Set();
  return {
    subscribe(handler) { subs.add(handler); return () => subs.delete(handler); },
    _fire(event) { for (const h of subs) h(event); },
    _subscriberCount() { return subs.size; },
  };
}

function makeFakeTm(byParticipant) {
  const closed = [];
  const failingTransports = new Set();
  return {
    getTransportsByParticipant() { return byParticipant; },
    async closeTransport(id) {
      closed.push(id);
      if (failingTransports.has(id)) throw new Error('boom');
      return true;
    },
    _closed: closed,
    _failingTransports: failingTransports,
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

async function testStartSubscribes() {
  const denyList = makeFakeDenyList();
  const w = new DenyListWatcher({ denyList, transportManager: makeFakeTm({}) });
  w.start();
  assert.equal(denyList._subscriberCount(), 1);
  w.stop();
  assert.equal(denyList._subscriberCount(), 0);
}

async function testStartIdempotent() {
  const denyList = makeFakeDenyList();
  const w = new DenyListWatcher({ denyList, transportManager: makeFakeTm({}) });
  w.start();
  w.start();
  assert.equal(denyList._subscriberCount(), 1, 'second start() is a no-op');
}

async function testAddCloseMatchingTransports() {
  const denyList = makeFakeDenyList();
  const tm = makeFakeTm({
    alice: [{ id: 'tA1' }, { id: 'tA2' }],
    bob:   [{ id: 'tB1' }],
  });
  const w = new DenyListWatcher({ denyList, transportManager: tm });
  w.start();
  denyList._fire({ action: 'add', arn: 'arn:1', participantId: 'alice', reason: 'kicked' });
  // Handler is async — wait a microtask
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(tm._closed.sort(), ['tA1', 'tA2']);
  assert.equal(w.stats.closed, 2);
  assert.equal(w.stats.adds, 1);
}

async function testNoMatchingTransportsIsNoOp() {
  const denyList = makeFakeDenyList();
  const tm = makeFakeTm({ bob: [{ id: 'tB1' }] });
  const w = new DenyListWatcher({ denyList, transportManager: tm });
  w.start();
  denyList._fire({ action: 'add', arn: 'arn:1', participantId: 'stranger' });
  await new Promise((r) => setImmediate(r));
  assert.equal(tm._closed.length, 0);
  assert.equal(w.stats.closed, 0);
  // Adds counter still increments — we saw the event, just had nothing to do.
  assert.equal(w.stats.adds, 1);
}

async function testRemoveDoesNotClose() {
  const denyList = makeFakeDenyList();
  const tm = makeFakeTm({ alice: [{ id: 'tA1' }] });
  const w = new DenyListWatcher({ denyList, transportManager: tm });
  w.start();
  denyList._fire({ action: 'remove', arn: 'arn:1', participantId: 'alice' });
  await new Promise((r) => setImmediate(r));
  assert.equal(tm._closed.length, 0);
  assert.equal(w.stats.removes, 1);
}

async function testEmitsParticipantDisconnectedAfterClose() {
  const denyList = makeFakeDenyList();
  const tm = makeFakeTm({ alice: [{ id: 'tA1' }] });
  const emits = [];
  const hub = { emit: (arn, eventType, payload) => emits.push({ arn, eventType, payload }) };
  const w = new DenyListWatcher({ denyList, transportManager: tm, streamEventsHub: hub });
  w.start();
  denyList._fire({ action: 'add', arn: 'arn:1', participantId: 'alice', reason: 'token revoked' });
  await new Promise((r) => setImmediate(r));
  assert.equal(emits.length, 1);
  assert.equal(emits[0].eventType, 'participant.disconnected');
  assert.equal(emits[0].payload.participantId, 'alice');
  assert.equal(emits[0].payload.source, 'denylist');
  assert.equal(emits[0].payload.reason, 'token revoked');
}

async function testCloseErrorCounted() {
  const denyList = makeFakeDenyList();
  const tm = makeFakeTm({ alice: [{ id: 'tA1' }, { id: 'tA2' }] });
  tm._failingTransports.add('tA1');
  const w = new DenyListWatcher({ denyList, transportManager: tm });
  w.start();
  denyList._fire({ action: 'add', arn: 'arn:1', participantId: 'alice' });
  await new Promise((r) => setImmediate(r));
  // tA1 threw; tA2 succeeded — sweep continues despite the first failure.
  assert.equal(w.stats.errors, 1);
  assert.equal(w.stats.closed, 1);
}

async function main() {
  console.log('DenyListWatcher — closes local transports on denylist add (hub#1249):');
  await runTest('start() subscribes; stop() unsubscribes',                    testStartSubscribes);
  await runTest('start() is idempotent',                                       testStartIdempotent);
  await runTest('add event → close every transport for the participantId',     testAddCloseMatchingTransports);
  await runTest('add event with no local transports → no-op',                  testNoMatchingTransportsIsNoOp);
  await runTest('remove event does NOT close transports',                      testRemoveDoesNotClose);
  await runTest('emits participant.disconnected on the channel bus',           testEmitsParticipantDisconnectedAfterClose);
  await runTest('close error is counted; sweep continues',                     testCloseErrorCounted);
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
