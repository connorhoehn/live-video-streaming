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
 *   7. _arnSeq eviction: room-close event-driven + sweeper backstop (Wave 8 Stream 8.3)
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');
const EventEmitter = require('events');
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

  // ── Wave 8 Stream 8.3 — _arnSeq eviction ─────────────────────────────────

  describe('_arnSeq eviction (Wave 8 Stream 8.3)', () => {
    let hub;

    beforeEach(() => {
      hub = new StreamEventsHub();
      // Stop the background sweeper so it doesn't interfere with manual tests.
      clearInterval(hub._arnSeqSweepTimer);
    });

    afterEach(() => {
      // Ensure the timer is cleaned up even if a test recreates it.
      if (hub._arnSeqSweepTimer) clearInterval(hub._arnSeqSweepTimer);
    });

    it('event-driven eviction: roomClosed removes _arnSeq entry', () => {
      const rm = new EventEmitter();
      hub.setRoomManager(rm);

      // Seed a seq entry by emitting an event.
      hub.emit('arn:channel:evict-me', 'producer.added', {});
      assert.ok(hub._arnSeq.has('arn:channel:evict-me'), '_arnSeq should exist before close');

      // Simulate room close (roomId === arn in production).
      rm.emit('roomClosed', { roomId: 'arn:channel:evict-me' });

      assert.strictEqual(hub._arnSeq.has('arn:channel:evict-me'), false,
        '_arnSeq entry should be deleted on roomClosed');
    });

    it('event-driven eviction: roomClosed removes _arnLastTouched and _dedupByArn entries', () => {
      const rm = new EventEmitter();
      hub.setRoomManager(rm);

      hub.emit('arn:channel:evict2', 'producer.added', {});
      // Seed dedup entry by exercising _dedupSeen directly.
      hub._dedupSeen('arn:channel:evict2', 'evt-1');
      assert.ok(hub._arnLastTouched.has('arn:channel:evict2'));
      assert.ok(hub._dedupByArn.has('arn:channel:evict2'));

      rm.emit('roomClosed', { roomId: 'arn:channel:evict2' });

      assert.strictEqual(hub._arnLastTouched.has('arn:channel:evict2'), false,
        '_arnLastTouched entry should be deleted on roomClosed');
      assert.strictEqual(hub._dedupByArn.has('arn:channel:evict2'), false,
        '_dedupByArn entry should be deleted on roomClosed');
    });

    it('setRoomManager(null) detaches listener — subsequent roomClosed events are no-ops', () => {
      const rm = new EventEmitter();
      hub.setRoomManager(rm);
      hub.emit('arn:channel:detach', 'producer.added', {});

      // Detach.
      hub.setRoomManager(null);

      // roomClosed should not evict because the listener was removed.
      rm.emit('roomClosed', { roomId: 'arn:channel:detach' });
      assert.ok(hub._arnSeq.has('arn:channel:detach'),
        '_arnSeq should NOT be deleted after setRoomManager(null)');
    });

    it('sweeper: deletes stale entries and leaves fresh ones intact', () => {
      const NOW = Date.now();
      const STALE_TTL = 3_600_000; // 1 hour

      // Seed 3 arns: one fresh, two stale.
      hub._arnSeq.set('arn:fresh', 5);
      hub._arnLastTouched.set('arn:fresh', NOW);

      hub._arnSeq.set('arn:stale-1', 10);
      hub._arnLastTouched.set('arn:stale-1', NOW - STALE_TTL - 1);

      hub._arnSeq.set('arn:stale-2', 20);
      hub._arnLastTouched.set('arn:stale-2', NOW - STALE_TTL - 60_000);

      hub._sweepArnSeq();

      assert.ok(hub._arnSeq.has('arn:fresh'), 'fresh entry should survive sweep');
      assert.strictEqual(hub._arnSeq.has('arn:stale-1'), false, 'stale-1 should be evicted');
      assert.strictEqual(hub._arnSeq.has('arn:stale-2'), false, 'stale-2 should be evicted');
    });

    it('sweeper: _dedupByArn entries for stale arns are also evicted', () => {
      const NOW = Date.now();
      const STALE_TTL = 3_600_000;

      hub._arnSeq.set('arn:stale-dedup', 1);
      hub._arnLastTouched.set('arn:stale-dedup', NOW - STALE_TTL - 1);
      hub._dedupByArn.set('arn:stale-dedup', { ids: new Set(['e1']), order: ['e1'] });

      hub._sweepArnSeq();

      assert.strictEqual(hub._dedupByArn.has('arn:stale-dedup'), false,
        '_dedupByArn for stale arn should be evicted by sweeper');
    });

    it('_arnSeq.size stays bounded under churn (1000 arns x 2 ops each)', () => {
      // Emit on 1000 distinct arns. Every emit updates lastTouched.
      // Then close all rooms. _arnSeq should be empty.
      const rm = new EventEmitter();
      hub.setRoomManager(rm);

      const ARNS = Array.from({ length: 1000 }, (_, i) => `arn:channel:churn-${i}`);
      for (const arn of ARNS) {
        hub.emit(arn, 'producer.added', {});
        hub.emit(arn, 'producer.removed', {});
      }

      // All arns were active — size == 1000 before eviction.
      assert.strictEqual(hub._arnSeq.size, 1000, '_arnSeq should have 1000 entries before close');

      // Simulate all rooms closing.
      for (const arn of ARNS) {
        rm.emit('roomClosed', { roomId: arn });
      }

      assert.strictEqual(hub._arnSeq.size, 0,
        '_arnSeq should be empty after all rooms close');
    });

    it('_nextEventId updates _arnLastTouched on every call', () => {
      const before = Date.now();
      hub._nextEventId('arn:channel:ts-check');
      const after = Date.now();

      const ts = hub._arnLastTouched.get('arn:channel:ts-check');
      assert.ok(ts >= before && ts <= after,
        '_arnLastTouched should be set to approximately Date.now()');
    });

    it('sweeper does not touch entries with no lastTouched record', () => {
      // An arn in _arnSeq but NOT in _arnLastTouched (e.g. seeded by a
      // cluster-receive path) should survive the sweep.
      hub._arnSeq.set('arn:no-touch', 99);
      // Deliberately do NOT set _arnLastTouched for this arn.

      hub._sweepArnSeq();

      assert.ok(hub._arnSeq.has('arn:no-touch'),
        'entries without lastTouched should be left alone by the sweeper');
    });
  });
});
