/**
 * Unit tests for src/ws/streamEvents.js — StreamEventsHub (real-time WebSocket events)
 *
 * Validates:
 *   1. subscribe(arn, socket): adds socket to channel subscription set
 *   2. unsubscribe(arn, socket): removes socket from channel, cleans up empty sets
 *   3. unsubscribeAll(socket): removes socket from all channels on disconnect
 *   4. emit(arn, eventType, payload): delivers events to subscribed sockets
 *   5. subscriberCount(arn): returns count of subscribers
 *   6. Edge cases: null/undefined params, emit to empty channel, socket.emit() throws
 */

const { describe, it } = require('node:test');
const assert = require('assert');
const StreamEventsHub = require('../../src/ws/streamEvents');

// ── Test helpers ─────────────────────────────────────────────────────────────

function makeMockSocket() {
  const emitted = [];

  return {
    emitted,
    emit(event, data) {
      emitted.push({ event, data });
    },
    getEmitted: () => emitted
  };
}

function makeFaultySocket() {
  return {
    emit() {
      throw new Error('Socket disconnected');
    }
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('src/ws/streamEvents.js', () => {
  describe('subscribe()', () => {
    it('adds socket to channel subscription set', () => {
      const hub = new StreamEventsHub();
      const socket = makeMockSocket();

      hub.subscribe('arn:channel:test', socket);

      assert.strictEqual(hub.subscriberCount('arn:channel:test'), 1);
    });

    it('allows multiple sockets to subscribe to same channel', () => {
      const hub = new StreamEventsHub();
      const sock1 = makeMockSocket();
      const sock2 = makeMockSocket();

      hub.subscribe('arn:channel:test', sock1);
      hub.subscribe('arn:channel:test', sock2);

      assert.strictEqual(hub.subscriberCount('arn:channel:test'), 2);
    });

    it('allows same socket to subscribe to multiple channels', () => {
      const hub = new StreamEventsHub();
      const socket = makeMockSocket();

      hub.subscribe('arn:channel:a', socket);
      hub.subscribe('arn:channel:b', socket);

      assert.strictEqual(hub.subscriberCount('arn:channel:a'), 1);
      assert.strictEqual(hub.subscriberCount('arn:channel:b'), 1);
    });

    it('does not add duplicate socket to same channel', () => {
      const hub = new StreamEventsHub();
      const socket = makeMockSocket();

      hub.subscribe('arn:channel:test', socket);
      hub.subscribe('arn:channel:test', socket);

      assert.strictEqual(hub.subscriberCount('arn:channel:test'), 1);
    });

    it('ignores null arn', () => {
      const hub = new StreamEventsHub();
      const socket = makeMockSocket();

      hub.subscribe(null, socket);

      // Should not throw, should not create subscription
      assert.strictEqual(hub.subscriberCount(null), 0);
    });

    it('ignores undefined socket', () => {
      const hub = new StreamEventsHub();

      hub.subscribe('arn:channel:test', undefined);

      assert.strictEqual(hub.subscriberCount('arn:channel:test'), 0);
    });
  });

  describe('unsubscribe()', () => {
    it('removes socket from channel', () => {
      const hub = new StreamEventsHub();
      const socket = makeMockSocket();

      hub.subscribe('arn:channel:test', socket);
      assert.strictEqual(hub.subscriberCount('arn:channel:test'), 1);

      hub.unsubscribe('arn:channel:test', socket);
      assert.strictEqual(hub.subscriberCount('arn:channel:test'), 0);
    });

    it('cleans up empty subscription set after last unsubscribe', () => {
      const hub = new StreamEventsHub();
      const sock1 = makeMockSocket();
      const sock2 = makeMockSocket();

      hub.subscribe('arn:channel:test', sock1);
      hub.subscribe('arn:channel:test', sock2);
      assert.strictEqual(hub.subscriberCount('arn:channel:test'), 2);

      hub.unsubscribe('arn:channel:test', sock1);
      assert.strictEqual(hub.subscriberCount('arn:channel:test'), 1);

      hub.unsubscribe('arn:channel:test', sock2);
      assert.strictEqual(hub.subscriberCount('arn:channel:test'), 0);

      // Verify the channel entry was removed from the Map
      assert.strictEqual(hub.subs.has('arn:channel:test'), false);
    });

    it('does nothing when unsubscribing from non-existent channel', () => {
      const hub = new StreamEventsHub();
      const socket = makeMockSocket();

      // Should not throw
      hub.unsubscribe('arn:channel:nonexistent', socket);
      assert.strictEqual(hub.subscriberCount('arn:channel:nonexistent'), 0);
    });

    it('does nothing when unsubscribing socket not in channel', () => {
      const hub = new StreamEventsHub();
      const sock1 = makeMockSocket();
      const sock2 = makeMockSocket();

      hub.subscribe('arn:channel:test', sock1);
      hub.unsubscribe('arn:channel:test', sock2); // sock2 was never subscribed

      assert.strictEqual(hub.subscriberCount('arn:channel:test'), 1);
    });
  });

  describe('unsubscribeAll()', () => {
    it('removes socket from all channels', () => {
      const hub = new StreamEventsHub();
      const socket = makeMockSocket();

      hub.subscribe('arn:channel:a', socket);
      hub.subscribe('arn:channel:b', socket);
      hub.subscribe('arn:channel:c', socket);

      assert.strictEqual(hub.subscriberCount('arn:channel:a'), 1);
      assert.strictEqual(hub.subscriberCount('arn:channel:b'), 1);
      assert.strictEqual(hub.subscriberCount('arn:channel:c'), 1);

      hub.unsubscribeAll(socket);

      assert.strictEqual(hub.subscriberCount('arn:channel:a'), 0);
      assert.strictEqual(hub.subscriberCount('arn:channel:b'), 0);
      assert.strictEqual(hub.subscriberCount('arn:channel:c'), 0);
    });

    it('cleans up empty channel sets', () => {
      const hub = new StreamEventsHub();
      const socket = makeMockSocket();

      hub.subscribe('arn:channel:a', socket);
      hub.subscribe('arn:channel:b', socket);

      hub.unsubscribeAll(socket);

      // Verify empty channels were removed from the Map
      assert.strictEqual(hub.subs.has('arn:channel:a'), false);
      assert.strictEqual(hub.subs.has('arn:channel:b'), false);
    });

    it('does not affect other sockets in same channels', () => {
      const hub = new StreamEventsHub();
      const sock1 = makeMockSocket();
      const sock2 = makeMockSocket();

      hub.subscribe('arn:channel:a', sock1);
      hub.subscribe('arn:channel:a', sock2);
      hub.subscribe('arn:channel:b', sock1);

      hub.unsubscribeAll(sock1);

      assert.strictEqual(hub.subscriberCount('arn:channel:a'), 1); // sock2 remains
      assert.strictEqual(hub.subscriberCount('arn:channel:b'), 0); // empty
    });

    it('does nothing when socket has no subscriptions', () => {
      const hub = new StreamEventsHub();
      const socket = makeMockSocket();

      // Should not throw
      hub.unsubscribeAll(socket);
    });
  });

  describe('emit()', () => {
    it('delivers event to all subscribed sockets', () => {
      const hub = new StreamEventsHub();
      const sock1 = makeMockSocket();
      const sock2 = makeMockSocket();

      hub.subscribe('arn:channel:test', sock1);
      hub.subscribe('arn:channel:test', sock2);

      hub.emit('arn:channel:test', 'participant.joined', { participantId: 'p123' });

      assert.strictEqual(sock1.emitted.length, 1);
      assert.strictEqual(sock2.emitted.length, 1);

      const event1 = sock1.emitted[0];
      assert.strictEqual(event1.event, 'stream-event');
      assert.strictEqual(event1.data.type, 'participant.joined');
      assert.strictEqual(event1.data.channelArn, 'arn:channel:test');
      assert.strictEqual(event1.data.data.participantId, 'p123');
      assert.ok(event1.data.occurredAt); // Timestamp present
    });

    it('includes all supported event types', () => {
      const hub = new StreamEventsHub();
      const socket = makeMockSocket();

      hub.subscribe('arn:channel:test', socket);

      hub.emit('arn:channel:test', 'producer.added', { producerId: 'prod1' });
      hub.emit('arn:channel:test', 'producer.removed', { producerId: 'prod1' });
      hub.emit('arn:channel:test', 'participant.joined', { participantId: 'p1' });
      hub.emit('arn:channel:test', 'participant.left', { participantId: 'p1' });

      assert.strictEqual(socket.emitted.length, 4);
      assert.strictEqual(socket.emitted[0].data.type, 'producer.added');
      assert.strictEqual(socket.emitted[1].data.type, 'producer.removed');
      assert.strictEqual(socket.emitted[2].data.type, 'participant.joined');
      assert.strictEqual(socket.emitted[3].data.type, 'participant.left');
    });

    it('does nothing when channel has no subscribers', () => {
      const hub = new StreamEventsHub();

      // Should not throw
      hub.emit('arn:channel:nonexistent', 'participant.joined', { participantId: 'p123' });
    });

    it('handles socket.emit() throwing without halting other deliveries', () => {
      const hub = new StreamEventsHub();
      const goodSocket = makeMockSocket();
      const faultySocket = makeFaultySocket();
      const anotherGoodSocket = makeMockSocket();

      hub.subscribe('arn:channel:test', goodSocket);
      hub.subscribe('arn:channel:test', faultySocket);
      hub.subscribe('arn:channel:test', anotherGoodSocket);

      // Should not throw even though faultySocket throws
      hub.emit('arn:channel:test', 'participant.joined', { participantId: 'p123' });

      // Both good sockets should have received the event
      assert.strictEqual(goodSocket.emitted.length, 1);
      assert.strictEqual(anotherGoodSocket.emitted.length, 1);
    });

    it('uses empty object for payload when not provided', () => {
      const hub = new StreamEventsHub();
      const socket = makeMockSocket();

      hub.subscribe('arn:channel:test', socket);

      hub.emit('arn:channel:test', 'participant.left');

      assert.strictEqual(socket.emitted.length, 1);
      assert.deepStrictEqual(socket.emitted[0].data.data, {});
    });

    it('sets occurredAt timestamp in ISO format', () => {
      const hub = new StreamEventsHub();
      const socket = makeMockSocket();

      hub.subscribe('arn:channel:test', socket);

      const before = new Date().toISOString();
      hub.emit('arn:channel:test', 'producer.added', {});
      const after = new Date().toISOString();

      const event = socket.emitted[0].data;
      assert.ok(event.occurredAt >= before && event.occurredAt <= after);
      // Verify it's valid ISO format
      assert.ok(new Date(event.occurredAt).toISOString() === event.occurredAt);
    });

    it('does not deliver to sockets subscribed to different channel', () => {
      const hub = new StreamEventsHub();
      const sock1 = makeMockSocket();
      const sock2 = makeMockSocket();

      hub.subscribe('arn:channel:a', sock1);
      hub.subscribe('arn:channel:b', sock2);

      hub.emit('arn:channel:a', 'participant.joined', { participantId: 'p123' });

      assert.strictEqual(sock1.emitted.length, 1);
      assert.strictEqual(sock2.emitted.length, 0);
    });

    it('stamps eventId monotonically per arn (no nodeId — single-pod mode)', () => {
      const hub = new StreamEventsHub();
      const sock = makeMockSocket();
      hub.subscribe('arn:channel:seq', sock);

      hub.emit('arn:channel:seq', 'producer.added', { producerId: 'p1' });
      hub.emit('arn:channel:seq', 'producer.added', { producerId: 'p2' });
      hub.emit('arn:channel:seq', 'producer.added', { producerId: 'p3' });

      assert.strictEqual(sock.emitted[0].data.eventId, '1');
      assert.strictEqual(sock.emitted[1].data.eventId, '2');
      assert.strictEqual(sock.emitted[2].data.eventId, '3');
    });

    it('eventId per-arn counters are independent', () => {
      const hub = new StreamEventsHub();
      const sockA = makeMockSocket();
      const sockB = makeMockSocket();
      hub.subscribe('arn:channel:A', sockA);
      hub.subscribe('arn:channel:B', sockB);

      hub.emit('arn:channel:A', 'producer.added', {});
      hub.emit('arn:channel:B', 'producer.added', {});
      hub.emit('arn:channel:A', 'producer.added', {});
      hub.emit('arn:channel:B', 'producer.added', {});

      assert.strictEqual(sockA.emitted[0].data.eventId, '1');
      assert.strictEqual(sockA.emitted[1].data.eventId, '2');
      assert.strictEqual(sockB.emitted[0].data.eventId, '1');
      assert.strictEqual(sockB.emitted[1].data.eventId, '2');
    });

    it('eventId is nodeId-prefixed when cluster adapter is wired', () => {
      const hub = new StreamEventsHub();
      // Minimal pubsub adapter — we're only verifying eventId prefix, not fanout.
      const pubsub = { subscribe: () => 'sub-id', publish: () => Promise.resolve() };
      hub.setClusterAdapter({ pubsub }, 'sfu-7');

      const sock = makeMockSocket();
      hub.subscribe('arn:channel:p', sock);
      hub.emit('arn:channel:p', 'producer.added', {});
      hub.emit('arn:channel:p', 'producer.added', {});

      assert.strictEqual(sock.emitted[0].data.eventId, 'sfu-7:1');
      assert.strictEqual(sock.emitted[1].data.eventId, 'sfu-7:2');
    });
  });

  describe('subscriberCount()', () => {
    it('returns 0 for channel with no subscribers', () => {
      const hub = new StreamEventsHub();

      assert.strictEqual(hub.subscriberCount('arn:channel:empty'), 0);
    });

    it('returns correct count for channel with subscribers', () => {
      const hub = new StreamEventsHub();
      const sock1 = makeMockSocket();
      const sock2 = makeMockSocket();
      const sock3 = makeMockSocket();

      hub.subscribe('arn:channel:test', sock1);
      hub.subscribe('arn:channel:test', sock2);
      hub.subscribe('arn:channel:test', sock3);

      assert.strictEqual(hub.subscriberCount('arn:channel:test'), 3);
    });

    it('updates after unsubscribe', () => {
      const hub = new StreamEventsHub();
      const sock1 = makeMockSocket();
      const sock2 = makeMockSocket();

      hub.subscribe('arn:channel:test', sock1);
      hub.subscribe('arn:channel:test', sock2);
      assert.strictEqual(hub.subscriberCount('arn:channel:test'), 2);

      hub.unsubscribe('arn:channel:test', sock1);
      assert.strictEqual(hub.subscriberCount('arn:channel:test'), 1);
    });
  });
});
