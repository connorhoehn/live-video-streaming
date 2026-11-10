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

// `lists` (optional) is a Map shared between pods to model the Redis
// history list; without it history writes are dropped.
function makeRedisMesh(bus, _isPubSub = false, lists = null) {
  let _pendingChannels = [];
  const client = {
    isOpen: true,
    async publish(channel, payload) { return bus.publish(channel, payload); },
    async rPush(key, value) {
      if (!lists) return 1;
      if (!lists.has(key)) lists.set(key, []);
      lists.get(key).push(value);
      return lists.get(key).length;
    },
    async lTrim() { return 'OK'; },
    async lRange(key) { return lists ? (lists.get(key) || []).slice() : []; },
    async lRem(key, count, value) {
      if (!lists) return 0;
      const l = lists.get(key) || [];
      let removed = 0;
      for (let i = 0; i < l.length && (count === 0 || removed < Math.abs(count));) {
        if (l[i] === value) { l.splice(i, 1); removed++; } else i++;
      }
      return removed;
    },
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

async function testCrossPodDeleteReachesSenderPod() {
  // alice sends on pod A; a moderator on pod B deletes the message within
  // the 60s bus dedup window. alice (pod A) must receive MESSAGE_DELETED —
  // the delete reuses the message id, so dedup must not key on Id.
  const bus = makeMockBus();
  const podA = new ChatHub({ redisMesh: makeRedisMesh(bus) });
  const podB = new ChatHub({ redisMesh: makeRedisMesh(bus) });
  const arn = 'arn:room:delete-cross-pod';
  const wsA = makeWs();
  const wsB = makeWs();
  podA.subscribe(arn, wsA, { userId: 'alice' });
  podB.subscribe(arn, wsB, { userId: 'mod' });
  await sleep(10);

  const { id } = await podA.sendMessage({ arn, userInfo: { userId: 'alice' }, content: 'oops' });
  await sleep(20);
  await podB.deleteMessage({ arn, messageId: id, reason: 'spam' });
  await sleep(20);

  const aMsgs = wsA.sent.map((s) => JSON.parse(s));
  const bMsgs = wsB.sent.map((s) => JSON.parse(s));
  const del = aMsgs.find((m) => m.Type === 'MESSAGE_DELETED' && m.Id === id);
  assert.ok(del, `sender pod missed MESSAGE_DELETED; got ${JSON.stringify(aMsgs)}`);
  assert.strictEqual(aMsgs.filter((m) => m.Type === 'MESSAGE_DELETED').length, 1, 'exactly one delete on pod A');
  assert.strictEqual(bMsgs.filter((m) => m.Type === 'MESSAGE_DELETED').length, 1, 'exactly one delete on pod B (no echo double)');
  // Frames reaching clients keep the IVS wire shape (no bus bookkeeping).
  for (const m of [...aMsgs, ...bMsgs]) {
    assert.deepStrictEqual(Object.keys(m).filter((k) => k.startsWith('_')), [], `internal field leaked: ${JSON.stringify(m)}`);
  }
}

async function testDeleteRemovesMessageFromHistory() {
  const bus = makeMockBus();
  const lists = new Map();
  const podA = new ChatHub({ redisMesh: makeRedisMesh(bus, false, lists) });
  const podB = new ChatHub({ redisMesh: makeRedisMesh(bus, false, lists) });
  const arn = 'arn:room:delete-history';

  const keep = await podA.sendMessage({ arn, userInfo: { userId: 'alice' }, content: 'keep me' });
  const drop = await podA.sendMessage({ arn, userInfo: { userId: 'alice' }, content: 'delete me' });
  await podB.deleteMessage({ arn, messageId: drop.id, reason: 'spam' });

  const history = await podA.getHistory(arn, 50);
  assert.deepStrictEqual(history.map((m) => m.Id), [keep.id], `late joiner history: ${JSON.stringify(history)}`);
}

async function testBusBanFrameKicksWithoutBroadcast() {
  // The ban API publishes an internal `user.banned` frame on chat-bus.
  // Pods must close the banned user's sockets (4003) and must NOT forward
  // the frame (it carries the moderator's reason) to clients.
  const bus = makeMockBus();
  const podA = new ChatHub({ redisMesh: makeRedisMesh(bus) });
  const podB = new ChatHub({ redisMesh: makeRedisMesh(bus) });
  const arn = 'arn:room:ban-bus';
  const wsVictim = makeWs();
  const closes = [];
  wsVictim.close = function (code, reason) { closes.push({ code, reason }); this.readyState = 3; };
  const wsOther = makeWs();
  const wsA = makeWs();
  podA.subscribe(arn, wsA, { userId: 'admin' });
  podB.subscribe(arn, wsVictim, { userId: 'spammer' });
  podB.subscribe(arn, wsOther, { userId: 'lurker' });
  await sleep(10);

  await bus.publish(busChannelFor(arn), JSON.stringify({
    type: 'user.banned', userId: 'spammer', reason: 'private note', durationSeconds: null,
  }));
  await bus.publish(busChannelFor(arn), JSON.stringify({ type: 'user.unbanned', userId: 'someone' }));
  await sleep(20);

  assert.deepStrictEqual(closes.map((c) => c.code), [4003], 'victim closed once with 4003');
  assert.strictEqual(wsOther.readyState, 1, 'other user stays connected');
  assert.deepStrictEqual(wsOther.sent, [], 'ban/unban frames must not reach clients');
  assert.deepStrictEqual(wsA.sent, [], 'ban/unban frames must not reach clients');
  assert.ok(![...(podB.channels.get(arn) || [])].some((e) => e.userInfo.userId === 'spammer'), 'victim unsubscribed');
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
  results.push(await runTest('cross-pod MESSAGE_DELETED reaches the sender pod within the dedup window', testCrossPodDeleteReachesSenderPod));
  results.push(await runTest('deleteMessage removes the message from stored history', testDeleteRemovesMessageFromHistory));
  results.push(await runTest('bus user.banned frame kicks the user and is not broadcast', testBusBanFrameKicksWithoutBroadcast));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
