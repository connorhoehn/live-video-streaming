/**
 * Signed Raft RPC integration tests.
 *
 * Exercises the `RaftRpcSigner` path end-to-end through a real
 * {@link RaftClusterHarness}: leader election, log replication, and
 * entity proposals all go through signed RPCs.
 *
 * Test scenarios:
 *
 *   1. **3-node cluster with shared KeyManager** — proposals commit
 *      end-to-end with every RPC signed/verified.
 *   2. **RotatingKeyManager grace period** — rotate keys mid-stream,
 *      proposals continue succeeding during the grace window.
 *   3. **Leader failover under signed RPCs** — kill the leader,
 *      new leader elected and proposals resume with signed RPCs.
 */

import { RaftClusterHarness } from '../../../harnesses/raft-cluster-harness';
import { KeyManager } from '../../../../src/identity/KeyManager';
import { RotatingKeyManager } from '../../../../src/identity/RotatingKeyManager';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';

jest.setTimeout(30_000);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Scenario 1: basic signed RPC end-to-end
// ---------------------------------------------------------------------------

describe('signed Raft RPCs — 3-node cluster with shared KeyManager', () => {
  let harness: RaftClusterHarness;

  afterEach(async () => {
    await harness.stop();
  });

  it('proposals commit end-to-end with signed RPCs', async () => {
    // All nodes share a single KeyManager (same keys) so they can
    // verify each other's signatures.
    const km = new KeyManager();

    harness = new RaftClusterHarness(3, {
      raftConfig: { signer: km },
    });
    await harness.start();

    const leader = await harness.waitForLeader();

    // Propose several entities — each proposal goes through signed
    // AppendEntries for replication and signed RequestVote during
    // the initial election.
    for (let i = 0; i < 5; i++) {
      await leader.registry.proposeEntity(`signed-entity-${i}`, {
        seq: i,
      });
    }

    // Verify all entities replicated to all nodes.
    for (let i = 0; i < 5; i++) {
      for (let n = 0; n < 3; n++) {
        await harness.waitForEntity(n, `signed-entity-${i}`, 5000);
      }
    }
  });

  it('election succeeds with signed RequestVote RPCs', async () => {
    const km = new KeyManager();

    harness = new RaftClusterHarness(3, {
      raftConfig: { signer: km },
    });
    await harness.start();

    // Election should have completed — waitForLeader confirms.
    const leader = await harness.waitForLeader();
    expect(leader).toBeDefined();
    expect(leader.raftNode.isLeader()).toBe(true);

    // At least one follower should recognize the leader.
    const followers = harness.getFollowers();
    expect(followers.length).toBeGreaterThanOrEqual(1);
    expect(followers[0].raftNode.getLeaderId()).toBe(leader.id);
  });
});

// ---------------------------------------------------------------------------
// Scenario 2: RotatingKeyManager grace period
// ---------------------------------------------------------------------------

describe('signed Raft RPCs — RotatingKeyManager key rotation', () => {
  let harness: RaftClusterHarness;

  afterEach(async () => {
    await harness.stop();
  });

  it('proposals continue after key rotation within grace period', async () => {
    // Use a single RotatingKeyManager instance shared by all nodes.
    // In production, each node would have its own key pair and share
    // public keys; for this test, shared keys are sufficient.
    const rkm = new RotatingKeyManager({ gracePeriodMs: 30_000 });

    harness = new RaftClusterHarness(3, {
      raftConfig: { signer: rkm },
    });
    await harness.start();

    const leader = await harness.waitForLeader();

    // Propose before rotation.
    await leader.registry.proposeEntity('pre-rotation', { phase: 'before' });

    // Rotate keys — the old key is still valid during grace period.
    rkm.rotate();

    // Propose after rotation — RPCs signed with new key, verified
    // against both new and previous keys.
    await leader.registry.proposeEntity('post-rotation', { phase: 'after' });

    // Verify both entities replicated.
    for (let n = 0; n < 3; n++) {
      await harness.waitForEntity(n, 'pre-rotation', 5000);
      await harness.waitForEntity(n, 'post-rotation', 5000);
    }
  });
});

// ---------------------------------------------------------------------------
// Scenario 3: leader failover under signed RPCs
// ---------------------------------------------------------------------------

