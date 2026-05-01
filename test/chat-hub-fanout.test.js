/**
 * Unit tests for ChatHub multi-pod fan-out (hub#151).
 *
 * Mock-redis with publish + subscribe + duplicate. Two ChatHub instances
 * sharing the same mock-redis simulate two pods.
 */

'use strict';

const assert = require('assert');
const ChatHub = require('../src/chat/ChatHub');
const { busChannelFor } = ChatHub;

// ── Mock pub/sub-capable redis ─────────────────────────────────────────

function makeMockBus() {
  const subs = new Map(); // channel -> Set<callback>
  return {
    subs,
    async publish(channel, payload) {
      const set = subs.get(channel);
      if (!set) return 0;
      // Async dispatch (mirrors real Redis); use queueMicrotask to keep
      // ordering deterministic in tests.
      for (const cb of [...set]) queueMicrotask(() => cb(payload));
      return set.size;
    },
    _addSubscriber(channel, cb) {
      let s = subs.get(channel);
      if (!s) { s = new Set(); subs.set(channel, s); }
      s.add(cb);
    },
  };
}

function makeRedisMesh(bus, isPubSub = false) {
  let _pendingChannels = [];
  const client = {
    isOpen: true,
    async publish(channel, payload) { return bus.publish(channel, payload); },
    async rPush() { return 1; },
    async lTrim() { return 'OK'; },
    async lRange() { return []; },
    async subscribe(channel, cb) {
      // Real redis@5 SUBSCRIBE: callback fires for each message on `channel`.
      bus._addSubscriber(channel, cb);
    },
    async quit() {},
    async connect() {},
    duplicate() {
      // Duplicate subscriber connection.
      const sub = {
        isOpen: false,
        async connect() { sub.isOpen = true; },
        async subscribe(channel, cb) { bus._addSubscriber(channel, cb); },
        async quit() {},
      };
      return sub;
    },
  };
  return {
    connected: true,
    client,
    duplicateForPubSub() { return client.duplicate(); },
  };
}

// ── Fake WebSocket ────────────────────────────────────────────────────

