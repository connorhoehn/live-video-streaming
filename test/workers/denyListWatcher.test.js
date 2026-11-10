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
    alice: [{ id: 'tA1', roomId: 'arn:1' }, { id: 'tA2', roomId: 'arn:1' }],
    bob:   [{ id: 'tB1', roomId: 'arn:1' }],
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
  const tm = makeFakeTm({ bob: [{ id: 'tB1', roomId: 'arn:1' }] });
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
  const tm = makeFakeTm({ alice: [{ id: 'tA1', roomId: 'arn:1' }] });
  const w = new DenyListWatcher({ denyList, transportManager: tm });
  w.start();
  denyList._fire({ action: 'remove', arn: 'arn:1', participantId: 'alice' });
  await new Promise((r) => setImmediate(r));
  assert.equal(tm._closed.length, 0);
  assert.equal(w.stats.removes, 1);
}

async function testEmitsParticipantDisconnectedAfterClose() {
  const denyList = makeFakeDenyList();
  const tm = makeFakeTm({ alice: [{ id: 'tA1', roomId: 'arn:1' }] });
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
  const tm = makeFakeTm({ alice: [{ id: 'tA1', roomId: 'arn:1' }, { id: 'tA2', roomId: 'arn:1' }] });
  tm._failingTransports.add('tA1');
  const w = new DenyListWatcher({ denyList, transportManager: tm });
  w.start();
  denyList._fire({ action: 'add', arn: 'arn:1', participantId: 'alice' });
  await new Promise((r) => setImmediate(r));
  // tA1 threw; tA2 succeeded — sweep continues despite the first failure.
  assert.equal(w.stats.errors, 1);
  assert.equal(w.stats.closed, 1);
}

// Transport-map stand-in mirroring TransportManager.transports: entries
// carry roomId, participantId and (for participant-JWT callers) the
// verified tokenIdentities WHIP/WHEP stamp.
function makeMapTm(entries) {
  const transports = new Map(entries.map(([id, e]) => [id, { ...e }]));
  const closed = [];
  return {
    transports,
    getTransportsByParticipant() { throw new Error('map path expected'); },
    async closeTransport(id) {
      if (!transports.has(id)) return false;
      closed.push(id);
      transports.delete(id);
      return true;
    },
    _closed: closed,
  };
}

// DenyList stand-in with the real add() contract: NX write, then local fan-out.
function makeWritableDenyList() {
  const subs = new Set();
  const entries = new Set();
  return {
    subscribe(handler) { subs.add(handler); return () => subs.delete(handler); },
    async add(arn, participantId, { reason } = {}) {
      const k = `${arn}|${participantId}`;
      if (entries.has(k)) return false;
      entries.add(k);
      for (const h of subs) h({ action: 'add', arn, participantId, reason: reason || null });
      return true;
    },
    _entries: entries,
  };
}

const settle = () => new Promise((r) => setTimeout(r, 10));

async function testAddOnlyClosesTransportsInThatChannel() {
  const denyList = makeFakeDenyList();
  const tm = makeFakeTm({
    host: [{ id: 'tHere', roomId: 'arn:1' }, { id: 'tElsewhere', roomId: 'arn:2' }],
  });
  const w = new DenyListWatcher({ denyList, transportManager: tm });
  w.start();
  denyList._fire({ action: 'add', arn: 'arn:1', participantId: 'host' });
  await settle();
  assert.deepStrictEqual(tm._closed, ['tHere'], 'same id in another channel is untouched');
}

