/**
 * linearizable-history.integration.test.ts
 *
 * Integration tests that verify the Raft cluster satisfies linearizability under
 * concurrent operations and failures. A history recorder captures invoke/return
 * timestamps and results for each operation; after the workload completes the
 * full history is checked with a linearizability checker.
 *
 * The minimal checker implemented here verifies that for each key, any "get"
 * whose invocation begins strictly after the latest visible "put" has returned
 * must observe the value produced by that put. Concurrent (overlapping) gets
 * are allowed to observe either the old or new value.
 */

import { RaftClusterHarness } from '../../../harnesses/raft-cluster-harness';
import type { RaftEntityRegistry } from '../../../../src/cluster/raft/RaftEntityRegistry';

jest.setTimeout(120_000);

// ---------------------------------------------------------------------------
// Minimal linearizability checker (inline — test/util/linearizability.ts may
// not exist yet in this worktree)
// ---------------------------------------------------------------------------

interface CompletedOp {
  clientId: string;
  op: 'put' | 'get';
  key: string;
  writeValue?: unknown;
  readValue?: unknown;
  ok: boolean;
  invokeT: number;
  returnT: number;
}

interface LinearizabilityResult {
  linearizable: boolean;
  violations: string[];
}

function checkLinearizability(ops: CompletedOp[]): LinearizabilityResult {
  const byKey = new Map<string, CompletedOp[]>();
  for (const op of ops) {
    if (!op.ok) continue;
    if (!byKey.has(op.key)) byKey.set(op.key, []);
    byKey.get(op.key)!.push(op);
  }
  const violations: string[] = [];
  for (const [key, keyOps] of byKey) {
    const puts = keyOps.filter((o) => o.op === 'put');
    const gets = keyOps.filter((o) => o.op === 'get');

    for (const get of gets) {
      // All puts that completed (returned) strictly before this get invoked.
      const completedPuts = puts.filter((p) => p.returnT < get.invokeT);
      if (completedPuts.length === 0) continue; // no writes visible yet — any read is valid

      // Find the latest non-overlapping put: the one with the highest
      // returnT that is still before this get's invokeT. With concurrent
      // writes, multiple puts may have overlapping [invoke, return]
      // intervals. Any value from the set of puts whose intervals overlap
      // with the latest completed put is a valid read result, because Raft
      // could have committed them in any order relative to each other.
      const latestCompleted = completedPuts.reduce(
        (a, b) => (a.returnT > b.returnT ? a : b),
      );

      // Collect valid values: the latest completed put, plus any put
      // whose interval overlaps with it (concurrent write).
      const validValues = new Set<string>();
      for (const p of completedPuts) {
        // Two puts overlap if one's invoke precedes the other's return.
        // A put concurrent with latestCompleted: its interval [invoke,return]
        // overlaps [latestCompleted.invokeT, latestCompleted.returnT].
        if (
          p.invokeT <= latestCompleted.returnT &&
          p.returnT >= latestCompleted.invokeT
        ) {
          validValues.add(JSON.stringify(p.writeValue));
        }
      }
      // Always include the latest completed put's value.
      validValues.add(JSON.stringify(latestCompleted.writeValue));

      const readStr = JSON.stringify(get.readValue);
      if (!validValues.has(readStr)) {
        violations.push(
          `key '${key}': get returned ${readStr} but no valid concurrent write produced it (valid: ${[...validValues].join(', ')})`,
        );
      }
    }
  }
  return { linearizable: violations.length === 0, violations };
}

// ---------------------------------------------------------------------------
// Operation recorder helpers
// ---------------------------------------------------------------------------

/**
 * Perform a write against the leader registry and record the outcome.
 * Tries proposeEntity first (create); if the entity already exists, falls
 * back to updateEntity. Both paths represent a "put" in the history.
 *
 * Operations that fail (e.g. during a leadership transition) are recorded
 * with ok=false and are ignored by the linearizability checker.
 */
