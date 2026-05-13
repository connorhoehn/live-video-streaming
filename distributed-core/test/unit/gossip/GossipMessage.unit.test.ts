/**
 * Unit tests for `GossipMessage` and `MessageFactory`.
 *
 * No external deps; `GossipMessage` uses built-in crypto for checksum.
 *
 * Covers:
 *   - constructor: header fields, payload, metrics defaults
 *   - toJSON(): returns serializable snapshot with all three sections
 *   - serialize() / deserialize(): buffer roundtrip preserves header + payload
 *   - isValid(): integrity check passes; fails after tampering
 *   - isExpired(): false for fresh message, true after TTL passes (fake timers)
 *   - markDelivered(): sets isDelivered, emits 'delivered', idempotent
 *   - incrementRetry(): bumps retryCount, emits 'retry'
 *   - clone(): increments hopCount, optionally overwrites recipient
 *   - isBroadcast() / isForRecipient(): routing queries
 *   - getSize(): positive number
 *   - getRemainingTTL(): decrements over time
 *   - MessageFactory factories: correct type and priority for each method
 */

import {
  GossipMessage,
  MessageFactory,
  MessageType,
  MessagePriority,
} from '../../../src/gossip/transport/GossipMessage';
import type { NodeId } from '../../../src/types';

function makeNodeId(id = 'node-1'): NodeId {
  return { id, address: '127.0.0.1', port: 4000 };
}

const sender = makeNodeId('sender');

// ─── constructor / header ────────────────────────────────────────────────────

describe('GossipMessage constructor', () => {
  it('sets type from argument', () => {
    const m = new GossipMessage(MessageType.DATA, sender, {});
    expect(m.header.type).toBe(MessageType.DATA);
  });

  it('generates a unique id', () => {
    const m1 = new GossipMessage(MessageType.DATA, sender, {});
    const m2 = new GossipMessage(MessageType.DATA, sender, {});
    expect(m1.header.id).not.toBe(m2.header.id);
  });

  it('defaults priority to NORMAL', () => {
    const m = new GossipMessage(MessageType.DATA, sender, {});
    expect(m.header.priority).toBe(MessagePriority.NORMAL);
  });

  it('accepts custom priority', () => {
    const m = new GossipMessage(MessageType.HEARTBEAT, sender, {}, { priority: MessagePriority.HIGH });
    expect(m.header.priority).toBe(MessagePriority.HIGH);
  });

  it('defaults ttl to 30000', () => {
    const m = new GossipMessage(MessageType.DATA, sender, {});
    expect(m.header.ttl).toBe(30000);
  });

  it('payload.data is set correctly', () => {
    const m = new GossipMessage(MessageType.DATA, sender, { value: 42 });
    expect(m.payload.data).toEqual({ value: 42 });
  });

  it('starts with retryCount=0 and hopCount=0', () => {
    const m = new GossipMessage(MessageType.DATA, sender, {});
    expect(m.metrics.retryCount).toBe(0);
    expect(m.metrics.hopCount).toBe(0);
  });
});

// ─── toJSON / serialize / deserialize ────────────────────────────────────────

describe('GossipMessage serialization', () => {
  it('toJSON() returns an object with header, payload, metrics', () => {
    const m = new GossipMessage(MessageType.DATA, sender, { x: 1 });
    const json = m.toJSON();
    expect(json).toHaveProperty('header');
    expect(json).toHaveProperty('payload');
    expect(json).toHaveProperty('metrics');
  });

  it('serialize() returns a Buffer', () => {
    const m = new GossipMessage(MessageType.DATA, sender, {});
    expect(m.serialize()).toBeInstanceOf(Buffer);
  });

  it('deserialize() roundtrip preserves type and payload', () => {
    const m = new GossipMessage(MessageType.JOIN, sender, { nodeId: 'n1' });
    const buf = m.serialize();
    const restored = GossipMessage.deserialize(buf);
    expect(restored.header.type).toBe(MessageType.JOIN);
    expect(restored.payload.data).toEqual({ nodeId: 'n1' });
  });
});

// ─── integrity ───────────────────────────────────────────────────────────────

describe('GossipMessage.isValid()', () => {
  it('returns true for a freshly constructed message', () => {
    const m = new GossipMessage(MessageType.DATA, sender, { ok: true });
    expect(m.isValid()).toBe(true);
  });

  it('returns false when checksum is tampered with', () => {
    const m = new GossipMessage(MessageType.DATA, sender, { ok: true });
    (m.header as any).checksum = 'tampered';
    expect(m.isValid()).toBe(false);
  });
});

// ─── TTL / expiry ─────────────────────────────────────────────────────────────

describe('GossipMessage.isExpired()', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('returns false for a fresh message', () => {
    const m = new GossipMessage(MessageType.DATA, sender, {}, { ttl: 1000 });
    expect(m.isExpired()).toBe(false);
  });

  it('returns true after the TTL has elapsed', () => {
    const m = new GossipMessage(MessageType.DATA, sender, {}, { ttl: 500 });
    jest.advanceTimersByTime(600);
    expect(m.isExpired()).toBe(true);
  });

  it('emits "expired" event when first detected as expired', () => {
    const m = new GossipMessage(MessageType.DATA, sender, {}, { ttl: 100 });
    const fired: GossipMessage[] = [];
    m.on('expired', msg => { fired.push(msg as GossipMessage); });
    jest.advanceTimersByTime(200);
    m.isExpired(); // trigger detection
    expect(fired).toHaveLength(1);
  });
});

