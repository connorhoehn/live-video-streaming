/**
 * Chat send limits enforced by ChatHub and src/chat/chatLimits.js:
 *
 *   - env parsing of every limit (defaults, explicit values, "off")
 *   - content length (code points) and attribute count / size on send
 *   - per-(channel, user) token bucket, shared by every pod through Redis
 *   - local per-pod fallback when Redis fails
 *   - slow mode: set / clear / read, persisted so another pod enforces it,
 *     moderators exempt, validation of the interval
 *   - connection cap: oldest socket of the same user closed with 4029
 *
 * Redis is an in-memory fake. Its eval() recognises only SEND_LIMIT_LUA and
 * runs the module's reference implementation (decideSend) against a hash
 * stored as strings, the way Redis stores it. The Lua itself is the same
 * algorithm line for line; see decideSend's comment.
 */

'use strict';

const assert = require('assert');
const ChatHub = require('../src/chat/ChatHub');
const {
  ChatLimitError,
  ChatSendLimiter,
  SEND_LIMIT_LUA,
  DEFAULTS,
  decideSend,
  readChatLimits,
} = require('../src/chat/chatLimits');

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

function makeRedisStore() {
  return { strings: new Map(), hashes: new Map(), lists: new Map(), evalCalls: 0 };
}

// One mesh per pod; pods that share `store` share one Redis.
function makeRedisMesh(store, { evalFails = false } = {}) {
  const client = {
    async get(k) { return store.strings.has(k) ? store.strings.get(k) : null; },
    async set(k, v) {
      if (typeof v !== 'string') throw new TypeError('redis argument must be a string');
      store.strings.set(k, v);
      return 'OK';
    },
    async del(k) { store.strings.delete(k); store.hashes.delete(k); return 1; },
    async rPush(k, v) { if (!store.lists.has(k)) store.lists.set(k, []); store.lists.get(k).push(v); return 1; },
    async lTrim() { return 'OK'; },
    async lRange(k) { return (store.lists.get(k) || []).slice(); },
    async publish() { return 0; },
    async sIsMember() { return false; },
    async eval(script, { keys, arguments: args }) {
      if (evalFails) throw new Error('NOSCRIPT simulated redis failure');
      if (script !== SEND_LIMIT_LUA) throw new Error('unknown script');
      for (const a of [...keys, ...args]) {
        if (typeof a !== 'string') throw new TypeError('redis argument must be a string');
      }
      store.evalCalls++;
      const [stateKey, slowKey] = keys;
      const [now, burst, refillMs, exempt] = args.map((a, i) => (i < 3 ? Number(a) : a));
      const h = store.hashes.get(stateKey);
      const state = h ? { tokens: Number(h.tokens), ts: Number(h.ts), last: Number(h.last) } : null;
      const slowModeMs = exempt === '1' ? 0 : (Number(store.strings.get(slowKey) || 0) * 1000);
      const d = decideSend(state, { now, burst, refillMs, slowModeMs, exemptSlowMode: false });
      if (d.verdict === 0) {
        store.hashes.set(stateKey, { tokens: String(d.state.tokens), ts: String(now), last: String(now) });
      }
      return [d.verdict, d.retryAfterMs];
    },
  };
  return {
    connected: true,
    client,
    duplicateForPubSub() { return { isOpen: true, async subscribe() {}, async quit() {} }; },
  };
}

function makeWs() {
  const ws = {
    readyState: 1,
    sent: [],
    closedWith: null,
    send(d) { ws.sent.push(JSON.parse(d)); },
    close(code, reason) { ws.readyState = 3; ws.closedWith = { code, reason }; },
  };
  return ws;
}

const LIMITS = { ...readChatLimits({}), sendBurst: 3, sendRefillMs: 60_000 };
const user = (userId, capabilities = ['SEND_MESSAGE']) => ({ userId, attributes: {}, capabilities });

