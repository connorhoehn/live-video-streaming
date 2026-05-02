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
  let partitioned = false;
  const delayedMessages = [];
  return {
    subs,
    partitioned,
    delayedMessages,
    setPartitioned(val) { partitioned = val; },
    flushDelayed() {
      // Deliver all delayed messages accumulated during partition.
      const toFlush = [...delayedMessages];
      delayedMessages.length = 0;
      for (const { channel, payload } of toFlush) {
        const set = subs.get(channel);
        if (set) {
          for (const cb of [...set]) queueMicrotask(() => cb(payload));
        }
      }
    },
    async publish(channel, payload) {
      const set = subs.get(channel);
      if (!set) return 0;
      if (partitioned) {
        // Simulate partition: queue message but don't deliver yet.
        delayedMessages.push({ channel, payload });
        return 0; // Redis would return subscriber count, we return 0 during partition
      }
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

async function testThreePodsPartitionRecovery() {
  // Simulate network partition: 3 pods, messages sent during partition are
  // queued and delivered after partition heals. Verify:
  // - Messages sent during partition don't reach remote pods immediately
  // - After partition heals, queued messages are delivered
  // - No duplicate delivery after recovery
  const bus = makeMockBus();
  const podA = new ChatHub({ redisMesh: makeRedisMesh(bus) });
  const podB = new ChatHub({ redisMesh: makeRedisMesh(bus) });
  const podC = new ChatHub({ redisMesh: makeRedisMesh(bus) });

  const arn = 'arn:room:partition-test';
  const wsA = makeWs();
  const wsB = makeWs();
  const wsC = makeWs();

  podA.subscribe(arn, wsA, { userId: 'alice' });
  podB.subscribe(arn, wsB, { userId: 'bob' });
  podC.subscribe(arn, wsC, { userId: 'charlie' });
  await sleep(10);

  // Send a message before partition — should reach all pods.
  await podA.sendMessage({
    arn,
    userInfo: { userId: 'alice' },
    content: 'before partition',
  });
  await sleep(20);

  const aMsgsPre = wsA.sent.map((s) => JSON.parse(s));
  const bMsgsPre = wsB.sent.map((s) => JSON.parse(s));
  const cMsgsPre = wsC.sent.map((s) => JSON.parse(s));
  assert.strictEqual(aMsgsPre.length, 1, 'alice should see 1 msg before partition');
  assert.strictEqual(bMsgsPre.length, 1, 'bob should see 1 msg before partition');
  assert.strictEqual(cMsgsPre.length, 1, 'charlie should see 1 msg before partition');

  // Simulate partition: pub/sub messages are queued but not delivered.
  bus.setPartitioned(true);

  await podB.sendMessage({
    arn,
    userInfo: { userId: 'bob' },
    content: 'during partition',
  });
  await sleep(20);

  // Bob sees his own message locally (not via bus), but alice and charlie
  // don't see it yet because the bus is partitioned.
  const aMsgsDuring = wsA.sent.map((s) => JSON.parse(s));
  const bMsgsDuring = wsB.sent.map((s) => JSON.parse(s));
  const cMsgsDuring = wsC.sent.map((s) => JSON.parse(s));
  assert.strictEqual(aMsgsDuring.length, 1, 'alice should still see 1 msg during partition');
  assert.strictEqual(bMsgsDuring.length, 2, 'bob should see 2 msgs (pre + his own local)');
  assert.strictEqual(cMsgsDuring.length, 1, 'charlie should still see 1 msg during partition');

  // Heal partition: flush delayed messages.
  bus.setPartitioned(false);
  bus.flushDelayed();
  await sleep(20);

  // Now alice and charlie should receive the delayed message.
  const aMsgsPost = wsA.sent.map((s) => JSON.parse(s));
  const bMsgsPost = wsB.sent.map((s) => JSON.parse(s));
  const cMsgsPost = wsC.sent.map((s) => JSON.parse(s));
  assert.strictEqual(aMsgsPost.length, 2, 'alice should see 2 msgs after heal');
  assert.strictEqual(bMsgsPost.length, 2, 'bob should still see 2 msgs (no duplicate)');
  assert.strictEqual(cMsgsPost.length, 2, 'charlie should see 2 msgs after heal');

  // Verify content.
  assert.strictEqual(aMsgsPost[0].Content, 'before partition');
  assert.strictEqual(aMsgsPost[1].Content, 'during partition');
  assert.strictEqual(cMsgsPost[0].Content, 'before partition');
  assert.strictEqual(cMsgsPost[1].Content, 'during partition');

  // Send one more message after heal — should reach all pods immediately.
  await podC.sendMessage({
    arn,
    userInfo: { userId: 'charlie' },
    content: 'after heal',
  });
  await sleep(20);

  const aMsgsFinal = wsA.sent.map((s) => JSON.parse(s));
  const bMsgsFinal = wsB.sent.map((s) => JSON.parse(s));
  const cMsgsFinal = wsC.sent.map((s) => JSON.parse(s));
  assert.strictEqual(aMsgsFinal.length, 3, 'alice should see 3 msgs after heal');
  assert.strictEqual(bMsgsFinal.length, 3, 'bob should see 3 msgs after heal');
  assert.strictEqual(cMsgsFinal.length, 3, 'charlie should see 3 msgs after heal');
  assert.strictEqual(aMsgsFinal[2].Content, 'after heal');
  assert.strictEqual(bMsgsFinal[2].Content, 'after heal');
  assert.strictEqual(cMsgsFinal[2].Content, 'after heal');
}

async function main() {
  console.log('\n=== ChatHub multi-pod fan-out (hub#151) ===');
  const results = [];
  results.push(await runTest('two-pod cross-pod broadcast', testTwoPodsCrossPodBroadcast));
  results.push(await runTest('sender pod does not double-broadcast on bus echo', testSenderPodNoDoubleBroadcast));
  results.push(await runTest('cross-pod USER_DISCONNECTED kicks remote victim', testCrossPodDeleteAndDisconnect));
  results.push(await runTest('no redisMesh is benign (single-pod mode)', testNoRedisIsBenign));
  results.push(await runTest('busChannelFor helper', testBusChannelHelper));
  results.push(await runTest('three-pod partition recovery', testThreePodsPartitionRecovery));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