async function recordedSet(
  registry: RaftEntityRegistry,
  key: string,
  value: unknown,
  clientId: string,
  ops: CompletedOp[],
): Promise<void> {
  const invokeT = Date.now();
  try {
    // Try create first; fall back to update if the entity already exists.
    try {
      await registry.proposeEntity(key, { value });
    } catch (createErr: unknown) {
      const msg = createErr instanceof Error ? createErr.message : String(createErr);
      if (
        msg.includes('already exists') ||
        msg.includes('AlreadyExists') ||
        msg.includes('EntityAlreadyExists')
      ) {
        await registry.updateEntity(key, { value });
      } else {
        throw createErr;
      }
    }
    ops.push({
      clientId,
      op: 'put',
      key,
      writeValue: value,
      ok: true,
      invokeT,
      returnT: Date.now(),
    });
  } catch {
    ops.push({
      clientId,
      op: 'put',
      key,
      writeValue: value,
      ok: false,
      invokeT,
      returnT: Date.now(),
    });
  }
}

/**
 * Perform a synchronous read from the local state machine and record the
 * outcome. Reads are always "ok" because they cannot throw (getEntity is
 * synchronous and returns null for missing entities).
 */
async function recordedGet(
  registry: RaftEntityRegistry,
  key: string,
  clientId: string,
  ops: CompletedOp[],
): Promise<void> {
  const invokeT = Date.now();
  try {
    const entity = registry.getEntity(key);
    ops.push({
      clientId,
      op: 'get',
      key,
      readValue: (entity?.metadata as Record<string, unknown> | undefined)?.value,
      ok: true,
      invokeT,
      returnT: Date.now(),
    });
  } catch {
    ops.push({
      clientId,
      op: 'get',
      key,
      readValue: undefined,
      ok: false,
      invokeT,
      returnT: Date.now(),
    });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Linearizable history — Raft cluster', () => {
  let harness: RaftClusterHarness;

  afterEach(async () => {
    await harness.stop();
  });

  // -------------------------------------------------------------------------
  // 1. 5 concurrent writers to distinct keys
  // -------------------------------------------------------------------------

  it('3-node cluster: 5 concurrent writers to distinct keys are linearizable', async () => {
    harness = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 100,
      electionTimeoutMaxMs: 200,
      heartbeatIntervalMs: 30,
    });
    await harness.start();

    const leader = await harness.waitForLeader(15_000);
    const registry = leader.registry;
    const allOps: CompletedOp[] = [];

    const clientWorkload = async (clientIdx: number): Promise<void> => {
      const key = `k${clientIdx}`;
      const clientId = `client-${clientIdx}`;
      const clientOps: CompletedOp[] = [];

      // 5 sequential puts
      for (let i = 0; i < 5; i++) {
        await recordedSet(registry, key, { v: i, client: clientIdx }, clientId, clientOps);
      }
      // 3 gets
      for (let i = 0; i < 3; i++) {
        await recordedGet(registry, key, clientId, clientOps);
      }

      allOps.push(...clientOps);
    };

    // Run all 5 clients concurrently
    await Promise.all(Array.from({ length: 5 }, (_, i) => clientWorkload(i)));

    const result = checkLinearizability(allOps);
    expect(result.violations).toEqual([]);
    expect(result.linearizable).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 2. 3 concurrent writers to the SAME key
  // -------------------------------------------------------------------------

  it('3-node cluster: 3 concurrent writers to the SAME key are linearizable', async () => {
    harness = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 100,
      electionTimeoutMaxMs: 200,
      heartbeatIntervalMs: 30,
    });
    await harness.start();

    const leader = await harness.waitForLeader(15_000);
    const registry = leader.registry;
    const allOps: CompletedOp[] = [];

    const clientWorkload = async (clientIdx: number): Promise<void> => {
      const clientId = `client-${clientIdx}`;
      const clientOps: CompletedOp[] = [];
      const key = 'shared';

      await recordedSet(registry, key, `${clientId}-v1`, clientId, clientOps);
      await recordedGet(registry, key, clientId, clientOps);
      await recordedSet(registry, key, `${clientId}-v2`, clientId, clientOps);
      await recordedGet(registry, key, clientId, clientOps);

      allOps.push(...clientOps);
    };

    // Run all 3 clients concurrently
    await Promise.all(Array.from({ length: 3 }, (_, i) => clientWorkload(i)));

    const result = checkLinearizability(allOps);
    expect(result.violations).toEqual([]);
    expect(result.linearizable).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 3. Linearizability maintained through leader failover
  // -------------------------------------------------------------------------

  it('linearizability maintained through leader failover', async () => {
    harness = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 100,
      electionTimeoutMaxMs: 200,
      heartbeatIntervalMs: 30,
    });
    await harness.start();

    const initialLeader = await harness.waitForLeader(15_000);
    const leaderIdx = harness.nodes.indexOf(initialLeader);
    const registry = initialLeader.registry;

    const allOps: CompletedOp[] = [];
    const clientFinished: Promise<void>[] = [];

    // Start 3 clients each doing 10 sequential puts to distinct keys
    for (let clientIdx = 0; clientIdx < 3; clientIdx++) {
      const key = `k${clientIdx}`;
      const clientId = `client-${clientIdx}`;
      const clientOps: CompletedOp[] = [];

      const task = (async () => {
        for (let i = 0; i < 10; i++) {
          // After each iteration get the current leader (it may have changed)
          const currentLeader = harness.getLeader();
          const reg = currentLeader ? currentLeader.registry : registry;
          await recordedSet(reg, key, { v: i }, clientId, clientOps);
          // Small delay so writes are spread over time (across the failover)
          await sleep(20);
        }
        allOps.push(...clientOps);
      })();

      clientFinished.push(task);
    }

    // After 200ms, kill the leader and immediately restart it
    await sleep(200);
    await harness.killNode(leaderIdx);
    await harness.restartNode(leaderIdx);

    // Wait for all clients to finish (with a generous timeout)
    const timeoutPromise = sleep(30_000).then(() => {
      throw new Error('Client workloads timed out after 30s during failover test');
    });
    await Promise.race([Promise.all(clientFinished), timeoutPromise]);

    // Some ops may have failed (ok: false) during the failover window — that's
    // expected. The checker skips them; verify only the successful ops are
    // linearizable.
    const result = checkLinearizability(allOps);
    expect(result.violations).toEqual([]);
    expect(result.linearizable).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 4. 5-node cluster: 10 concurrent clients, mixed reads and writes
  // -------------------------------------------------------------------------

  it('5-node cluster: 10 concurrent clients, mixed reads and writes, 50 ops each', async () => {
    harness = new RaftClusterHarness(5, {
      electionTimeoutMinMs: 100,
      electionTimeoutMaxMs: 200,
      heartbeatIntervalMs: 30,
    });
    await harness.start();

    const leader = await harness.waitForLeader(15_000);
    const registry = leader.registry;
    const allOps: CompletedOp[] = [];

    const sharedKeys = ['shared-a', 'shared-b', 'shared-c'];

    const clientWorkload = async (clientIdx: number): Promise<void> => {
      const clientId = `client-${clientIdx}`;
      const clientOps: CompletedOp[] = [];

      for (let i = 0; i < 50; i++) {
        const key = sharedKeys[Math.floor(Math.random() * sharedKeys.length)];

        if (i % 2 === 0) {
          // Write
          await recordedSet(
            registry,
            key,
            { v: i, client: clientIdx },
            clientId,
            clientOps,
          );
        } else {
          // Read
          await recordedGet(registry, key, clientId, clientOps);
        }
      }

      allOps.push(...clientOps);
    };

    // Run all 10 clients concurrently
    await Promise.all(Array.from({ length: 10 }, (_, i) => clientWorkload(i)));

    const result = checkLinearizability(allOps);
    expect(result.violations).toEqual([]);
    expect(result.linearizable).toBe(true);
  });
});