async function expectLimitError(promise, { errorCode, violation }) {
  try {
    await promise;
  } catch (e) {
    assert.ok(e instanceof ChatLimitError, `expected ChatLimitError, got ${e && e.name}: ${e && e.message}`);
    assert.strictEqual(e.errorCode, errorCode, `errorCode: ${e.message}`);
    assert.strictEqual(e.violation, violation);
    return e;
  }
  throw new Error(`expected a ${violation} rejection, but the call succeeded`);
}

// ── Configuration ─────────────────────────────────────────────────────

async function testDefaultsAndEnvParsing() {
  const d = readChatLimits({});
  assert.deepStrictEqual(d, { ...DEFAULTS });
  assert.strictEqual(d.maxPayloadBytes, 8192);
  assert.strictEqual(d.maxMessageLength, 500);
  assert.strictEqual(d.sendBurst, 5);
  assert.strictEqual(d.sendRefillMs, 1000);
  assert.strictEqual(d.maxConnectionsPerUser, 5);

  const custom = readChatLimits({
    CHAT_MAX_MESSAGE_LENGTH: '200',
    CHAT_SEND_BURST: 'off',
    CHAT_MAX_CONNECTIONS_PER_USER: '0',
    CHAT_MAX_ATTRIBUTES: 'garbage',
  });
  assert.strictEqual(custom.maxMessageLength, 200);
  assert.strictEqual(custom.sendBurst, Infinity, '"off" disables the limit');
  assert.strictEqual(custom.maxConnectionsPerUser, Infinity, '0 disables the limit');
  assert.strictEqual(custom.maxAttributes, DEFAULTS.maxAttributes, 'invalid value keeps the default');
}

// ── Content and attributes ────────────────────────────────────────────

async function testContentLengthCountsCodePoints() {
  const hub = new ChatHub({ limits: { ...LIMITS, sendBurst: Infinity } });
  const ws = makeWs();
  await hub.subscribe('arn:len', ws, user('u1'));

  await expectLimitError(
    hub.sendMessage({ arn: 'arn:len', userInfo: user('u1'), content: 'x'.repeat(501) }),
    { errorCode: 400, violation: 'content_length' }
  );
  assert.strictEqual(ws.sent.length, 0, 'an over-long message must not be broadcast');

  // 500 emoji are 1000 UTF-16 units but 500 characters: accepted.
  await hub.sendMessage({ arn: 'arn:len', userInfo: user('u1'), content: '\u{1F600}'.repeat(500) });
  assert.strictEqual(ws.sent.length, 1);

  await expectLimitError(
    hub.sendMessage({ arn: 'arn:len', userInfo: user('u1'), content: { toString() { return 'x'; } } }),
    { errorCode: 400, violation: 'invalid_field' }
  );
}

async function testOversizedMessageIsNotPersisted() {
  const store = makeRedisStore();
  const hub = new ChatHub({ redisMesh: makeRedisMesh(store), limits: LIMITS });
  await expectLimitError(
    hub.sendMessage({ arn: 'arn:persist', userInfo: user('u1'), content: 'y'.repeat(10_000) }),
    { errorCode: 400, violation: 'content_length' }
  );
  assert.strictEqual((store.lists.get('chat:arn:persist:messages') || []).length, 0, 'nothing written to history');
  assert.strictEqual(store.evalCalls, 0, 'an invalid message does not spend a send token');
}

