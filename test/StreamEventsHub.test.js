/**
 * Unit tests for src/ws/streamEvents.js
 *
 * Run with: node test/StreamEventsHub.test.js
 */

const assert = require('assert');
const StreamEventsHub = require('../src/ws/streamEvents');

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
}

// Mock socket.io socket
function createMockSocket() {
  return {
    id: `sock-${Math.random().toString(36).slice(2, 9)}`,
    emitted: [],
    emit(event, data) {
      this.emitted.push({ event, data });
    }
  };
}

console.log('StreamEventsHub');

// subscribe tests
test('subscribes socket to a channel', () => {
  const hub = new StreamEventsHub();
  const socket = createMockSocket();
  hub.subscribe('arn:channel:123', socket);
  assert.strictEqual(hub.subscriberCount('arn:channel:123'), 1);
});

test('multiple sockets can subscribe to same channel', () => {
  const hub = new StreamEventsHub();
  const sock1 = createMockSocket();
  const sock2 = createMockSocket();
  hub.subscribe('arn:channel:123', sock1);
  hub.subscribe('arn:channel:123', sock2);
  assert.strictEqual(hub.subscriberCount('arn:channel:123'), 2);
});

test('same socket can subscribe to multiple channels', () => {
  const hub = new StreamEventsHub();
  const socket = createMockSocket();
  hub.subscribe('arn:channel:123', socket);
  hub.subscribe('arn:channel:456', socket);
  assert.strictEqual(hub.subscriberCount('arn:channel:123'), 1);
  assert.strictEqual(hub.subscriberCount('arn:channel:456'), 1);
});

test('subscribe ignores null or missing arn', () => {
  const hub = new StreamEventsHub();
  const socket = createMockSocket();
  hub.subscribe(null, socket);
  hub.subscribe(undefined, socket);
  hub.subscribe('', socket);
  assert.strictEqual(hub.subscriberCount(null), 0);
  assert.strictEqual(hub.subscriberCount(undefined), 0);
  assert.strictEqual(hub.subscriberCount(''), 0);
});

test('subscribe ignores null or missing socket', () => {
  const hub = new StreamEventsHub();
  hub.subscribe('arn:channel:123', null);
  hub.subscribe('arn:channel:123', undefined);
  assert.strictEqual(hub.subscriberCount('arn:channel:123'), 0);
});

// unsubscribe tests
test('unsubscribes socket from a channel', () => {
  const hub = new StreamEventsHub();
  const socket = createMockSocket();
  hub.subscribe('arn:channel:123', socket);
  hub.unsubscribe('arn:channel:123', socket);
  assert.strictEqual(hub.subscriberCount('arn:channel:123'), 0);
});

test('unsubscribe removes only the specified socket', () => {
  const hub = new StreamEventsHub();
  const sock1 = createMockSocket();
  const sock2 = createMockSocket();
  hub.subscribe('arn:channel:123', sock1);
  hub.subscribe('arn:channel:123', sock2);
  hub.unsubscribe('arn:channel:123', sock1);
  assert.strictEqual(hub.subscriberCount('arn:channel:123'), 1);
});

test('unsubscribe from unknown channel does not throw', () => {
  const hub = new StreamEventsHub();
  const socket = createMockSocket();
  hub.unsubscribe('arn:channel:unknown', socket);
  // Should not throw, no assertion needed
});

test('unsubscribe cleans up empty channel subscription sets', () => {
  const hub = new StreamEventsHub();
  const socket = createMockSocket();
  hub.subscribe('arn:channel:123', socket);
  hub.unsubscribe('arn:channel:123', socket);
  // Internal map should be cleaned up
  assert.strictEqual(hub.subs.has('arn:channel:123'), false);
});

// unsubscribeAll tests
test('unsubscribeAll removes socket from all channels', () => {
  const hub = new StreamEventsHub();
  const socket = createMockSocket();
  const otherSocket = createMockSocket();
  hub.subscribe('arn:channel:123', socket);
  hub.subscribe('arn:channel:456', socket);
  hub.subscribe('arn:channel:123', otherSocket);

  hub.unsubscribeAll(socket);

  assert.strictEqual(hub.subscriberCount('arn:channel:123'), 1);
  assert.strictEqual(hub.subscriberCount('arn:channel:456'), 0);
});

test('unsubscribeAll cleans up empty channel sets', () => {
  const hub = new StreamEventsHub();
  const socket = createMockSocket();
  hub.subscribe('arn:channel:123', socket);
  hub.subscribe('arn:channel:456', socket);

  hub.unsubscribeAll(socket);

  assert.strictEqual(hub.subs.has('arn:channel:123'), false);
  assert.strictEqual(hub.subs.has('arn:channel:456'), false);
});

