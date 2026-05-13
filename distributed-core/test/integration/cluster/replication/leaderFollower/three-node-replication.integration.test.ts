/**
 * U4 — Three-node leader-follower replication integration test.
 *
 * Wires three `LeaderFollower` instances over `InMemoryLeaderFollowerTransport`
 * (1 leader, 2 followers). Verifies:
 *   - 100 commands replicate to both followers; all 3 nodes converge.
 *   - A follower killed mid-stream and restarted catches up via snapshot.
 *   - Promoting a follower to leader, the new leader can accept submits.
 */

import {
  LeaderFollower,
  InMemoryLeaderFollowerTransport,
  LeaderFollowerBus,
} from '../../../../../src/cluster/replication/leaderFollower';

type Cmd = { key: string; value: number };

interface Node {
  id: string;
  lf: LeaderFollower<Cmd>;
  tx: InMemoryLeaderFollowerTransport<Cmd>;
  state: Map<string, number>;
}

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await tick(5);
  }
  throw new Error('waitFor: timed out');
}

function makeNode(
  id: string,
  bus: LeaderFollowerBus<Cmd>,
  initialRole: 'leader' | 'follower',
  followers: string[] = [],
): Node {
  const state = new Map<string, number>();
  const tx = new InMemoryLeaderFollowerTransport<Cmd>(id, bus);
  const lf = new LeaderFollower<Cmd>({
    localNodeId: id,
    initialRole,
    followers,
    apply: (cmd) => {
      state.set(cmd.key, cmd.value);
    },
    transport: tx,
    snapshot: async () => Array.from(state.entries()),
    restore: async (s) => {
      state.clear();
      for (const [k, v] of s as Array<[string, number]>) {
        state.set(k, v);
      }
    },
    heartbeatIntervalMs: 0,
  });
  return { id, lf, tx, state };
}

describe('LeaderFollower three-node replication (integration)', () => {
  test('100 commands → all 3 nodes converge on identical state', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const a = makeNode('A', bus, 'leader', ['B', 'C']);
    const b = makeNode('B', bus, 'follower');
    const c = makeNode('C', bus, 'follower');

    await Promise.all([a.lf.start(), b.lf.start(), c.lf.start()]);

    for (let i = 0; i < 100; i++) {
      await a.lf.submit({ key: `k${i}`, value: i });
    }

    await waitFor(() => b.lf.lastAppliedSeq === 100 && c.lf.lastAppliedSeq === 100);

    expect(a.state.size).toBe(100);
    expect(b.state).toEqual(a.state);
    expect(c.state).toEqual(a.state);

    await Promise.all([a.lf.stop(), b.lf.stop(), c.lf.stop()]);
  });

  test('killed follower restarts and catches up via snapshot', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const a = makeNode('A', bus, 'leader', ['B', 'C']);
    const b = makeNode('B', bus, 'follower');
    const c = makeNode('C', bus, 'follower');

    await Promise.all([a.lf.start(), b.lf.start(), c.lf.start()]);

    // First batch — both followers in sync.
    for (let i = 0; i < 10; i++) {
      await a.lf.submit({ key: `k${i}`, value: i });
    }
    await waitFor(() => c.lf.lastAppliedSeq === 10);

    // Kill C: stop the LF and disconnect its transport from the bus so
    // the leader's send()s for C are dropped.
    await c.lf.stop();
    c.tx.disconnect();

    // Mid-stream submits — C is offline, A keeps going.
    for (let i = 10; i < 50; i++) {
      await a.lf.submit({ key: `k${i}`, value: i });
    }
    await waitFor(() => b.lf.lastAppliedSeq === 50);
    expect(c.lf.lastAppliedSeq).toBe(10);

    // Restart C: re-attach to bus, restart LF. C is now stale at seq=10
    // while A is at seq=50.
    c.tx.reconnect();
    await c.lf.start();

    // Trigger one more append — since 51 > c.lastAppliedSeq + 1 (= 11), C
    // self-flags `needsSnapshot` and the consumer (this test) reacts by
    // asking the leader to send a snapshot.
    await a.lf.submit({ key: 'k50', value: 50 });
    await waitFor(() => c.lf.needsSnapshot === true);

    await a.lf.requestSnapshot('C');
    await waitFor(() => c.lf.lastAppliedSeq === 51);

    // After the snapshot, c.state should match a.state.
    expect(c.state).toEqual(a.state);
    expect(b.state).toEqual(a.state);

    await Promise.all([a.lf.stop(), b.lf.stop(), c.lf.stop()]);
  });

  test('promote follower to new leader and accept submits', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const a = makeNode('A', bus, 'leader', ['B', 'C']);
    const b = makeNode('B', bus, 'follower');
    const c = makeNode('C', bus, 'follower');

    await Promise.all([a.lf.start(), b.lf.start(), c.lf.start()]);

    for (let i = 0; i < 5; i++) {
      await a.lf.submit({ key: `k${i}`, value: i });
    }
    await waitFor(() => b.lf.lastAppliedSeq === 5 && c.lf.lastAppliedSeq === 5);

    // Demote A, promote B. C remains a follower of B.
    await a.lf.demoteToFollower({ newLeader: 'B' });
    await b.lf.promoteToLeader({ followers: ['A', 'C'] });

    expect(a.lf.role).toBe('follower');
    expect(b.lf.role).toBe('leader');
    expect(c.lf.role).toBe('follower');

    // New leader B continues seq numbering from 5 → 6, 7, 8.
    await b.lf.submit({ key: 'after-promotion-1', value: 100 });
    await b.lf.submit({ key: 'after-promotion-2', value: 200 });

    await waitFor(
      () => a.lf.lastAppliedSeq === 7 && c.lf.lastAppliedSeq === 7,
    );
    expect(b.state.get('after-promotion-1')).toBe(100);
    expect(a.state.get('after-promotion-1')).toBe(100);
    expect(c.state.get('after-promotion-2')).toBe(200);

    await Promise.all([a.lf.stop(), b.lf.stop(), c.lf.stop()]);
  });
});