async function testAddClosesViewerTransportsAndScreenShare() {
  const denyList = makeWritableDenyList();
  const tm = makeMapTm([
    ['cam', { roomId: 'arn:1', type: 'producer', participantId: 'mid-1' }],
    ['screen', { roomId: 'arn:1', type: 'producer', participantId: 'mid-1:screen' }],
    // WHEP viewer transport labelled with the token member id
    ['view', { roomId: 'arn:1', type: 'consumer', participantId: 'mid-1', tokenIdentities: ['mid-1', 'user-1-k1', 'user-1'] }],
    ['other', { roomId: 'arn:1', type: 'producer', participantId: 'mid-2' }],
    ['otherChannel', { roomId: 'arn:2', type: 'producer', participantId: 'mid-1' }],
  ]);
  const w = new DenyListWatcher({ denyList, transportManager: tm });
  w.start();
  await denyList.add('arn:1', 'mid-1', { reason: 'kicked' });
  await settle();
  assert.deepStrictEqual(tm._closed.sort(), ['cam', 'screen', 'view']);
  assert.ok(tm.transports.has('other') && tm.transports.has('otherChannel'));
}

async function testKickByPerCallIdExtendsToTokenIdentities() {
  // Admin disconnect wrote the transport's per-call participantId; the
  // token behind it also carries mid + sub, which must be denied too so a
  // re-minted token (new participantId, same user) is refused at WHIP/WHEP.
  const denyList = makeWritableDenyList();
  const tm = makeMapTm([
    ['cam', { roomId: 'arn:1', type: 'producer', participantId: 'user-1-k1', tokenIdentities: ['mid-1', 'user-1-k1', 'user-1'] }],
    ['view', { roomId: 'arn:1', type: 'consumer', participantId: 'mid-1', tokenIdentities: ['mid-1', 'user-1-k1', 'user-1'] }],
  ]);
  const w = new DenyListWatcher({ denyList, transportManager: tm });
  w.start();
  await denyList.add('arn:1', 'user-1-k1', { reason: 'kicked' });
  await settle();
  assert.deepStrictEqual([...denyList._entries].sort(), ['arn:1|mid-1', 'arn:1|user-1', 'arn:1|user-1-k1']);
  assert.deepStrictEqual(tm._closed.sort(), ['cam', 'view']);
}

async function testKickBySubMatchesStampedTransports() {
  const denyList = makeWritableDenyList();
  const tm = makeMapTm([
    ['cam', { roomId: 'arn:1', type: 'producer', participantId: 'mid-1', tokenIdentities: ['mid-1', 'user-1-k1', 'user-1'] }],
    ['bystander', { roomId: 'arn:1', type: 'producer', participantId: 'mid-2', tokenIdentities: ['mid-2', 'user-2-k1', 'user-2'] }],
  ]);
  const w = new DenyListWatcher({ denyList, transportManager: tm });
  w.start();
  await denyList.add('arn:1', 'user-1');
  await settle();
  assert.deepStrictEqual(tm._closed, ['cam']);
}

async function testScreenKickStaysScoped() {
  const denyList = makeWritableDenyList();
  const tm = makeMapTm([
    ['cam', { roomId: 'arn:1', type: 'producer', participantId: 'mid-1', tokenIdentities: ['mid-1', 'p-1', 'user-1'] }],
    ['screen', { roomId: 'arn:1', type: 'producer', participantId: 'mid-1:screen', tokenIdentities: ['mid-1', 'p-1', 'user-1'] }],
  ]);
  const w = new DenyListWatcher({ denyList, transportManager: tm });
  w.start();
  await denyList.add('arn:1', 'mid-1:screen');
  await settle();
  assert.deepStrictEqual(tm._closed, ['screen'], 'camera stays up');
  assert.deepStrictEqual([...denyList._entries], ['arn:1|mid-1:screen'], 'no extension for a screen kick');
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
  await runTest('add closes only transports in the entry channel',             testAddOnlyClosesTransportsInThatChannel);
  await runTest('add closes viewer transports and the screen share',           testAddClosesViewerTransportsAndScreenShare);
  await runTest('kick by per-call id extends to the token identities',         testKickByPerCallIdExtendsToTokenIdentities);
  await runTest('kick by user id (sub) matches stamped transports',            testKickBySubMatchesStampedTransports);
  await runTest('a screen-share kick stays scoped to the screen share',        testScreenKickStaysScoped);
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