describe('signed Raft RPCs — leader failover', () => {
  let harness: RaftClusterHarness;

  afterEach(async () => {
    await harness.stop();
  });

  it('new leader elected and proposals resume after leader kill', async () => {
    const km = new KeyManager();

    harness = new RaftClusterHarness(3, {
      raftConfig: { signer: km },
    });
    await harness.start();

    const leader = await harness.waitForLeader();
    const leaderIndex = harness.nodes.indexOf(leader);

    // Propose before kill.
    await leader.registry.proposeEntity('before-kill', {});

    // Kill the leader.
    await harness.killNode(leaderIndex);

    // Wait for a new leader (not the killed one).
    const newLeader = await harness.waitForLeaderExcluding([leaderIndex], 10000);
    expect(newLeader.id).not.toBe(leader.id);

    // Propose on the new leader — all RPCs still signed.
    let proposed = false;
    for (let attempt = 0; attempt < 5 && !proposed; attempt++) {
      try {
        await newLeader.registry.proposeEntity('after-kill', {});
        proposed = true;
      } catch {
        await sleep(200);
      }
    }
    expect(proposed).toBe(true);

    // Verify on surviving nodes.
    for (let n = 0; n < 3; n++) {
      if (n === leaderIndex) continue;
      await harness.waitForEntity(n, 'after-kill', 5000);
    }
  });
});

// ---------------------------------------------------------------------------
// Scenario 3: per-node key pairs (realistic cross-node verification path)
// ---------------------------------------------------------------------------

/**
 * The earlier scenarios share a single KeyManager across all nodes.
 * That works because every node holds the same public key and so any
 * signature verifies against any node's KeyManager. It DOESN'T exercise
 * the path that matters in production: each node holds its own private
 * key, signs with it, and emits the corresponding public key into
 * `signedBy`. Verifiers reconstruct trust by calling `KeyManager.verify`
 * with that embedded public key — there's no shared keystore.
 *
 * These tests give every node a fresh KeyManager via the harness's
 * `signerFactory` option and assert that proposals + elections still
 * commit cleanly, AND that the per-router signature metrics increment
 * as expected.
 */
describe('signed Raft RPCs — per-node KeyManagers (cross-node verification)', () => {
  let harness: RaftClusterHarness;

  afterEach(async () => {
    if (harness) await harness.stop();
  });

  it('proposals commit when each node has its own KeyManager', async () => {
    harness = new RaftClusterHarness(3, {
      // Each node gets a freshly-generated keypair. The public key is
      // emitted as `signedBy` on every outbound RPC; verifying nodes
      // call `KeyManager.verify(msg, sig, signedBy)` which uses the
      // embedded public key directly — no shared keystore required.
      signerFactory: () => new KeyManager(),
    });
    await harness.start();

    const leader = await harness.waitForLeader();

    for (let i = 0; i < 5; i++) {
      await leader.registry.proposeEntity(`per-node-entity-${i}`, { seq: i });
    }

    // Every node applies every entity. If signatures had failed to
    // verify under the per-node-key path, AppendEntries would have
    // been silently rejected and these waits would time out.
    for (let i = 0; i < 5; i++) {
      for (let n = 0; n < 3; n++) {
        await harness.waitForEntity(n, `per-node-entity-${i}`, 5000);
      }
    }
  });

  it('signature.verified metric increments and signature.failures stays at zero on the happy path', async () => {
    const metrics = new MetricsRegistry('test-cluster');

    harness = new RaftClusterHarness(3, {
      raftConfig: { metrics },
      signerFactory: () => new KeyManager(),
    });
    await harness.start();

    const leader = await harness.waitForLeader();

    // A few proposals — each generates AppendEntries (broadcast to
    // both followers) which produce signature-verification events on
    // the receivers.
    for (let i = 0; i < 3; i++) {
      await leader.registry.proposeEntity(`metric-probe-${i}`, { seq: i });
    }

    // Allow async propagation.
    await sleep(300);

    // Pull any signature-related metrics out of the registry.
    let verifiedSeen = 0;
    let failuresSeen = 0;
    for (const sample of metrics.getSnapshot().metrics) {
      if (sample.name.endsWith('raft.rpc.signature.verified')) {
        verifiedSeen += (sample.value as number) ?? 0;
      } else if (sample.name.endsWith('raft.rpc.signature.failures')) {
        failuresSeen += (sample.value as number) ?? 0;
      }
    }

    expect(verifiedSeen).toBeGreaterThan(0);
    expect(failuresSeen).toBe(0);
  });
});
