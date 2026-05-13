/**
 * version-rejection.unit.test.ts
 *
 * Round-trips every library-owned wire shape and asserts:
 *  1. Senders stamp `v: 1` on outbound envelopes.
 *  2. Receivers accept `v: 1` (current) and missing `v` (v0.3.x compat).
 *  3. Receivers reject `v: 99` — increment metric, log, drop.
 *
 * Library-owned shapes covered:
 *  - `Message` (Transport-layer framing)
 *  - `EntityUpdate` (PubSub via EntityRegistrySyncAdapter, WAL via WALCoordinator)
 *  - `BusEvent<T>` (PubSub via EventBus)
 *  - `WALEntry` (on-disk envelope)
 *
 * See `docs/specs/v0.4-wire-format-versioning.md` and `docs/WIRE-VERSIONS.md`.
 */

import { EventBus, BusEvent } from '../../../src/messaging/EventBus';
import { EntityRegistrySyncAdapter } from '../../../src/cluster/entity/EntityRegistrySyncAdapter';
import { EntityRegistryFactory } from '../../../src/cluster/entity/EntityRegistryFactory';
import { EntityUpdate, WALEntry } from '../../../src/persistence/wal/types';
import { WALCoordinatorImpl } from '../../../src/persistence/wal/WALCoordinator';
import { MetricsRegistry } from '../../../src/monitoring/metrics/MetricsRegistry';
import {
  LIBRARY_WIRE_VERSION,
  SUPPORTED_WIRE_VERSIONS,
  resolveWireVersion,
  isWireVersionSupported,
  assertWireVersion,
} from '../../../src/common/wireFormat';
import { WireFormatVersionError, CoreError } from '../../../src/common/errors';
import { Message, MessageType, NodeId } from '../../../src/types';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';

// ---------------------------------------------------------------------------
// PubSub mock — single subscriber wired to the EventBus / sync-adapter.
// ---------------------------------------------------------------------------