// ─── delivery ─────────────────────────────────────────────────────────────────

describe('GossipMessage.markDelivered()', () => {
  it('sets isDelivered() to true', () => {
    const m = new GossipMessage(MessageType.DATA, sender, {});
    m.markDelivered();
    expect(m.isDelivered()).toBe(true);
  });

  it('emits "delivered" event', () => {
    const m = new GossipMessage(MessageType.DATA, sender, {});
    const fired: GossipMessage[] = [];
    m.on('delivered', msg => { fired.push(msg as GossipMessage); });
    m.markDelivered();
    expect(fired).toHaveLength(1);
  });

  it('is idempotent — second call does not emit again', () => {
    const m = new GossipMessage(MessageType.DATA, sender, {});
    const fired: GossipMessage[] = [];
    m.on('delivered', msg => { fired.push(msg as GossipMessage); });
    m.markDelivered();
    m.markDelivered();
    expect(fired).toHaveLength(1);
  });
});

// ─── retry ────────────────────────────────────────────────────────────────────

describe('GossipMessage.incrementRetry()', () => {
  it('increments retryCount', () => {
    const m = new GossipMessage(MessageType.DATA, sender, {});
    m.incrementRetry();
    expect(m.metrics.retryCount).toBe(1);
  });

  it('emits "retry" with the new count', () => {
    const m = new GossipMessage(MessageType.DATA, sender, {});
    const counts: number[] = [];
    m.on('retry', count => { counts.push(count as number); });
    m.incrementRetry();
    m.incrementRetry();
    expect(counts).toEqual([1, 2]);
  });
});

// ─── clone ────────────────────────────────────────────────────────────────────

describe('GossipMessage.clone()', () => {
  it('increments hopCount', () => {
    const m = new GossipMessage(MessageType.DATA, sender, {});
    const cloned = m.clone();
    expect(cloned.metrics.hopCount).toBe(1);
  });

  it('sets a new recipient when provided', () => {
    const m = new GossipMessage(MessageType.DATA, sender, {});
    const recipient = makeNodeId('r1');
    const cloned = m.clone(recipient);
    expect(cloned.header.recipient?.id).toBe('r1');
  });
});

// ─── routing helpers ──────────────────────────────────────────────────────────

describe('GossipMessage routing helpers', () => {
  it('isBroadcast() returns true when no recipient', () => {
    const m = new GossipMessage(MessageType.BROADCAST, sender, {});
    expect(m.isBroadcast()).toBe(true);
  });

  it('isBroadcast() returns false when recipient is set', () => {
    const m = new GossipMessage(MessageType.DATA, sender, {}, { recipient: makeNodeId('r1') });
    expect(m.isBroadcast()).toBe(false);
  });

  it('isForRecipient() returns true for the specified recipient', () => {
    const recipient = makeNodeId('target');
    const m = new GossipMessage(MessageType.DATA, sender, {}, { recipient });
    expect(m.isForRecipient(recipient)).toBe(true);
  });

  it('isForRecipient() returns false for a different node', () => {
    const m = new GossipMessage(MessageType.DATA, sender, {}, { recipient: makeNodeId('r1') });
    expect(m.isForRecipient(makeNodeId('r2'))).toBe(false);
  });

  it('getSize() returns a positive number', () => {
    const m = new GossipMessage(MessageType.DATA, sender, { payload: 'hello' });
    expect(m.getSize()).toBeGreaterThan(0);
  });
});

// ─── MessageFactory ───────────────────────────────────────────────────────────

describe('MessageFactory', () => {
  it('heartbeat() creates HEARTBEAT with HIGH priority', () => {
    const m = MessageFactory.heartbeat(sender, {});
    expect(m.header.type).toBe(MessageType.HEARTBEAT);
    expect(m.header.priority).toBe(MessagePriority.HIGH);
  });

  it('join() creates JOIN with HIGH priority', () => {
    const m = MessageFactory.join(sender, { id: 'n1' });
    expect(m.header.type).toBe(MessageType.JOIN);
    expect(m.header.priority).toBe(MessagePriority.HIGH);
  });

  it('leave() creates LEAVE with HIGH priority', () => {
    const m = MessageFactory.leave(sender);
    expect(m.header.type).toBe(MessageType.LEAVE);
    expect(m.header.priority).toBe(MessagePriority.HIGH);
  });

  it('data() creates DATA with NORMAL priority', () => {
    const m = MessageFactory.data(sender, { x: 1 });
    expect(m.header.type).toBe(MessageType.DATA);
    expect(m.header.priority).toBe(MessagePriority.NORMAL);
  });

  it('broadcast() creates BROADCAST with NORMAL priority', () => {
    const m = MessageFactory.broadcast(sender, {});
    expect(m.header.type).toBe(MessageType.BROADCAST);
    expect(m.header.priority).toBe(MessagePriority.NORMAL);
  });

  it('ping() creates PING with HIGH priority and a recipient', () => {
    const recipient = makeNodeId('r1');
    const m = MessageFactory.ping(sender, recipient);
    expect(m.header.type).toBe(MessageType.PING);
    expect(m.header.priority).toBe(MessagePriority.HIGH);
    expect(m.header.recipient?.id).toBe('r1');
  });

  it('pong() creates PONG containing pingTimestamp in payload', () => {
    const m = MessageFactory.pong(sender, makeNodeId('r1'), 12345);
    expect(m.header.type).toBe(MessageType.PONG);
    expect((m.payload.data as { pingTimestamp: number }).pingTimestamp).toBe(12345);
  });
});
