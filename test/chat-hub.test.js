/**
 * Unit tests for ChatHub subscribe/unsubscribe and message fan-out (hub#620).
 *
 * ChatHub is the core IVS Chat wire-protocol implementation (255 LOC).
 * These tests cover:
 *  - subscribe/unsubscribe and local subscriber set management
 *  - _broadcast message fan-out (readyState check, JSON serialization, sent count)
 *  - _gcRecentBus dedup-id expiry logic
 *  - _onBusMessage cross-pod message handling and USER_DISCONNECTED cleanup
 *
 * All tests use mocked WebSocket and redisMesh — no real Redis or network required.
 */

'use strict';

const assert = require('assert');
const ChatHub = require('../src/chat/ChatHub');

function mockWebSocket(readyState = 1) {
  return {
    readyState,
    _chatEntry: null,
    _chatArn: null,
    _sentMessages: [],
    send(data) {
      this._sentMessages.push(data);
    },
    close(code, reason) {
      this.readyState = 3;
      this._closeCode = code;
      this._closeReason = reason;
    },
  };
}

function mockRedisMesh() {
  return {
    connected: false,
    client: {
      publish: async () => {},
      rPush: async () => {},
      lTrim: async () => {},
      lRange: async () => [],
    },
    duplicateForPubSub() {
      return {
        isOpen: false,
        connect: async () => {},
        subscribe: async () => {},
        quit: () => {},
      };
    },
  };
}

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