function makePubSub(localNodeId = 'node-1') {
  let handler: ((topic: string, payload: unknown, meta: any) => void) | null = null;
  const remoteMetaFor = (publisherNodeId: string, topic: string) => ({
    publisherNodeId,
    messageId: 'x',
    timestamp: Date.now(),
    topic,
  });
  return {
    subscribe: jest.fn((_topic: string, h: any) => {
      handler = h;
      return 'sub-1';
    }),
    unsubscribe: jest.fn(),
    publish: jest.fn(async () => {}),
    _deliver(topic: string, payload: unknown, publisherNodeId = 'remote-node') {
      handler?.(topic, payload, remoteMetaFor(publisherNodeId, topic));
    },
    _localNodeId: localNodeId,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function counterValue(metrics: MetricsRegistry, name: string, labels: Record<string, string>): number {
  const snap = metrics.getSnapshot();
  const found = snap.metrics.find(
    (m) =>
      m.name === name &&
      Object.entries(labels).every(([k, v]) => m.labels[k] === v),
  );
  return (found?.value as number | undefined) ?? 0;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('wire-format / version-rejection', () => {
  describe('helpers', () => {
    it('LIBRARY_WIRE_VERSION is the current library wire version', () => {
      // F2b bumped this to v=2 (additive — Raft RPCs gained optional groupId).
      expect(LIBRARY_WIRE_VERSION).toBe(2);
    });

    it('SUPPORTED_WIRE_VERSIONS contains v=1 (back-compat) and current', () => {
      expect(SUPPORTED_WIRE_VERSIONS).toContain(1);
      expect(SUPPORTED_WIRE_VERSIONS).toContain(LIBRARY_WIRE_VERSION);
    });

    it('resolveWireVersion: missing v returns 1 (v0.3.x compat, RFC §6.2)', () => {
      expect(resolveWireVersion(undefined)).toBe(1);
      expect(resolveWireVersion(null)).toBe(1);
      expect(resolveWireVersion({})).toBe(1);
      expect(resolveWireVersion({ v: undefined })).toBe(1);
    });

    it('resolveWireVersion: present v is returned as-is', () => {
      expect(resolveWireVersion({ v: 1 })).toBe(1);
      expect(resolveWireVersion({ v: 99 })).toBe(99);
    });

    it('isWireVersionSupported: v=1 ok, v=99 rejected with metric', () => {
      const metrics = new MetricsRegistry('node-test');
      expect(isWireVersionSupported('TestShape', { v: 1 }, metrics)).toBe(true);
      expect(isWireVersionSupported('TestShape', { v: 99 }, metrics)).toBe(false);
      expect(
        counterValue(metrics, 'wire_format.unsupported_version.count', { shape: 'TestShape' }),
      ).toBe(1);
    });

    it('assertWireVersion: throws WireFormatVersionError for unsupported', () => {
      const metrics = new MetricsRegistry('node-test');
      expect(() => assertWireVersion('TestShape', { v: 99 }, metrics)).toThrow(WireFormatVersionError);
      expect(
        counterValue(metrics, 'wire_format.unsupported_version.count', { shape: 'TestShape' }),
      ).toBe(1);
    });

    it('WireFormatVersionError extends CoreError with code "wire-format-version"', () => {
      const err = new WireFormatVersionError('Foo', [1, 2], 99);
      expect(err).toBeInstanceOf(CoreError);
      expect(err.code).toBe('wire-format-version');
      expect(err.shape).toBe('Foo');
      expect(err.expected).toEqual([1, 2]);
      expect(err.received).toBe(99);
    });
  });

  // -------------------------------------------------------------------------
  // EntityUpdate (PubSub path)
  // -------------------------------------------------------------------------

  describe('EntityUpdate via EntityRegistrySyncAdapter', () => {
    const TOPIC = 'entities-test';

    it('senders stamp the current LIBRARY_WIRE_VERSION on outbound EntityUpdate', async () => {
      const registry = EntityRegistryFactory.createMemory('node-1', { enableTestMode: true });
      await registry.start();
      const pubsub = makePubSub('node-1');
      const adapter = new EntityRegistrySyncAdapter(
        registry as any,
        pubsub as any,
        'node-1',
        { topic: TOPIC },
      );
      adapter.start();

      await registry.proposeEntity('e-1');
      await new Promise((r) => setImmediate(r));

      const calls = (pubsub.publish as jest.Mock).mock.calls as unknown as any[][];
      const publishedPayload = (calls[0]?.[1] ?? null) as EntityUpdate | null;
      expect(publishedPayload).not.toBeNull();
      expect(publishedPayload!.v).toBe(LIBRARY_WIRE_VERSION);

      adapter.stop();
      await registry.stop();
    });

    it('receiver accepts v=1 and a missing-v envelope', async () => {
      const registry = EntityRegistryFactory.createMemory('node-1', { enableTestMode: true });
      await registry.start();
      const pubsub = makePubSub('node-1');
      const applySpy = jest.spyOn(registry, 'applyRemoteUpdate');
      const adapter = new EntityRegistrySyncAdapter(
        registry as any,
        pubsub as any,
        'node-1',
        { topic: TOPIC },
      );
      adapter.start();

      const updateV1: EntityUpdate = {
        entityId: 'e-2',
        ownerNodeId: 'node-2',
        version: 1,
        timestamp: Date.now(),
        operation: 'CREATE',
        v: 1,
      };
      pubsub._deliver(TOPIC, updateV1, 'node-2');
      await new Promise((r) => setImmediate(r));
      expect(applySpy).toHaveBeenCalledTimes(1);

      const updateLegacy: EntityUpdate = {
        entityId: 'e-3',
        ownerNodeId: 'node-2',
        version: 2,
        timestamp: Date.now(),
        operation: 'CREATE',
      };
      pubsub._deliver(TOPIC, updateLegacy, 'node-2');
      await new Promise((r) => setImmediate(r));
      expect(applySpy).toHaveBeenCalledTimes(2);

      adapter.stop();
      await registry.stop();
    });

    it('receiver rejects v=99 with metric, sync:error, drops the message', async () => {
      const registry = EntityRegistryFactory.createMemory('node-1', { enableTestMode: true });
      await registry.start();
      const pubsub = makePubSub('node-1');
      const metrics = new MetricsRegistry('node-1');
      const applySpy = jest.spyOn(registry, 'applyRemoteUpdate');
      const adapter = new EntityRegistrySyncAdapter(
        registry as any,
        pubsub as any,
        'node-1',
        { topic: TOPIC, metrics },
      );

      const errors: any[] = [];
      adapter.on('sync:error', (ev) => errors.push(ev));
      adapter.start();

      const bad: EntityUpdate = {
        entityId: 'e-bad',
        ownerNodeId: 'node-2',
        version: 1,
        timestamp: Date.now(),
        operation: 'CREATE',
        v: 99,
      };
      pubsub._deliver(TOPIC, bad, 'node-2');
      await new Promise((r) => setImmediate(r));

      expect(applySpy).not.toHaveBeenCalled();
      expect(errors).toHaveLength(1);
      expect(errors[0].phase).toBe('apply');
      expect(errors[0].error).toBeInstanceOf(WireFormatVersionError);
      expect(
        counterValue(metrics, 'wire_format.unsupported_version.count', {
          shape: 'EntityUpdate',
        }),
      ).toBe(1);

      adapter.stop();
      await registry.stop();
    });
  });

  // -------------------------------------------------------------------------
  // BusEvent (PubSub path)
  // -------------------------------------------------------------------------

  describe('BusEvent via EventBus', () => {
    type TestEvents = { 'thing.happened': { ok: boolean } };

    it('senders stamp the current LIBRARY_WIRE_VERSION on outbound BusEvent', async () => {
      const pubsub = makePubSub('node-1');
      const bus = new EventBus<TestEvents>(pubsub as any, 'node-1', { topic: 'events:test' });
      await bus.start();

      const event = await bus.publish('thing.happened', { ok: true });
      expect(event.v).toBe(LIBRARY_WIRE_VERSION);

      const calls = (pubsub.publish as jest.Mock).mock.calls as unknown as any[][];
      const publishedEvent = calls[0]?.[1] as BusEvent | undefined;
      expect(publishedEvent?.v).toBe(LIBRARY_WIRE_VERSION);

      await bus.stop();
    });

    it('receiver accepts v=1 and missing v', async () => {
      const pubsub = makePubSub('node-1');
      const bus = new EventBus<TestEvents>(pubsub as any, 'node-1', { topic: 'events:test' });
      await bus.start();

      const received: BusEvent[] = [];
      bus.subscribe('thing.happened', async (e) => { received.push(e); });

      const goodV1: BusEvent = {
        id: 'a',
        type: 'thing.happened',
        payload: { ok: true },
        timestamp: Date.now(),
        sourceNodeId: 'node-2',
        version: 1,
        v: 1,
      };
      pubsub._deliver('events:test', goodV1, 'node-2');

      const goodLegacy: BusEvent = {
        id: 'b',
        type: 'thing.happened',
        payload: { ok: true },
        timestamp: Date.now(),
        sourceNodeId: 'node-2',
        version: 2,
      };
      pubsub._deliver('events:test', goodLegacy, 'node-2');

      await new Promise((r) => setImmediate(r));
      expect(received.length).toBe(2);

      await bus.stop();
    });

    it('receiver rejects v=99 with metric and drops the event', async () => {
      const pubsub = makePubSub('node-1');
      const metrics = new MetricsRegistry('node-1');
      const bus = new EventBus<TestEvents>(pubsub as any, 'node-1', {
        topic: 'events:test',
        metrics,
      });
      await bus.start();

      const received: BusEvent[] = [];
      bus.subscribe('thing.happened', async (e) => { received.push(e); });

      const bad: BusEvent = {
        id: 'bad',
        type: 'thing.happened',
        payload: { ok: false },
        timestamp: Date.now(),
        sourceNodeId: 'node-2',
        version: 99,
        v: 99,
      };
      pubsub._deliver('events:test', bad, 'node-2');

      await new Promise((r) => setImmediate(r));
      expect(received).toHaveLength(0);
      expect(
        counterValue(metrics, 'wire_format.unsupported_version.count', { shape: 'BusEvent' }),
      ).toBe(1);

      await bus.stop();
    });
  });

  // -------------------------------------------------------------------------
  // WALEntry / WALCoordinator
  // -------------------------------------------------------------------------

  describe('WALEntry via WALCoordinator', () => {
    it('createEntry stamps the current LIBRARY_WIRE_VERSION on the WALEntry envelope and the inner EntityUpdate', () => {
      const coord = new WALCoordinatorImpl();
      const update: EntityUpdate = {
        entityId: 'e-1',
        ownerNodeId: 'node-1',
        version: 1,
        timestamp: Date.now(),
        operation: 'CREATE',
      };
      const entry: WALEntry = coord.createEntry(update);
      expect(entry.v).toBe(LIBRARY_WIRE_VERSION);
      expect(entry.data.v).toBe(LIBRARY_WIRE_VERSION);
    });

    it('createEntry preserves a caller-supplied v on the EntityUpdate', () => {
      const coord = new WALCoordinatorImpl();
      const update: EntityUpdate = {
        entityId: 'e-1',
        ownerNodeId: 'node-1',
        version: 1,
        timestamp: Date.now(),
        operation: 'CREATE',
        v: 1,
      };
      const entry = coord.createEntry(update);
      expect(entry.data.v).toBe(1);
    });

    it('JSON round-trip preserves v', () => {
      const coord = new WALCoordinatorImpl();
      const entry = coord.createEntry({
        entityId: 'e-1',
        ownerNodeId: 'node-1',
        version: 1,
        timestamp: Date.now(),
        operation: 'CREATE',
      });
      const restored = JSON.parse(JSON.stringify(entry)) as WALEntry;
      expect(restored.v).toBe(LIBRARY_WIRE_VERSION);
      expect(restored.data.v).toBe(LIBRARY_WIRE_VERSION);
    });

    it('assertWireVersion on a v=99 WALEntry throws WireFormatVersionError', () => {
      const metrics = new MetricsRegistry('node-1');
      const bad: WALEntry = {
        logSequenceNumber: 1,
        timestamp: Date.now(),
        v: 99,
        data: {
          entityId: 'e-1',
          ownerNodeId: 'node-1',
          version: 1,
          timestamp: Date.now(),
          operation: 'CREATE',
        },
      };
      expect(() => assertWireVersion('WALEntry', bad, metrics)).toThrow(WireFormatVersionError);
    });
  });

  // -------------------------------------------------------------------------
  // Message via Transport (InMemoryAdapter)
  // -------------------------------------------------------------------------

  describe('Message via Transport (InMemoryAdapter)', () => {
    afterEach(() => {
      InMemoryAdapter.clearRegistry();
    });

    it('sender stamps the current LIBRARY_WIRE_VERSION on outbound Message', async () => {
      const a: NodeId = { id: 'a', address: '127.0.0.1', port: 9001 };
      const b: NodeId = { id: 'b', address: '127.0.0.1', port: 9002 };
      const adapterA = new InMemoryAdapter(a);
      const adapterB = new InMemoryAdapter(b);
      await adapterA.start();
      await adapterB.start();

      const received: Message[] = [];
      adapterB.onMessage((m) => received.push(m));

      const msg: Message = {
        id: 'm-1',
        type: MessageType.PING,
        data: { hello: 'world' },
        sender: a,
        timestamp: Date.now(),
      };
      await adapterA.send(msg, b);
      await new Promise((r) => setImmediate(r));

      expect(received).toHaveLength(1);
      expect(received[0].v).toBe(LIBRARY_WIRE_VERSION);

      await adapterA.stop();
      await adapterB.stop();
    });

    it('receiver drops a v=99 Message before any handler observes it', async () => {
      const a: NodeId = { id: 'a', address: '127.0.0.1', port: 9001 };
      const b: NodeId = { id: 'b', address: '127.0.0.1', port: 9002 };
      const adapterA = new InMemoryAdapter(a);
      const adapterB = new InMemoryAdapter(b);
      await adapterA.start();
      await adapterB.start();

      const received: Message[] = [];
      adapterB.onMessage((m) => received.push(m));

      const bad: Message = {
        id: 'm-bad',
        type: MessageType.PING,
        data: {},
        sender: a,
        timestamp: Date.now(),
        v: 99,
      };
      await adapterA.send(bad, b);
      await new Promise((r) => setImmediate(r));

      expect(received).toHaveLength(0);

      await adapterA.stop();
      await adapterB.stop();
    });
  });
});