test('unsubscribeAll on unknown socket does not throw', () => {
  const hub = new StreamEventsHub();
  const socket = createMockSocket();
  hub.unsubscribeAll(socket);
  // Should not throw
});

// emit tests
test('emit sends event to all subscribed sockets', () => {
  const hub = new StreamEventsHub();
  const sock1 = createMockSocket();
  const sock2 = createMockSocket();
  hub.subscribe('arn:channel:123', sock1);
  hub.subscribe('arn:channel:123', sock2);

  hub.emit('arn:channel:123', 'producer.added', { producerId: 'prod-1' });

  assert.strictEqual(sock1.emitted.length, 1);
  assert.strictEqual(sock2.emitted.length, 1);
  assert.strictEqual(sock1.emitted[0].event, 'stream-event');
  assert.strictEqual(sock1.emitted[0].data.type, 'producer.added');
  assert.strictEqual(sock1.emitted[0].data.channelArn, 'arn:channel:123');
  assert.strictEqual(sock1.emitted[0].data.data.producerId, 'prod-1');
});

test('emit includes occurredAt timestamp', () => {
  const hub = new StreamEventsHub();
  const socket = createMockSocket();
  hub.subscribe('arn:channel:123', socket);

  const before = new Date().toISOString();
  hub.emit('arn:channel:123', 'participant.joined', {});
  const after = new Date().toISOString();

  assert.strictEqual(socket.emitted.length, 1);
  const occurredAt = socket.emitted[0].data.occurredAt;
  assert.ok(occurredAt >= before && occurredAt <= after);
});

test('emit to unknown channel does not throw', () => {
  const hub = new StreamEventsHub();
  hub.emit('arn:channel:unknown', 'producer.added', {});
  // Should not throw
});

test('emit to channel with no subscribers does not throw', () => {
  const hub = new StreamEventsHub();
  const socket = createMockSocket();
  hub.subscribe('arn:channel:123', socket);
  hub.unsubscribe('arn:channel:123', socket);

  hub.emit('arn:channel:123', 'producer.added', {});
  // Should not throw
});

test('emit handles missing payload (defaults to empty object)', () => {
  const hub = new StreamEventsHub();
  const socket = createMockSocket();
  hub.subscribe('arn:channel:123', socket);

  hub.emit('arn:channel:123', 'participant.left');

  assert.strictEqual(socket.emitted.length, 1);
  assert.deepStrictEqual(socket.emitted[0].data.data, {});
});

test('emit does not send to sockets subscribed to different channel', () => {
  const hub = new StreamEventsHub();
  const sock1 = createMockSocket();
  const sock2 = createMockSocket();
  hub.subscribe('arn:channel:123', sock1);
  hub.subscribe('arn:channel:456', sock2);

  hub.emit('arn:channel:123', 'producer.added', {});

  assert.strictEqual(sock1.emitted.length, 1);
  assert.strictEqual(sock2.emitted.length, 0);
});

test('emit handles socket emit failure gracefully', () => {
  const hub = new StreamEventsHub();
  const brokenSocket = {
    id: 'broken',
    emit() { throw new Error('Socket error'); }
  };
  const goodSocket = createMockSocket();

  hub.subscribe('arn:channel:123', brokenSocket);
  hub.subscribe('arn:channel:123', goodSocket);

  // Should not throw even though one socket fails
  hub.emit('arn:channel:123', 'producer.added', {});

  assert.strictEqual(goodSocket.emitted.length, 1);
});

// subscriberCount tests
test('subscriberCount returns 0 for unknown channel', () => {
  const hub = new StreamEventsHub();
  assert.strictEqual(hub.subscriberCount('arn:channel:unknown'), 0);
});

test('subscriberCount returns correct count', () => {
  const hub = new StreamEventsHub();
  const sock1 = createMockSocket();
  const sock2 = createMockSocket();
  const sock3 = createMockSocket();

  hub.subscribe('arn:channel:123', sock1);
  hub.subscribe('arn:channel:123', sock2);
  hub.subscribe('arn:channel:123', sock3);

  assert.strictEqual(hub.subscriberCount('arn:channel:123'), 3);
});

test('subscriberCount decrements after unsubscribe', () => {
  const hub = new StreamEventsHub();
  const sock1 = createMockSocket();
  const sock2 = createMockSocket();

  hub.subscribe('arn:channel:123', sock1);
  hub.subscribe('arn:channel:123', sock2);
  assert.strictEqual(hub.subscriberCount('arn:channel:123'), 2);

  hub.unsubscribe('arn:channel:123', sock1);
  assert.strictEqual(hub.subscriberCount('arn:channel:123'), 1);
});

if (process.exitCode === 1) {
  console.log('\nStreamEventsHub.test.js: FAILED');
} else {
  console.log('StreamEventsHub.test.js: passed');
}
