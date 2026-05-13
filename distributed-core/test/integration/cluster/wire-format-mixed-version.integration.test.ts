/**
 * wire-format-mixed-version.integration.test.ts
 *
 * Two-node cluster where node B's outbound EntityUpdate envelopes carry
 * `v: 99`. Node A's EntityRegistrySyncAdapter must:
 *
 *  - log an error (visible to operators),
 *  - increment `wire_format.unsupported_version.count{shape: 'EntityUpdate'}`,
 *  - emit `'sync:error'` with a `WireFormatVersionError`,
 *  - drop the event (`applyRemoteUpdate` is NEVER called).
 *
 * Implements the receiver-side contract from
 * `docs/specs/v0.4-wire-format-versioning.md` §7 (failure mode) and the
 * mixed-version scenario from RFC §6.1.
 */

import { EntityRegistryFactory } from '../../../src/cluster/entity/EntityRegistryFactory';
import { EntityRegistrySyncAdapter } from '../../../src/cluster/entity/EntityRegistrySyncAdapter';
import { EntityUpdate } from '../../../src/persistence/wal/types';
import { MetricsRegistry } from '../../../src/monitoring/metrics/MetricsRegistry';
import { PubSubMessageMetadata } from '../../../src/gateway/pubsub/types';
import { WireFormatVersionError } from '../../../src/common/errors';

jest.setTimeout(10000);

// ---------------------------------------------------------------------------
// Minimal in-process PubSub bus shared by node A and node B.
// ---------------------------------------------------------------------------

interface SubRecord {
  nodeId: string;
  topic: string;
  handler: (topic: string, payload: unknown, meta: PubSubMessageMetadata) => void;
  id: string;
}

class SharedBus {
  private subs: SubRecord[] = [];
  private idCounter = 0;

  bind(nodeId: string) {
    const bus = this;
    return {
      subscribe(topic: string, handler: any) {
        const id = `${nodeId}-${bus.idCounter++}`;
        bus.subs.push({ nodeId, topic, handler, id });
        return id;
      },
      unsubscribe(id: string) {
        const idx = bus.subs.findIndex((s) => s.id === id);
        if (idx !== -1) bus.subs.splice(idx, 1);
      },
      async publish(topic: string, payload: unknown) {
        const meta: PubSubMessageMetadata = {
          publisherNodeId: nodeId,
          messageId: `msg-${bus.idCounter++}`,
          timestamp: Date.now(),
          topic,
        };
        for (const s of [...bus.subs]) {
          if (s.topic !== topic) continue;
          s.handler(topic, payload, meta);
        }
      },
    };
  }
}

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

describe('wire-format / mixed-version cluster', () => {
  it('node A drops v=99 envelopes from node B; metric, sync:error, and applyRemoteUpdate is never called', async () => {
    const TOPIC = 'entities-mixed';
    const bus = new SharedBus();

    const registryA = EntityRegistryFactory.createMemory('node-A', { enableTestMode: true });
    const registryB = EntityRegistryFactory.createMemory('node-B', { enableTestMode: true });
    await registryA.start();
    await registryB.start();

    const metricsA = new MetricsRegistry('node-A');

    const pubsubA = bus.bind('node-A');
    const pubsubB = bus.bind('node-B');

    // Node A is a stock v=1 receiver.
    const adapterA = new EntityRegistrySyncAdapter(
      registryA as any,
      pubsubA as any,
      'node-A',
      { topic: TOPIC, metrics: metricsA },
    );
    const errorEvents: any[] = [];
    adapterA.on('sync:error', (ev) => errorEvents.push(ev));
    adapterA.start();

    const applySpy = jest.spyOn(registryA, 'applyRemoteUpdate');

    // Node B simulates a future binary: every outbound envelope carries
    // `v: 99`. We bypass the standard `EntityRegistrySyncAdapter` for B and
    // publish a synthetic v=99 update directly so the test exercises the
    // reject path on A only.
    const badUpdate: EntityUpdate = {
      entityId: 'e-from-future',
      ownerNodeId: 'node-B',
      version: 1,
      timestamp: Date.now(),
      operation: 'CREATE',
      v: 99,
    };
    await pubsubB.publish(TOPIC, badUpdate);

    // Allow the apply path to settle.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 20));

    // 1. applyRemoteUpdate was never called.
    expect(applySpy).not.toHaveBeenCalled();

    // 2. Metric was incremented.
    expect(
      counterValue(metricsA, 'wire_format.unsupported_version.count', {
        shape: 'EntityUpdate',
      }),
    ).toBe(1);

    // 3. sync:error was emitted with a WireFormatVersionError.
    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0].phase).toBe('apply');
    expect(errorEvents[0].error).toBeInstanceOf(WireFormatVersionError);
    expect((errorEvents[0].error as WireFormatVersionError).received).toBe(99);
    expect((errorEvents[0].error as WireFormatVersionError).shape).toBe('EntityUpdate');

    // 4. sync.error.count{phase: 'apply'} was incremented (for parity with
    //    the existing publish/apply error surface).
    expect(counterValue(metricsA, 'sync.error.count', { phase: 'apply' })).toBe(1);

    // 5. registryA's local state is unchanged — the bad envelope was dropped.
    expect(registryA.getEntityHost('e-from-future')).toBeNull();

    adapterA.stop();
    await registryA.stop();
    await registryB.stop();
  });

  it('node A still accepts a well-formed v=1 update from node B after a v=99 drop', async () => {
    const TOPIC = 'entities-mixed-2';
    const bus = new SharedBus();

    const registryA = EntityRegistryFactory.createMemory('node-A', { enableTestMode: true });
    const registryB = EntityRegistryFactory.createMemory('node-B', { enableTestMode: true });
    await registryA.start();
    await registryB.start();

    const metricsA = new MetricsRegistry('node-A');
    const pubsubA = bus.bind('node-A');
    const pubsubB = bus.bind('node-B');
    const adapterA = new EntityRegistrySyncAdapter(
      registryA as any,
      pubsubA as any,
      'node-A',
      { topic: TOPIC, metrics: metricsA },
    );
    adapterA.start();

    // First: a v=99 envelope (dropped).
    await pubsubB.publish(TOPIC, {
      entityId: 'e-bad',
      ownerNodeId: 'node-B',
      version: 1,
      timestamp: Date.now(),
      operation: 'CREATE',
      v: 99,
    } satisfies EntityUpdate);

    // Then: a v=1 envelope (accepted).
    await pubsubB.publish(TOPIC, {
      entityId: 'e-good',
      ownerNodeId: 'node-B',
      version: 2,
      timestamp: Date.now(),
      operation: 'CREATE',
      v: 1,
    } satisfies EntityUpdate);

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 20));

    expect(registryA.getEntityHost('e-bad')).toBeNull();
    expect(registryA.getEntityHost('e-good')).toBe('node-B');
    expect(
      counterValue(metricsA, 'wire_format.unsupported_version.count', {
        shape: 'EntityUpdate',
      }),
    ).toBe(1);

    adapterA.stop();
    await registryA.stop();
    await registryB.stop();
  });
});
