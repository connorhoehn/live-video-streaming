/**
 * Phase C3 — two-cluster cross-DC integration test.
 *
 * Models two clusters (A, B) each with a single partition `p0`. Each cluster
 * runs one CrossDCReplicator targeting the other. Loop prevention via
 * `originClusterId` ensures a mutation that originated on cluster A and is
 * applied on cluster B does NOT bounce back to A via the B→A replicator.
 *
 * The "apply" callback in this test simulates the consumer's job: it
 * publishes the inbound mutation into the destination cluster's local
 * change feed (with the origin tag preserved), which is what a real
 * consumer's state-machine layer would do.
 */

import { CrossDCReplicator } from '../../../../src/cluster/replication/CrossDCReplicator';
import { InMemoryCrossDCCursorStore } from '../../../../src/cluster/replication/CrossDCCursorStore';
import type {
  ClusterId,
  Mutation,
} from '../../../../src/cluster/replication/types';
import { TestInMemoryChangeFeed } from '../../../unit/cluster/replication/_testChangeFeed';

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 10_000,
  pollMs = 5,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await tick(pollMs);
  }
  throw new Error('waitFor: timed out');
}

interface AppliedRecord {
  cluster: ClusterId;
  key: string;
  value: string | undefined;
  origin: ClusterId | undefined;
}

describe('Cross-DC two-cluster stream (integration)', () => {
  test('A→B and B→A topology applies once each, no loops', async () => {
    // Per-cluster local feeds + per-direction cursor stores.
    const feedA = new TestInMemoryChangeFeed<string, string>('p0');
    const feedB = new TestInMemoryChangeFeed<string, string>('p0');
    const cursorA = new InMemoryCrossDCCursorStore();
    const cursorB = new InMemoryCrossDCCursorStore();

    const appliedOnA: AppliedRecord[] = [];
    const appliedOnB: AppliedRecord[] = [];

    // The "apply on remote" callback simulates the consumer's state-machine
    // layer: it (a) records the application and (b) publishes the mutation
    // into the destination cluster's local change feed so downstream
    // observers (incl. the back-facing replicator) see it. Origin tag is
    // preserved as required by the C3 brief.
    const applyOnB = async (_remote: ClusterId, m: Mutation<string, string>) => {
      appliedOnB.push({
        cluster: 'B',
        key: m.key,
        value: m.value,
        origin: m.originClusterId,
      });
      feedB.publish(m);
    };

    const applyOnA = async (_remote: ClusterId, m: Mutation<string, string>) => {
      appliedOnA.push({
        cluster: 'A',
        key: m.key,
        value: m.value,
        origin: m.originClusterId,
      });
      feedA.publish(m);
    };

    const aToB = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feedA],
      cursorStore: cursorA,
      apply: applyOnB,
    });

    const bToA = new CrossDCReplicator<string, string>({
      localClusterId: 'B',
      remoteClusterId: 'A',
      sourceFeeds: [feedB],
      cursorStore: cursorB,
      apply: applyOnA,
    });

    await aToB.start();
    await bToA.start();

    // Local mutation on A (no origin — it originates here).
    feedA.publish({
      type: 'put',
      key: 'a-key',
      value: 'a-val',
      previousValue: undefined,
      timestamp: 1,
    });

    // Local mutation on B.
    feedB.publish({
      type: 'put',
      key: 'b-key',
      value: 'b-val',
      previousValue: undefined,
      timestamp: 2,
    });

    // Each side should apply exactly the OTHER side's mutation.
    await waitFor(() => appliedOnB.length === 1 && appliedOnA.length === 1);

    // Settle: give any spurious loops time to fire and be skipped.
    await tick(50);

    await aToB.stop();
    await bToA.stop();

    expect(appliedOnB).toEqual([
      { cluster: 'B', key: 'a-key', value: 'a-val', origin: 'A' },
    ]);
    expect(appliedOnA).toEqual([
      { cluster: 'A', key: 'b-key', value: 'b-val', origin: 'B' },
    ]);
  });

  test('many mutations on both sides converge with no duplicates', async () => {
    const feedA = new TestInMemoryChangeFeed<string, string>('p0');
    const feedB = new TestInMemoryChangeFeed<string, string>('p0');
    const cursorA = new InMemoryCrossDCCursorStore();
    const cursorB = new InMemoryCrossDCCursorStore();

    const appliedOnA: AppliedRecord[] = [];
    const appliedOnB: AppliedRecord[] = [];

    const aToB = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feedA],
      cursorStore: cursorA,
      apply: async (_r, m) => {
        appliedOnB.push({
          cluster: 'B',
          key: m.key,
          value: m.value,
          origin: m.originClusterId,
        });
        feedB.publish(m);
      },
    });
    const bToA = new CrossDCReplicator<string, string>({
      localClusterId: 'B',
      remoteClusterId: 'A',
      sourceFeeds: [feedB],
      cursorStore: cursorB,
      apply: async (_r, m) => {
        appliedOnA.push({
          cluster: 'A',
          key: m.key,
          value: m.value,
          origin: m.originClusterId,
        });
        feedA.publish(m);
      },
    });

    await aToB.start();
    await bToA.start();

    const N = 10;
    for (let i = 0; i < N; i++) {
      feedA.publish({
        type: 'put',
        key: `a-${i}`,
        value: `va-${i}`,
        previousValue: undefined,
        timestamp: i,
      });
      feedB.publish({
        type: 'put',
        key: `b-${i}`,
        value: `vb-${i}`,
        previousValue: undefined,
        timestamp: i,
      });
    }

    await waitFor(() => appliedOnB.length === N && appliedOnA.length === N);
    await tick(50);
    await aToB.stop();
    await bToA.stop();

    // No duplicates on either side.
    const keysOnB = appliedOnB.map((r) => r.key).sort();
    const keysOnA = appliedOnA.map((r) => r.key).sort();
    expect(keysOnB).toEqual(
      Array.from({ length: N }, (_, i) => `a-${i}`).sort(),
    );
    expect(keysOnA).toEqual(
      Array.from({ length: N }, (_, i) => `b-${i}`).sort(),
    );

    // Origin tags are correct: B saw A-origin mutations only; A saw B-origin only.
    expect(appliedOnB.every((r) => r.origin === 'A')).toBe(true);
    expect(appliedOnA.every((r) => r.origin === 'B')).toBe(true);
  });
});
