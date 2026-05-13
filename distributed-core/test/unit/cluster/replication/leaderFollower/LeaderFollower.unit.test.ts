/**
 * U4 — LeaderFollower unit tests.
 *
 * Covers:
 *   - Leader: submit applies locally + sends append to all followers
 *   - Submit on follower throws
 *   - Follower receives in-order append → apply
 *   - Follower receives out-of-order append → flagged for snapshot
 *   - Snapshot delivery → restore is invoked, lastAppliedSeq updated
 *   - Heartbeat does not apply
 *   - promoteToLeader / demoteToFollower transitions
 */

import {
  LeaderFollower,
  InMemoryLeaderFollowerTransport,
  LeaderFollowerBus,
} from '../../../../../src/cluster/replication/leaderFollower';
import type { ReplicationMessage } from '../../../../../src/cluster/replication/leaderFollower';

type Cmd = { op: 'set'; key: string; value: number };

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

async function flush(): Promise<void> {
  // Two microtask hops cover the bus's resolve + handler await chain.
  await Promise.resolve();
  await Promise.resolve();
  await tick(0);
}

describe('LeaderFollower (unit)', () => {
  test('leader: submit applies locally and sends append to all followers', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const leaderTx = new InMemoryLeaderFollowerTransport<Cmd>('A', bus);

    const sendSpy = jest.spyOn(leaderTx, 'send');
    const applied: Array<{ cmd: Cmd; seq: number }> = [];

    const lf = new LeaderFollower<Cmd>({
      localNodeId: 'A',
      initialRole: 'leader',
      followers: ['B', 'C'],
      apply: (cmd, seq) => applied.push({ cmd, seq }),
      transport: leaderTx,
      heartbeatIntervalMs: 0, // disable heartbeat in unit tests
    });
    await lf.start();

    await lf.submit({ op: 'set', key: 'x', value: 1 });
    expect(applied).toEqual([{ cmd: { op: 'set', key: 'x', value: 1 }, seq: 1 }]);
    expect(lf.lastAppliedSeq).toBe(1);

    // Two followers each got an append.
    const appendCalls = sendSpy.mock.calls.filter(
      ([, msg]) => (msg as ReplicationMessage<Cmd>).type === 'append',
    );
    expect(appendCalls.length).toBe(2);
    expect(new Set(appendCalls.map(([target]) => target))).toEqual(new Set(['B', 'C']));
    await lf.stop();
  });

  test('submit on follower throws', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const tx = new InMemoryLeaderFollowerTransport<Cmd>('B', bus);
    const lf = new LeaderFollower<Cmd>({
      localNodeId: 'B',
      initialRole: 'follower',
      apply: () => undefined,
      transport: tx,
      heartbeatIntervalMs: 0,
    });
    await lf.start();
    await expect(lf.submit({ op: 'set', key: 'a', value: 1 })).rejects.toThrow(
      /follower/,
    );
    await lf.stop();
  });

  test('follower applies in-order appends', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const leaderTx = new InMemoryLeaderFollowerTransport<Cmd>('A', bus);
    const followerTx = new InMemoryLeaderFollowerTransport<Cmd>('B', bus);

    const leaderApplied: Array<number> = [];
    const followerApplied: Array<number> = [];

    const leader = new LeaderFollower<Cmd>({
      localNodeId: 'A',
      initialRole: 'leader',
      followers: ['B'],
      apply: (_c, s) => leaderApplied.push(s),
      transport: leaderTx,
      heartbeatIntervalMs: 0,
    });
    const follower = new LeaderFollower<Cmd>({
      localNodeId: 'B',
      initialRole: 'follower',
      apply: (_c, s) => followerApplied.push(s),
      transport: followerTx,
      heartbeatIntervalMs: 0,
    });

    await leader.start();
    await follower.start();

    await leader.submit({ op: 'set', key: 'a', value: 1 });
    await leader.submit({ op: 'set', key: 'b', value: 2 });
    await leader.submit({ op: 'set', key: 'c', value: 3 });

    await flush();

    expect(leaderApplied).toEqual([1, 2, 3]);
    expect(followerApplied).toEqual([1, 2, 3]);
    expect(follower.lastAppliedSeq).toBe(3);
    expect(follower.needsSnapshot).toBe(false);

    await leader.stop();
    await follower.stop();
  });

  test('follower flags needs-snapshot on out-of-order append', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const followerTx = new InMemoryLeaderFollowerTransport<Cmd>('B', bus);

    const applied: Array<number> = [];
    const follower = new LeaderFollower<Cmd>({
      localNodeId: 'B',
      initialRole: 'follower',
      apply: (_c, s) => applied.push(s),
      transport: followerTx,
      heartbeatIntervalMs: 0,
    });
    await follower.start();

    // Synthesize an append at seq=5 when lastAppliedSeq=0.
    await followerTx._receive({
      type: 'append',
      seq: 5,
      cmd: { op: 'set', key: 'x', value: 99 },
    });

    expect(applied).toEqual([]);
    expect(follower.lastAppliedSeq).toBe(0);
    expect(follower.needsSnapshot).toBe(true);
    await follower.stop();
  });

  test('snapshot delivery invokes restore and updates lastAppliedSeq', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const followerTx = new InMemoryLeaderFollowerTransport<Cmd>('B', bus);

    const restored: Array<unknown> = [];
    const follower = new LeaderFollower<Cmd>({
      localNodeId: 'B',
      initialRole: 'follower',
      apply: () => undefined,
      transport: followerTx,
      restore: async (state) => {
        restored.push(state);
      },
      heartbeatIntervalMs: 0,
    });
    await follower.start();

    // Pretend we missed seq 1..7 and the leader is shipping a snapshot
    // at lastSeq=7.
    await followerTx._receive({
      type: 'append',
      seq: 5,
      cmd: { op: 'set', key: 'x', value: 99 },
    });
    expect(follower.needsSnapshot).toBe(true);

    await followerTx._receive({
      type: 'snapshot',
      lastSeq: 7,
      state: { snapshot: 'opaque-blob' },
    });

    expect(restored).toEqual([{ snapshot: 'opaque-blob' }]);
    expect(follower.lastAppliedSeq).toBe(7);
    expect(follower.needsSnapshot).toBe(false);
    await follower.stop();
  });

  test('heartbeat does not apply, only updates last-leader-seen', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const followerTx = new InMemoryLeaderFollowerTransport<Cmd>('B', bus);

    const applied: number[] = [];
    const follower = new LeaderFollower<Cmd>({
      localNodeId: 'B',
      initialRole: 'follower',
      apply: (_c, s) => applied.push(s),
      transport: followerTx,
      heartbeatIntervalMs: 0,
    });
    await follower.start();

    const before = follower.lastLeaderSeenMs;
    await tick(2);
    await followerTx._receive({ type: 'heartbeat', seq: 42 });

    expect(applied).toEqual([]);
    expect(follower.lastAppliedSeq).toBe(0);
    expect(follower.lastLeaderSeenMs).toBeGreaterThan(before);
    await follower.stop();
  });

  test('promoteToLeader transitions follower to leader and accepts submit', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const tx = new InMemoryLeaderFollowerTransport<Cmd>('B', bus);

    const applied: number[] = [];
    const lf = new LeaderFollower<Cmd>({
      localNodeId: 'B',
      initialRole: 'follower',
      apply: (_c, s) => applied.push(s),
      transport: tx,
      heartbeatIntervalMs: 0,
    });
    await lf.start();

    await expect(lf.submit({ op: 'set', key: 'a', value: 1 })).rejects.toThrow();

    await lf.promoteToLeader({ followers: ['C', 'D'] });
    expect(lf.role).toBe('leader');
    expect(lf.followers).toEqual(['C', 'D']);

    await lf.submit({ op: 'set', key: 'a', value: 1 });
    expect(applied).toEqual([1]);

    await expect(lf.promoteToLeader({ followers: [] })).rejects.toThrow(
      /already leader/,
    );
    await lf.stop();
  });

  test('demoteToFollower transitions leader to follower and rejects submit', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const tx = new InMemoryLeaderFollowerTransport<Cmd>('A', bus);

    const lf = new LeaderFollower<Cmd>({
      localNodeId: 'A',
      initialRole: 'leader',
      followers: ['B'],
      apply: () => undefined,
      transport: tx,
      heartbeatIntervalMs: 0,
    });
    await lf.start();

    await lf.demoteToFollower({ newLeader: 'B' });
    expect(lf.role).toBe('follower');
    expect(lf.currentLeader).toBe('B');

    await expect(lf.submit({ op: 'set', key: 'k', value: 1 })).rejects.toThrow(/follower/);

    await expect(lf.demoteToFollower({ newLeader: 'C' })).rejects.toThrow(
      /already follower/,
    );
    await lf.stop();
  });

  test('requestSnapshot sends a snapshot to the named follower', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const leaderTx = new InMemoryLeaderFollowerTransport<Cmd>('A', bus);
    const followerTx = new InMemoryLeaderFollowerTransport<Cmd>('B', bus);

    const followerRestored: Array<unknown> = [];
    let leaderState = { count: 0 };

    const leader = new LeaderFollower<Cmd>({
      localNodeId: 'A',
      initialRole: 'leader',
      followers: ['B'],
      apply: () => {
        leaderState = { count: leaderState.count + 1 };
      },
      transport: leaderTx,
      snapshot: async () => leaderState,
      heartbeatIntervalMs: 0,
    });
    const follower = new LeaderFollower<Cmd>({
      localNodeId: 'B',
      initialRole: 'follower',
      apply: () => undefined,
      transport: followerTx,
      restore: async (s) => {
        followerRestored.push(s);
      },
      heartbeatIntervalMs: 0,
    });

    await leader.start();
    await follower.start();

    await leader.submit({ op: 'set', key: 'a', value: 1 });
    await leader.submit({ op: 'set', key: 'b', value: 2 });
    await flush();

    await leader.requestSnapshot('B');
    await flush();

    expect(followerRestored).toEqual([{ count: 2 }]);
    expect(follower.lastAppliedSeq).toBe(2);

    await leader.stop();
    await follower.stop();
  });

  test('leader receiving replication messages (split-brain scenario)', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const leaderTx = new InMemoryLeaderFollowerTransport<Cmd>('A', bus);

    const leader = new LeaderFollower<Cmd>({
      localNodeId: 'A',
      initialRole: 'leader',
      followers: ['B'],
      apply: () => undefined,
      transport: leaderTx,
      heartbeatIntervalMs: 0,
    });
    await leader.start();

    const beforeMs = leader.lastLeaderSeenMs;

    // Leader receiving an append (unusual split-brain scenario)
    await leaderTx._receive({
      type: 'append',
      seq: 1,
      cmd: { op: 'set', key: 'x', value: 1 },
    });

    // Should update last-seen but not apply
    expect(leader.lastLeaderSeenMs).toBeGreaterThanOrEqual(beforeMs);
    expect(leader.lastAppliedSeq).toBe(0);

    await leader.stop();
  });

  test('follower ignores duplicate/out-of-order-behind appends', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const followerTx = new InMemoryLeaderFollowerTransport<Cmd>('B', bus);

    const applied: Array<number> = [];
    const follower = new LeaderFollower<Cmd>({
      localNodeId: 'B',
      initialRole: 'follower',
      apply: (_c, s) => applied.push(s),
      transport: followerTx,
      heartbeatIntervalMs: 0,
    });
    await follower.start();

    // Apply seq 1, 2, 3 in order
    await followerTx._receive({ type: 'append', seq: 1, cmd: { op: 'set', key: 'a', value: 1 } });
    await followerTx._receive({ type: 'append', seq: 2, cmd: { op: 'set', key: 'b', value: 2 } });
    await followerTx._receive({ type: 'append', seq: 3, cmd: { op: 'set', key: 'c', value: 3 } });

    expect(applied).toEqual([1, 2, 3]);
    expect(follower.lastAppliedSeq).toBe(3);

    // Receive duplicate seq=2 (already applied)
    await followerTx._receive({ type: 'append', seq: 2, cmd: { op: 'set', key: 'b', value: 99 } });

    // Should be ignored (not applied again)
    expect(applied).toEqual([1, 2, 3]);
    expect(follower.lastAppliedSeq).toBe(3);

    // Receive seq=1 (behind lastAppliedSeq)
    await followerTx._receive({ type: 'append', seq: 1, cmd: { op: 'set', key: 'a', value: 99 } });

    // Should also be ignored
    expect(applied).toEqual([1, 2, 3]);
    expect(follower.lastAppliedSeq).toBe(3);

    await follower.stop();
  });

  test('heartbeat timer sends heartbeats to followers when leader', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const leaderTx = new InMemoryLeaderFollowerTransport<Cmd>('A', bus);
    const followerTx = new InMemoryLeaderFollowerTransport<Cmd>('B', bus);

    const sendSpy = jest.spyOn(leaderTx, 'send');

    const leader = new LeaderFollower<Cmd>({
      localNodeId: 'A',
      initialRole: 'leader',
      followers: ['B'],
      apply: () => undefined,
      transport: leaderTx,
      heartbeatIntervalMs: 50, // Short interval for test
    });

    const follower = new LeaderFollower<Cmd>({
      localNodeId: 'B',
      initialRole: 'follower',
      apply: () => undefined,
      transport: followerTx,
      heartbeatIntervalMs: 0,
    });

    await leader.start();
    await follower.start();

    const initialLeaderSeen = follower.lastLeaderSeenMs;

    // Wait for at least one heartbeat interval
    await tick(100);
    await flush();

    // Should have sent at least one heartbeat
    const heartbeatCalls = sendSpy.mock.calls.filter(
      ([, msg]) => (msg as ReplicationMessage<Cmd>).type === 'heartbeat',
    );
    expect(heartbeatCalls.length).toBeGreaterThanOrEqual(1);

    // Follower should have updated lastLeaderSeenMs
    expect(follower.lastLeaderSeenMs).toBeGreaterThan(initialLeaderSeen);

    await leader.stop();
    await follower.stop();
  });

  test('stopHeartbeat is safe when heartbeatTimer is null', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const tx = new InMemoryLeaderFollowerTransport<Cmd>('A', bus);

    const lf = new LeaderFollower<Cmd>({
      localNodeId: 'A',
      initialRole: 'leader',
      followers: [],
      apply: () => undefined,
      transport: tx,
      heartbeatIntervalMs: 0, // Timer disabled
    });

    await lf.start();
    // Timer is null because heartbeatIntervalMs is 0
    await lf.stop(); // Should call stopHeartbeat safely with null timer

    expect(lf.role).toBe('leader'); // No crash
  });

  test('emits lag metrics when metrics registry is provided', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const leaderTx = new InMemoryLeaderFollowerTransport<Cmd>('A', bus);

    const gaugeSet = jest.fn();
    const counterInc = jest.fn();

    const mockMetrics = {
      counter: jest.fn(() => ({ inc: counterInc })),
      gauge: jest.fn(() => ({ set: gaugeSet })),
      histogram: jest.fn(() => ({ observe: jest.fn() })),
    };

    const leader = new LeaderFollower<Cmd>({
      localNodeId: 'A',
      initialRole: 'leader',
      followers: ['B', 'C'],
      apply: () => undefined,
      transport: leaderTx,
      heartbeatIntervalMs: 0,
      metrics: mockMetrics as any,
    });

    await leader.start();

    // Submit some commands to create lag
    await leader.submit({ op: 'set', key: 'a', value: 1 });
    await leader.submit({ op: 'set', key: 'b', value: 2 });

    await flush();

    // Should have created gauge for followers count
    expect(mockMetrics.gauge).toHaveBeenCalledWith('leaderfollower.followers.active', expect.any(Object), expect.any(String));

    // Should have created lag gauges for each follower
    expect(mockMetrics.gauge).toHaveBeenCalledWith(
      'leaderfollower.lag',
      expect.objectContaining({ follower: 'B' }),
      expect.any(String)
    );
    expect(mockMetrics.gauge).toHaveBeenCalledWith(
      'leaderfollower.lag',
      expect.objectContaining({ follower: 'C' }),
      expect.any(String)
    );

    // Gauge set should have been called for lag updates
    expect(gaugeSet).toHaveBeenCalled();

    await leader.stop();
  });

  test('snapshot works without restore function defined', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const followerTx = new InMemoryLeaderFollowerTransport<Cmd>('B', bus);

    const follower = new LeaderFollower<Cmd>({
      localNodeId: 'B',
      initialRole: 'follower',
      apply: () => undefined,
      transport: followerTx,
      // No restore function provided
      heartbeatIntervalMs: 0,
    });
    await follower.start();

    // Receiving a snapshot without restore defined should not crash
    await followerTx._receive({
      type: 'snapshot',
      lastSeq: 10,
      state: { some: 'data' },
    });

    // Should update lastAppliedSeq even without restore
    expect(follower.lastAppliedSeq).toBe(10);
    expect(follower.needsSnapshot).toBe(false);

    await follower.stop();
  });
});