async function testAttributeCountAndSize() {
  const hub = new ChatHub({ limits: { ...LIMITS, sendBurst: Infinity } });
  const tooMany = {};
  for (let i = 0; i < 11; i++) tooMany[`k${i}`] = 'v';
  await expectLimitError(
    hub.sendMessage({ arn: 'arn:attr', userInfo: user('u1'), content: 'hi', attributes: tooMany }),
    { errorCode: 400, violation: 'attributes' }
  );
  await expectLimitError(
    hub.sendMessage({ arn: 'arn:attr', userInfo: user('u1'), content: 'hi', attributes: { blob: 'z'.repeat(1100) } }),
    { errorCode: 400, violation: 'attributes' }
  );
  await expectLimitError(
    hub.sendMessage({ arn: 'arn:attr', userInfo: user('u1'), content: 'hi', attributes: { nested: { deep: 'q'.repeat(1100) } } }),
    { errorCode: 400, violation: 'attributes' }
  );
  await expectLimitError(
    hub.sendMessage({ arn: 'arn:attr', userInfo: user('u1'), content: 'hi', attributes: ['not', 'a', 'map'] }),
    { errorCode: 400, violation: 'attributes' }
  );
  await expectLimitError(
    hub.sendMessage({ arn: 'arn:attr', userInfo: user('u1'), content: 'hi', requestId: 'r'.repeat(129) }),
    { errorCode: 400, violation: 'invalid_field' }
  );
  const ok = await hub.sendMessage({ arn: 'arn:attr', userInfo: user('u1'), content: 'hi', attributes: { color: 'red' } });
  assert.deepStrictEqual(ok.message.Attributes, { color: 'red' });
}

// ── Send rate ─────────────────────────────────────────────────────────

async function testRateLimitIsSharedAcrossPods() {
  const store = makeRedisStore();
  const podA = new ChatHub({ redisMesh: makeRedisMesh(store), limits: LIMITS });
  const podB = new ChatHub({ redisMesh: makeRedisMesh(store), limits: LIMITS });
  const arn = 'arn:rate-pods';

  await podA.sendMessage({ arn, userInfo: user('spammer'), content: '1' });
  await podB.sendMessage({ arn, userInfo: user('spammer'), content: '2' });
  await podA.sendMessage({ arn, userInfo: user('spammer'), content: '3' });
  const e = await expectLimitError(
    podB.sendMessage({ arn, userInfo: user('spammer'), content: '4' }),
    { errorCode: 429, violation: 'rate' }
  );
  assert.ok(e.retryAfterMs > 0 && e.retryAfterMs <= 60_000, `retryAfterMs ${e.retryAfterMs}`);

  // The bucket is per user and per channel.
  await podB.sendMessage({ arn, userInfo: user('someone-else'), content: 'fine' });
  await podB.sendMessage({ arn: 'arn:other-channel', userInfo: user('spammer'), content: 'fine' });
  // Server-originated messages are never throttled.
  for (let i = 0; i < 5; i++) await podA.sendMessage({ arn, userInfo: null, content: `sys ${i}` });
}

async function testRateLimitFallsBackToPodMemoryWhenRedisFails() {
  const store = makeRedisStore();
  const hub = new ChatHub({ redisMesh: makeRedisMesh(store, { evalFails: true }), limits: LIMITS });
  const arn = 'arn:rate-fallback';
  for (let i = 0; i < 3; i++) await hub.sendMessage({ arn, userInfo: user('u1'), content: `m${i}` });
  await expectLimitError(
    hub.sendMessage({ arn, userInfo: user('u1'), content: 'm3' }),
    { errorCode: 429, violation: 'rate' }
  );
}

async function testTokenBucketRefills() {
  let now = 1_000_000;
  const limiter = new ChatSendLimiter({ limits: { ...LIMITS, sendBurst: 2, sendRefillMs: 1000 }, now: () => now });
  const send = () => limiter.check({ arn: 'a', userId: 'u' });
  assert.strictEqual((await send()).allowed, true);
  assert.strictEqual((await send()).allowed, true);
  const refused = await send();
  assert.strictEqual(refused.allowed, false);
  assert.strictEqual(refused.retryAfterMs, 1000);
  now += 500;
  assert.strictEqual((await send()).retryAfterMs, 500, 'half a token has refilled');
  now += 500;
  assert.strictEqual((await send()).allowed, true, 'one token after one refill interval');
  assert.strictEqual((await send()).allowed, false);
  now += 10_000;
  assert.strictEqual((await send()).allowed, true);
  assert.strictEqual((await send()).allowed, true);
  assert.strictEqual((await send()).allowed, false, 'refill is capped at the burst size');
}