function makeWs() {
  const sent = [];
  return {
    readyState: 1,
    send(data) { sent.push(data); },
    close() { this.readyState = 3; },
    sent,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runTest(name, fn) {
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

// ── Tests ─────────────────────────────────────────────────────────────

async function testTwoPodsCrossPodBroadcast() {
  const bus = makeMockBus();
  const meshA = makeRedisMesh(bus);
  const meshB = makeRedisMesh(bus);

  const podA = new ChatHub({ redisMesh: meshA });
  const podB = new ChatHub({ redisMesh: meshB });

  const arn = 'arn:room:1';
  const wsOnA = makeWs();
  const wsOnB = makeWs();

  // Both pods subscribe to the same room — each gets its bus subscriber wired.
  podA.subscribe(arn, wsOnA, { userId: 'alice' });
  podB.subscribe(arn, wsOnB, { userId: 'bob' });

  // Microtask queue runs the lazy bus connect.
  await sleep(10);

  // alice@A sends a message. Bob@B should see it via the bus.
  const result = await podA.sendMessage({
    arn,
    userInfo: { userId: 'alice' },
    content: 'cross-pod hello',
  });
  await sleep(20); // bus propagation

  // wsOnA: receives the local broadcast (1 message).
  // wsOnB: receives the bus echo (1 message).
  const aMsgs = wsOnA.sent.map((s) => JSON.parse(s));
  const bMsgs = wsOnB.sent.map((s) => JSON.parse(s));

  assert.strictEqual(aMsgs.length, 1, `alice's WS got ${aMsgs.length}, expected 1`);
  assert.strictEqual(bMsgs.length, 1, `bob's WS got ${bMsgs.length}, expected 1`);
  assert.strictEqual(aMsgs[0].Content, 'cross-pod hello');
  assert.strictEqual(bMsgs[0].Content, 'cross-pod hello');
  assert.strictEqual(aMsgs[0].Id, result.id);
  assert.strictEqual(bMsgs[0].Id, result.id);
}

async function testSenderPodNoDoubleBroadcast() {
  const bus = makeMockBus();
  const mesh = makeRedisMesh(bus);
  const pod = new ChatHub({ redisMesh: mesh });

  const arn = 'arn:room:dedup';
  const ws = makeWs();
  pod.subscribe(arn, ws, { userId: 'solo' });
  await sleep(10);

  await pod.sendMessage({ arn, userInfo: { userId: 'solo' }, content: 'first' });
  // Bus echo arrives back to us — must NOT double-broadcast.
  await sleep(20);

  const msgs = ws.sent.map((s) => JSON.parse(s));
  assert.strictEqual(msgs.length, 1, `expected exactly 1 broadcast, got ${msgs.length}`);
}

async function testCrossPodDeleteAndDisconnect() {
  const bus = makeMockBus();
  const podA = new ChatHub({ redisMesh: makeRedisMesh(bus) });
  const podB = new ChatHub({ redisMesh: makeRedisMesh(bus) });

  const arn = 'arn:room:mod';
  const wsA = makeWs();
  const wsBVictim = makeWs();
  const wsBOther = makeWs();
  podA.subscribe(arn, wsA, { userId: 'admin' });
  podB.subscribe(arn, wsBVictim, { userId: 'spammer' });
  podB.subscribe(arn, wsBOther, { userId: 'lurker' });
  await sleep(10);

  // Admin on pod A initiates DisconnectUser — it should fan to B.
  await podA.disconnectUser({ arn, userId: 'spammer', reason: 'tos' });
  await sleep(30);

  // wsBVictim should have received USER_DISCONNECTED and been closed.
  const victimMsgs = wsBVictim.sent.map((s) => JSON.parse(s));
  assert.ok(
    victimMsgs.some((m) => m.Type === 'USER_DISCONNECTED' && m.UserId === 'spammer'),
    `victim missed USER_DISCONNECTED; got ${JSON.stringify(victimMsgs)}`
  );
  assert.strictEqual(wsBVictim.readyState, 3, 'victim ws should be closed by pod B');
  // wsBOther sees the USER_DISCONNECTED broadcast but is NOT closed.
  const otherMsgs = wsBOther.sent.map((s) => JSON.parse(s));
  assert.ok(otherMsgs.some((m) => m.Type === 'USER_DISCONNECTED'));
  assert.notStrictEqual(wsBOther.readyState, 3, 'other ws should remain open');
}

async function testNoRedisIsBenign() {
  // No redisMesh → ChatHub stays in single-pod mode; no errors.
  const pod = new ChatHub({ redisMesh: null });
  const ws = makeWs();
  pod.subscribe('arn:lonely', ws, { userId: 'u' });
  await pod.sendMessage({ arn: 'arn:lonely', userInfo: { userId: 'u' }, content: 'hi' });
  const msgs = ws.sent.map((s) => JSON.parse(s));
  assert.strictEqual(msgs.length, 1);
  assert.strictEqual(msgs[0].Content, 'hi');
}

async function testBusChannelHelper() {
  assert.strictEqual(busChannelFor('arn:foo'), 'chat-bus:arn:foo');
}

async function main() {
  console.log('\n=== ChatHub multi-pod fan-out (hub#151) ===');
  const results = [];
  results.push(await runTest('two-pod cross-pod broadcast', testTwoPodsCrossPodBroadcast));
  results.push(await runTest('sender pod does not double-broadcast on bus echo', testSenderPodNoDoubleBroadcast));
  results.push(await runTest('cross-pod USER_DISCONNECTED kicks remote victim', testCrossPodDeleteAndDisconnect));
  results.push(await runTest('no redisMesh is benign (single-pod mode)', testNoRedisIsBenign));
  results.push(await runTest('busChannelFor helper', testBusChannelHelper));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