async function main() {
  console.log('\n=== ChatHub subscribe/unsubscribe and message fan-out (hub#620) ===');
  let pass = 0, fail = 0;

  // ── subscribe tests ──────────────────────────────────────────────────────

  if (await runTest('subscribe: adds entry to channels map', () => {
    const hub = new ChatHub();
    const ws = mockWebSocket();
    const userInfo = { userId: 'user-1', attributes: { name: 'Alice' } };

    hub.subscribe('arn:channel:123', ws, userInfo);

    assert.strictEqual(hub.channels.size, 1, 'should have one channel');
    const subscribers = hub.channels.get('arn:channel:123');
    assert.strictEqual(subscribers.size, 1, 'should have one subscriber');
  })) pass++; else fail++;

  if (await runTest('subscribe: sets ws._chatEntry and ws._chatArn', () => {
    const hub = new ChatHub();
    const ws = mockWebSocket();

    hub.subscribe('arn:channel:456', ws, { userId: 'user-2' });

    assert.notStrictEqual(ws._chatEntry, null, '_chatEntry should be set');
    assert.strictEqual(ws._chatArn, 'arn:channel:456', '_chatArn should match arn');
    assert.strictEqual(ws._chatEntry.ws, ws, 'entry should reference ws');
    assert.strictEqual(ws._chatEntry.userInfo.userId, 'user-2');
  })) pass++; else fail++;

  if (await runTest('subscribe: userInfo defaults to empty object if omitted', () => {
    const hub = new ChatHub();
    const ws = mockWebSocket();

    hub.subscribe('arn:channel:789', ws);

    const entry = ws._chatEntry;
    assert.deepStrictEqual(entry.userInfo, {}, 'userInfo should default to {}');
  })) pass++; else fail++;

  if (await runTest('subscribe: multiple subscribers on same channel', () => {
    const hub = new ChatHub();
    const ws1 = mockWebSocket();
    const ws2 = mockWebSocket();

    hub.subscribe('arn:channel:multi', ws1, { userId: 'alice' });
    hub.subscribe('arn:channel:multi', ws2, { userId: 'bob' });

    const subscribers = hub.channels.get('arn:channel:multi');
    assert.strictEqual(subscribers.size, 2, 'should have two subscribers');
  })) pass++; else fail++;

  if (await runTest('subscribe: same ws can subscribe to different channels', () => {
    const hub = new ChatHub();
    const ws = mockWebSocket();

    hub.subscribe('arn:channel:a', ws, { userId: 'user-1' });
    // Re-subscribe to different channel (ws._chatArn gets overwritten)
    hub.subscribe('arn:channel:b', ws, { userId: 'user-1' });

    assert.strictEqual(hub.channels.size, 2, 'should have two channels');
    assert.strictEqual(ws._chatArn, 'arn:channel:b', 'ws._chatArn reflects last subscribe');
  })) pass++; else fail++;

  // ── unsubscribe tests ────────────────────────────────────────────────────

  if (await runTest('unsubscribe: removes entry from channel set', () => {
    const hub = new ChatHub();
    const ws = mockWebSocket();
    hub.subscribe('arn:channel:123', ws);

    hub.unsubscribe('arn:channel:123', ws);

    const subscribers = hub.channels.get('arn:channel:123');
    assert.strictEqual(subscribers, undefined, 'channel should be removed when empty');
  })) pass++; else fail++;

  if (await runTest('unsubscribe: no-op when arn not found', () => {
    const hub = new ChatHub();
    const ws = mockWebSocket();

    hub.unsubscribe('arn:channel:nonexistent', ws); // should not throw

    assert.strictEqual(hub.channels.size, 0);
  })) pass++; else fail++;

  if (await runTest('unsubscribe: no-op when ws._chatEntry is null', () => {
    const hub = new ChatHub();
    const ws1 = mockWebSocket();
    const ws2 = mockWebSocket();
    hub.subscribe('arn:channel:123', ws1);

    hub.unsubscribe('arn:channel:123', ws2); // ws2 never subscribed

    const subscribers = hub.channels.get('arn:channel:123');
    assert.strictEqual(subscribers.size, 1, 'ws1 should still be subscribed');
  })) pass++; else fail++;

  if (await runTest('unsubscribe: deletes channel when last subscriber leaves', () => {
    const hub = new ChatHub();
    const ws1 = mockWebSocket();
    const ws2 = mockWebSocket();
    hub.subscribe('arn:channel:multi', ws1);
    hub.subscribe('arn:channel:multi', ws2);

    hub.unsubscribe('arn:channel:multi', ws1);
    assert.strictEqual(hub.channels.get('arn:channel:multi').size, 1, 'one subscriber remains');

    hub.unsubscribe('arn:channel:multi', ws2);
    assert.strictEqual(hub.channels.get('arn:channel:multi'), undefined, 'channel should be deleted');
  })) pass++; else fail++;

  // ── _broadcast tests ─────────────────────────────────────────────────────

  if (await runTest('_broadcast: sends JSON to all readyState=1 subscribers', () => {
    const hub = new ChatHub();
    const ws1 = mockWebSocket(1);
    const ws2 = mockWebSocket(1);
    hub.subscribe('arn:channel:123', ws1);
    hub.subscribe('arn:channel:123', ws2);

    const payload = { Type: 'MESSAGE', Content: 'hello' };
    const sent = hub._broadcast('arn:channel:123', payload);

    assert.strictEqual(sent, 2, 'should send to 2 subscribers');
    assert.strictEqual(ws1._sentMessages.length, 1);
    assert.strictEqual(ws2._sentMessages.length, 1);
    const parsed = JSON.parse(ws1._sentMessages[0]);
    assert.strictEqual(parsed.Content, 'hello');
  })) pass++; else fail++;

  if (await runTest('_broadcast: skips subscribers with readyState !== 1', () => {
    const hub = new ChatHub();
    const ws1 = mockWebSocket(1); // OPEN
    const ws2 = mockWebSocket(0); // CONNECTING
    const ws3 = mockWebSocket(3); // CLOSED
    hub.subscribe('arn:channel:123', ws1);
    hub.subscribe('arn:channel:123', ws2);
    hub.subscribe('arn:channel:123', ws3);

    const payload = { Type: 'MESSAGE', Content: 'test' };
    const sent = hub._broadcast('arn:channel:123', payload);

    assert.strictEqual(sent, 1, 'should only send to ws1');
    assert.strictEqual(ws1._sentMessages.length, 1);
    assert.strictEqual(ws2._sentMessages.length, 0);
    assert.strictEqual(ws3._sentMessages.length, 0);
  })) pass++; else fail++;

  if (await runTest('_broadcast: returns 0 when channel has no subscribers', () => {
    const hub = new ChatHub();
    const sent = hub._broadcast('arn:channel:nonexistent', { Type: 'MESSAGE' });
    assert.strictEqual(sent, 0);
  })) pass++; else fail++;

  if (await runTest('_broadcast: catches and ignores ws.send errors', () => {
    const hub = new ChatHub();
    const ws = mockWebSocket(1);
    ws.send = () => { throw new Error('send failed'); };
    hub.subscribe('arn:channel:123', ws);

    const sent = hub._broadcast('arn:channel:123', { Type: 'MESSAGE' });

    assert.strictEqual(sent, 0, 'should return 0 when send throws');
  })) pass++; else fail++;

  // ── _gcRecentBus tests ───────────────────────────────────────────────────

  if (await runTest('_gcRecentBus: deletes expired ids', () => {
    const hub = new ChatHub();
    const now = 100_000;
    hub._recentBusIds.set('id-1', now - 1000); // expired
    hub._recentBusIds.set('id-2', now + 10_000); // not expired
    hub._recentBusGcAt = 0; // force GC to run

    hub._gcRecentBus(now);

    assert.strictEqual(hub._recentBusIds.has('id-1'), false, 'expired id should be deleted');
    assert.strictEqual(hub._recentBusIds.has('id-2'), true, 'non-expired id should remain');
  })) pass++; else fail++;

  if (await runTest('_gcRecentBus: throttles to once per 30s', () => {
    const hub = new ChatHub();
    const now = 100_000;
    hub._recentBusIds.set('id-1', now - 1000); // expired
    hub._recentBusGcAt = now - 10_000; // GC ran 10s ago

    hub._gcRecentBus(now);

    // GC should NOT run because throttle < 30s
    assert.strictEqual(hub._recentBusIds.has('id-1'), true, 'expired id should NOT be deleted (throttled)');
  })) pass++; else fail++;

  if (await runTest('_gcRecentBus: updates _recentBusGcAt when GC runs', () => {
    const hub = new ChatHub();
    const now = 100_000;
    hub._recentBusGcAt = 0;

    hub._gcRecentBus(now);

    assert.strictEqual(hub._recentBusGcAt, now, '_recentBusGcAt should be updated');
  })) pass++; else fail++;

  // ── _onBusMessage tests ──────────────────────────────────────────────────

  if (await runTest('_onBusMessage: broadcasts valid JSON payload', () => {
    const hub = new ChatHub();
    const ws = mockWebSocket(1);
    hub.subscribe('arn:channel:123', ws);

    const payload = { Type: 'MESSAGE', Content: 'from-bus' };
    hub._onBusMessage('arn:channel:123', JSON.stringify(payload));

    assert.strictEqual(ws._sentMessages.length, 1);
    const parsed = JSON.parse(ws._sentMessages[0]);
    assert.strictEqual(parsed.Content, 'from-bus');
  })) pass++; else fail++;

  if (await runTest('_onBusMessage: ignores malformed JSON', () => {
    const hub = new ChatHub();
    const ws = mockWebSocket(1);
    hub.subscribe('arn:channel:123', ws);

    hub._onBusMessage('arn:channel:123', '{not-json');

    assert.strictEqual(ws._sentMessages.length, 0, 'malformed JSON should be ignored');
  })) pass++; else fail++;

  if (await runTest('_onBusMessage: ignores non-object payloads', () => {
    const hub = new ChatHub();
    const ws = mockWebSocket(1);
    hub.subscribe('arn:channel:123', ws);

    hub._onBusMessage('arn:channel:123', JSON.stringify('string-payload'));

    assert.strictEqual(ws._sentMessages.length, 0, 'non-object payload should be ignored');
  })) pass++; else fail++;

  if (await runTest('_onBusMessage: skips deduped ids', () => {
    const hub = new ChatHub();
    const ws = mockWebSocket(1);
    hub.subscribe('arn:channel:123', ws);
    const now = Date.now();
    hub._recentBusIds.set('msg-1', now + 60_000);

    const payload = { Type: 'MESSAGE', Id: 'msg-1', Content: 'deduped' };
    hub._onBusMessage('arn:channel:123', JSON.stringify(payload));

    assert.strictEqual(ws._sentMessages.length, 0, 'deduped id should be skipped');
  })) pass++; else fail++;

  if (await runTest('_onBusMessage: calls _gcRecentBus', () => {
    const hub = new ChatHub();
    const ws = mockWebSocket(1);
    hub.subscribe('arn:channel:123', ws);
    const now = Date.now();
    hub._recentBusIds.set('expired-id', now - 70_000);
    hub._recentBusGcAt = 0; // force GC to run

    const payload = { Type: 'MESSAGE', Content: 'trigger-gc' };
    hub._onBusMessage('arn:channel:123', JSON.stringify(payload));

    assert.strictEqual(hub._recentBusIds.has('expired-id'), false, 'expired id should be GC-ed');
  })) pass++; else fail++;

  if (await runTest('_onBusMessage: USER_DISCONNECTED closes matching local sockets', () => {
    const hub = new ChatHub();
    const ws1 = mockWebSocket(1);
    const ws2 = mockWebSocket(1);
    hub.subscribe('arn:channel:123', ws1, { userId: 'user-alice' });
    hub.subscribe('arn:channel:123', ws2, { userId: 'user-bob' });

    const payload = { Type: 'USER_DISCONNECTED', UserId: 'user-alice', Reason: 'kicked' };
    hub._onBusMessage('arn:channel:123', JSON.stringify(payload));

    assert.strictEqual(ws1.readyState, 3, 'ws1 should be closed');
    assert.strictEqual(ws1._closeCode, 4001);
    assert.strictEqual(ws1._closeReason, 'kicked');
    assert.strictEqual(ws2.readyState, 1, 'ws2 should remain open');
    assert.strictEqual(hub.channels.get('arn:channel:123').size, 1, 'ws1 should be removed from set');
  })) pass++; else fail++;

  if (await runTest('_onBusMessage: USER_DISCONNECTED deletes channel when last subscriber', () => {
    const hub = new ChatHub();
    const ws = mockWebSocket(1);
    hub.subscribe('arn:channel:123', ws, { userId: 'user-alice' });

    const payload = { Type: 'USER_DISCONNECTED', UserId: 'user-alice', Reason: 'kicked' };
    hub._onBusMessage('arn:channel:123', JSON.stringify(payload));

    assert.strictEqual(hub.channels.get('arn:channel:123'), undefined, 'channel should be deleted');
  })) pass++; else fail++;

  if (await runTest('_onBusMessage: USER_DISCONNECTED skips non-matching userIds', () => {
    const hub = new ChatHub();
    const ws = mockWebSocket(1);
    hub.subscribe('arn:channel:123', ws, { userId: 'user-alice' });

    const payload = { Type: 'USER_DISCONNECTED', UserId: 'user-bob', Reason: 'kicked' };
    hub._onBusMessage('arn:channel:123', JSON.stringify(payload));

    assert.strictEqual(ws.readyState, 1, 'ws should remain open');
    assert.strictEqual(hub.channels.get('arn:channel:123').size, 1);
  })) pass++; else fail++;

  if (await runTest('_onBusMessage: USER_DISCONNECTED handles subscribers without userInfo', () => {
    const hub = new ChatHub();
    const ws1 = mockWebSocket(1);
    const ws2 = mockWebSocket(1);
    hub.subscribe('arn:channel:123', ws1); // no userInfo
    hub.subscribe('arn:channel:123', ws2, { userId: 'user-alice' });

    const payload = { Type: 'USER_DISCONNECTED', UserId: 'user-alice', Reason: 'kicked' };
    hub._onBusMessage('arn:channel:123', JSON.stringify(payload));

    assert.strictEqual(ws1.readyState, 1, 'ws1 (no userInfo) should remain open');
    assert.strictEqual(ws2.readyState, 3, 'ws2 should be closed');
  })) pass++; else fail++;

  // ── closeAll tests ───────────────────────────────────────────────────────

  if (await runTest('closeAll: closes all WebSockets and clears channels', () => {
    const hub = new ChatHub();
    const ws1 = mockWebSocket(1);
    const ws2 = mockWebSocket(1);
    hub.subscribe('arn:channel:a', ws1);
    hub.subscribe('arn:channel:b', ws2);

    hub.closeAll();

    assert.strictEqual(ws1.readyState, 3, 'ws1 should be closed');
    assert.strictEqual(ws2.readyState, 3, 'ws2 should be closed');
    assert.strictEqual(hub.channels.size, 0, 'channels map should be cleared');
  })) pass++; else fail++;

  if (await runTest('closeAll: quits _busSubscriber if present', () => {
    const hub = new ChatHub();
    let quitCalled = false;
    hub._busSubscriber = { quit: () => { quitCalled = true; } };
    hub._busSubArns.add('arn:channel:123');

    hub.closeAll();

    assert.strictEqual(quitCalled, true, '_busSubscriber.quit should be called');
    assert.strictEqual(hub._busSubscriber, null);
    assert.strictEqual(hub._busSubArns.size, 0);
  })) pass++; else fail++;

  if (await runTest('sendSystemMessage: broadcasts EVENT payload to subscribers', async () => {
    const hub = new ChatHub();
    const ws = mockWebSocket();
    const userInfo = { userId: 'u1', attributes: {} };
    await hub.subscribe('arn:sys:1', ws, userInfo);

    await hub.sendSystemMessage('arn:sys:1', { type: 'reaction_sent', emoji: '👍', userId: 'u1' });

    assert.strictEqual(ws._sentMessages.length, 1);
    const msg = JSON.parse(ws._sentMessages[0]);
    assert.strictEqual(msg.Type, 'EVENT');
    assert.strictEqual(msg.type, 'reaction_sent');
    assert.strictEqual(msg.emoji, '👍');
    assert.ok(msg.SendTime, 'SendTime should be set');

    hub.closeAll();
  })) pass++; else fail++;

  if (await runTest('sendSystemMessage: returns 0 when no subscribers', async () => {
    const hub = new ChatHub();
    const sent = await hub.sendSystemMessage('arn:nosubs', { type: 'ping' });
    assert.strictEqual(sent, 0);
  })) pass++; else fail++;

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