// ── Slow mode ─────────────────────────────────────────────────────────

async function testSlowModeIsPersistedAndEnforcedOnEveryPod() {
  const store = makeRedisStore();
  const unlimited = { ...LIMITS, sendBurst: Infinity };
  const podA = new ChatHub({ redisMesh: makeRedisMesh(store), limits: unlimited });
  const podB = new ChatHub({ redisMesh: makeRedisMesh(store), limits: unlimited });
  const arn = 'arn:slow';

  assert.strictEqual(await podB.getSlowMode(arn), 0);
  const r = await podA.setSlowMode(arn, 30);
  assert.deepStrictEqual(r, { arn, intervalSeconds: 30, persisted: true });
  assert.strictEqual(await podB.getSlowMode(arn), 30, 'another pod reads the setting');

  await podB.sendMessage({ arn, userInfo: user('viewer'), content: 'first' });
  const e = await expectLimitError(
    podB.sendMessage({ arn, userInfo: user('viewer'), content: 'second' }),
    { errorCode: 429, violation: 'slow_mode' }
  );
  assert.ok(e.retryAfterMs > 29_000 && e.retryAfterMs <= 30_000, `retryAfterMs ${e.retryAfterMs}`);
  await expectLimitError(
    podA.sendMessage({ arn, userInfo: user('viewer'), content: 'via the other pod' }),
    { errorCode: 429, violation: 'slow_mode' }
  );
  // Other users each get their own interval.
  await podA.sendMessage({ arn, userInfo: user('another-viewer'), content: 'hello' });

  await podB.clearSlowMode(arn);
  assert.strictEqual(await podA.getSlowMode(arn), 0);
  await podA.sendMessage({ arn, userInfo: user('viewer'), content: 'after clear' });
}

async function testModeratorsAreExemptFromSlowModeOnly() {
  const store = makeRedisStore();
  const hub = new ChatHub({ redisMesh: makeRedisMesh(store), limits: LIMITS });
  const arn = 'arn:slow-mod';
  await hub.setSlowMode(arn, 60);
  for (const caps of [['SEND_MESSAGE', 'DELETE_MESSAGE'], ['SEND_MESSAGE', 'DISCONNECT_USER']]) {
    const mod = user(`mod-${caps[1]}`, caps);
    await hub.sendMessage({ arn, userInfo: mod, content: 'one' });
    await hub.sendMessage({ arn, userInfo: mod, content: 'two' });
    await hub.sendMessage({ arn, userInfo: mod, content: 'three' });
    // Still bounded by the send rate (burst 3).
    await expectLimitError(
      hub.sendMessage({ arn, userInfo: mod, content: 'four' }),
      { errorCode: 429, violation: 'rate' }
    );
  }
  await hub.sendMessage({ arn, userInfo: user('viewer'), content: 'one' });
  await expectLimitError(
    hub.sendMessage({ arn, userInfo: user('viewer'), content: 'two' }),
    { errorCode: 429, violation: 'slow_mode' }
  );
}

async function testSlowModeWithoutRedisIsPodLocal() {
  const hub = new ChatHub({ limits: { ...LIMITS, sendBurst: Infinity } });
  const r = await hub.setSlowMode('arn:solo', 5);
  assert.deepStrictEqual(r, { arn: 'arn:solo', intervalSeconds: 5, persisted: false });
  await hub.sendMessage({ arn: 'arn:solo', userInfo: user('u'), content: 'a' });
  await expectLimitError(
    hub.sendMessage({ arn: 'arn:solo', userInfo: user('u'), content: 'b' }),
    { errorCode: 429, violation: 'slow_mode' }
  );
}

async function testSlowModeIntervalValidation() {
  const hub = new ChatHub({ redisMesh: makeRedisMesh(makeRedisStore()), limits: LIMITS });
  for (const bad of [-1, 1.5, '30', 3601, NaN]) {
    await expectLimitError(hub.setSlowMode('arn:v', bad), { errorCode: 400, violation: 'invalid_field' });
  }
  const down = makeRedisMesh(makeRedisStore());
  down.connected = false;
  const hubDown = new ChatHub({ redisMesh: down, limits: LIMITS });
  await expectLimitError(hubDown.setSlowMode('arn:v', 10), { errorCode: 503, violation: 'invalid_field' });
  assert.strictEqual(await hubDown.getSlowMode('arn:v'), 0, 'a refused change is not applied locally');
}

// ── Connection cap ────────────────────────────────────────────────────

async function testConnectionCapClosesOldestSocketOfSameUser() {
  const hub = new ChatHub({ limits: { ...LIMITS, maxConnectionsPerUser: 2 } });
  const arn = 'arn:conn';
  const a1 = makeWs(); const a2 = makeWs(); const a3 = makeWs();
  const other = makeWs();
  await hub.subscribe(arn, a1, user('alice'));
  await hub.subscribe(arn, other, user('bob'));
  await hub.subscribe(arn, a2, user('alice'));
  assert.strictEqual(a1.closedWith, null, 'at the cap nothing is closed');
  await hub.subscribe(arn, a3, user('alice'));

  assert.deepStrictEqual(a1.closedWith, { code: ChatHub.CLOSE_TOO_MANY_CONNECTIONS, reason: 'too many connections' });
  assert.strictEqual(a1.sent.length, 1);
  assert.strictEqual(a1.sent[0].Type, 'ERROR');
  assert.strictEqual(a1.sent[0].ErrorCode, 429);
  assert.strictEqual(a2.closedWith, null);
  assert.strictEqual(a3.closedWith, null, 'the newest socket stays open');
  assert.strictEqual(other.closedWith, null, 'other users are untouched');
  const remaining = [...hub.channels.get(arn)].map((e) => e.ws);
  assert.strictEqual(remaining.length, 3);
  for (const ws of [other, a2, a3]) assert.ok(remaining.includes(ws));
  assert.ok(!remaining.includes(a1));

  // Another channel has its own count.
  const b1 = makeWs();
  await hub.subscribe('arn:conn-2', b1, user('alice'));
  assert.strictEqual(b1.closedWith, null);
}

async function main() {
  console.log('\n=== chat limits: content, attributes, send rate, slow mode, connections ===');
  const tests = [
    ['limits default sensibly and follow the cap env parsing rules', testDefaultsAndEnvParsing],
    ['content longer than the maximum is refused; length counts characters, not UTF-16 units', testContentLengthCountsCodePoints],
    ['a refused message is neither persisted nor charged to the send bucket', testOversizedMessageIsNotPersisted],
    ['attributes are limited in entry count and total size; RequestId is bounded', testAttributeCountAndSize],
    ['the send bucket is per user and channel and shared by every pod through Redis', testRateLimitIsSharedAcrossPods],
    ['when Redis fails the send bucket is enforced in pod memory', testRateLimitFallsBackToPodMemoryWhenRedisFails],
    ['the token bucket refills at the configured rate up to the burst size', testTokenBucketRefills],
    ['slow mode set on one pod is enforced on every pod and can be cleared', testSlowModeIsPersistedAndEnforcedOnEveryPod],
    ['users with DELETE_MESSAGE or DISCONNECT_USER skip slow mode but not the send rate', testModeratorsAreExemptFromSlowModeOnly],
    ['without Redis, slow mode applies on the single pod', testSlowModeWithoutRedisIsPodLocal],
    ['slow-mode interval is validated and is not changed while Redis is down', testSlowModeIntervalValidation],
    ['a user over the connection cap loses their oldest socket on that channel', testConnectionCapClosesOldestSocketOfSameUser],
  ];
  let passed = 0;
  for (const [name, fn] of tests) if (await runTest(name, fn)) passed++;
  console.log(`\n${passed}/${tests.length} passed`);
  process.exit(passed === tests.length ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
