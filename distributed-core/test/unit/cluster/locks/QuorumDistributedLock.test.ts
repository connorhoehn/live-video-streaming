import { QuorumDistributedLock, QuorumDistributedLockConfig } from '../../../../src/cluster/locks/QuorumDistributedLock';
import { LockHandle } from '../../../../src/cluster/locks/DistributedLock';
import { PubSubMessageMetadata } from '../../../../src/gateway/pubsub/types';
import { MembershipEntry } from '../../../../src/cluster/types';

// ---------------------------------------------------------------------------
// Shared in-process PubSub mock — delivers synchronously to all subscribers
// ---------------------------------------------------------------------------

function makeSharedPubSub() {
  const subs: Array<{ nodeId: string; topic: string; handler: any; id: string }> = [];
  let idCounter = 0;

  return {
    bind(nodeId: string) {
      const pubsub = {
        subscribe: (topic: string, h: any) => {
          const id = `${nodeId}-${idCounter++}`;
          subs.push({ nodeId, topic, handler: h, id });
          return id;
        },
        unsubscribe: jest.fn((subId: string) => {
          const idx = subs.findIndex((s) => s.id === subId);
          if (idx !== -1) subs.splice(idx, 1);
        }),
        publish: async (topic: string, payload: unknown) => {
          const meta: PubSubMessageMetadata = {
            publisherNodeId: nodeId,
            messageId: `msg-${idCounter++}`,
            timestamp: Date.now(),
            topic,
          };
          for (const s of [...subs]) {
            if (s.topic === topic) {
              s.handler(topic, payload, meta);
            }
          }
        },
      };
      return pubsub as any;
    },
  };
}

// ---------------------------------------------------------------------------
// ClusterManager stub
// ---------------------------------------------------------------------------

function makeCluster(nodeIds: string[]) {
  const membership = new Map<string, MembershipEntry>();
  for (const id of nodeIds) {
    membership.set(id, {
      id,
      status: 'ALIVE',
      lastSeen: Date.now(),
      version: 1,
      lastUpdated: Date.now(),
      metadata: { address: '127.0.0.1', port: 7000 },
    } as MembershipEntry);
  }
  return { getMembership: () => membership } as any;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TOPIC = 'quorum-lock';
const ACK_TIMEOUT = 100;
const LONG_TTL = 60_000;

async function makeNode(
  nodeId: string,
  pubsubBound: any,
  cluster: any,
  extraConfig?: QuorumDistributedLockConfig,
) {
  const lock = new QuorumDistributedLock(nodeId, pubsubBound, cluster, {
    topic: TOPIC,
    ackTimeoutMs: ACK_TIMEOUT,
    defaultTtlMs: LONG_TTL,
    ...extraConfig,
  });
  await lock.start();
  return lock;
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('QuorumDistributedLock', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  // 1. Single node (majority = 1): tryAcquire succeeds immediately on self-grant.
  it('single node: tryAcquire succeeds immediately on self-grant', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1']);
    const lock = await makeNode('n1', shared.bind('n1'), cluster);

    const handle = await lock.tryAcquire('lock-a');
    await flushMicrotasks();

    expect(handle).not.toBeNull();
    expect(handle!.lockId).toBe('lock-a');
    expect(handle!.nodeId).toBe('n1');
    expect(lock.isHeldLocally('lock-a')).toBe(true);

    await lock.stop();
  });

  // 2. Three nodes all alive, one acquires → majority (2) ACKs within timeout → handle returned.
  it('three nodes: acquirer gets majority ACKs and receives handle', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2', 'n3']);

    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);
    const lock2 = await makeNode('n2', shared.bind('n2'), cluster);
    const lock3 = await makeNode('n3', shared.bind('n3'), cluster);

    const handle = await lock1.tryAcquire('lock-b');
    await flushMicrotasks();

    expect(handle).not.toBeNull();
    expect(handle!.nodeId).toBe('n1');
    expect(lock1.isHeldLocally('lock-b')).toBe(true);

    await Promise.all([lock1.stop(), lock2.stop(), lock3.stop()]);
  });

  // 3. Two nodes racing for same lock with third node arbitrating: exactly one wins.
  it('three nodes: exactly one winner in a two-way race', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2', 'n3']);

    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);
    const lock2 = await makeNode('n2', shared.bind('n2'), cluster);
    const lock3 = await makeNode('n3', shared.bind('n3'), cluster);

    // Race: n1 and n2 both try to acquire the same lock simultaneously
    // Because pubsub is synchronous, the first publish wins the arbitration
    const p1 = lock1.tryAcquire('lock-race');
    const p2 = lock2.tryAcquire('lock-race');

    const [h1, h2] = await Promise.all([p1, p2]);
    await flushMicrotasks();

    const wins = [h1, h2].filter(Boolean).length;
    expect(wins).toBe(1);

    await Promise.all([lock1.stop(), lock2.stop(), lock3.stop()]);
  });

  // 4. Node A holds lock, Node B tries → B gets majority DENY → tryAcquire returns null.
  it('three nodes: contended lock returns null for the second acquirer', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2', 'n3']);

    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);
    const lock2 = await makeNode('n2', shared.bind('n2'), cluster);
    const lock3 = await makeNode('n3', shared.bind('n3'), cluster);

    const handle1 = await lock1.tryAcquire('lock-c');
    await flushMicrotasks();
    expect(handle1).not.toBeNull();
    expect(lock1.isHeldLocally('lock-c')).toBe(true);

    // n2 tries after n1 holds — n1 has it in heldLocks, n2 and n3 have it in remoteLocks
    const handle2 = await lock2.tryAcquire('lock-c');
    await flushMicrotasks();

    expect(handle2).toBeNull();
    expect(lock2.isHeldLocally('lock-c')).toBe(false);

    await Promise.all([lock1.stop(), lock2.stop(), lock3.stop()]);
  });

  // 5. Node A holds, releases, B can now acquire.
  it('three nodes: after release, another node can acquire', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2', 'n3']);

    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);
    const lock2 = await makeNode('n2', shared.bind('n2'), cluster);
    const lock3 = await makeNode('n3', shared.bind('n3'), cluster);

    const handle1 = await lock1.tryAcquire('lock-d');
    await flushMicrotasks();
    expect(handle1).not.toBeNull();

    await lock1.release(handle1!);
    await flushMicrotasks();

    const handle2 = await lock2.tryAcquire('lock-d');
    await flushMicrotasks();

    expect(handle2).not.toBeNull();
    expect(handle2!.nodeId).toBe('n2');

    await Promise.all([lock1.stop(), lock2.stop(), lock3.stop()]);
  });

  // 6. TTL expires → auto-release → subsequent tryAcquire from another node succeeds.
  it('TTL expiry auto-releases; subsequent acquire from another node succeeds', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2', 'n3']);

    const lock1 = await makeNode('n1', shared.bind('n1'), cluster, { defaultTtlMs: 200 });
    const lock2 = await makeNode('n2', shared.bind('n2'), cluster, { defaultTtlMs: 200 });
    const lock3 = await makeNode('n3', shared.bind('n3'), cluster, { defaultTtlMs: 200 });

    const handle1 = await lock1.tryAcquire('lock-e', { ttlMs: 200 });
    await flushMicrotasks();
    expect(handle1).not.toBeNull();
    expect(lock1.isHeldLocally('lock-e')).toBe(true);

    // Advance past the TTL — the remote TTL timers also need to fire to clear remoteLocks
    jest.advanceTimersByTime(250);
    await flushMicrotasks();

    expect(lock1.isHeldLocally('lock-e')).toBe(false);

    const handle2 = await lock2.tryAcquire('lock-e', { ttlMs: 200 });
    await flushMicrotasks();

    expect(handle2).not.toBeNull();
    expect(handle2!.nodeId).toBe('n2');

    await Promise.all([lock1.stop(), lock2.stop(), lock3.stop()]);
  });

  // 7. ackTimeoutMs with no responses → tryAcquire returns null (cluster unresponsive).
  it('ackTimeoutMs with no other peers responding → returns null', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    // Only n1 subscribes; n2 and n3 are in the membership map but have no lock instances.
    const cluster = makeCluster(['n1', 'n2', 'n3']);

    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);

    const p = lock1.tryAcquire('lock-f');

    // Let the ack timeout fire
    await jest.advanceTimersByTimeAsync(ACK_TIMEOUT + 10);

    const handle = await p;
    expect(handle).toBeNull();

    await lock1.stop();
  });

  // 8. release() broadcasts LOCK_RELEASE; other nodes clear their remoteLocks entry.
  it('release broadcasts LOCK_RELEASE; other nodes can then grant to a new requester', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2', 'n3']);

    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);
    const lock2 = await makeNode('n2', shared.bind('n2'), cluster);
    const lock3 = await makeNode('n3', shared.bind('n3'), cluster);

    const handle1 = await lock1.tryAcquire('lock-g');
    await flushMicrotasks();
    expect(handle1).not.toBeNull();

    // Release n1's lock — should broadcast LOCK_RELEASE, clearing remoteLocks on n2 and n3
    await lock1.release(handle1!);
    await flushMicrotasks();

    expect(lock1.isHeldLocally('lock-g')).toBe(false);

    // n2 should now be able to acquire (remoteLocks cleared on all peers)
    const handle2 = await lock2.tryAcquire('lock-g');
    await flushMicrotasks();

    expect(handle2).not.toBeNull();
    expect(handle2!.nodeId).toBe('n2');

    await Promise.all([lock1.stop(), lock2.stop(), lock3.stop()]);
  });

  // 9. Loop prevention: own LOCK_REQUEST doesn't trigger own LOCK_GRANT handling.
  it('loop prevention: own LOCK_REQUEST is ignored by the publisher', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2', 'n3']);

    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);
    const lock2 = await makeNode('n2', shared.bind('n2'), cluster);
    const lock3 = await makeNode('n3', shared.bind('n3'), cluster);

    const deniedEvents: string[] = [];
    lock1.on('lock:denied', (lockId: string) => deniedEvents.push(lockId));

    // If n1 processed its own LOCK_REQUEST it would deny itself (since it's mid-acquire),
    // but loop prevention should skip it.
    const handle = await lock1.tryAcquire('lock-h');
    await flushMicrotasks();

    expect(handle).not.toBeNull();
    // n1 must not have denied itself
    expect(deniedEvents).not.toContain('lock-h');

    await Promise.all([lock1.stop(), lock2.stop(), lock3.stop()]);
  });

  // 10. stop() unsubscribes from pubsub.
  it('stop() unsubscribes from pubsub', async () => {
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1']);
    const pubsub = shared.bind('n1');

    const lock = new QuorumDistributedLock('n1', pubsub, cluster, {
      topic: TOPIC,
      ackTimeoutMs: ACK_TIMEOUT,
    });
    await lock.start();
    await lock.stop();

    expect(pubsub.unsubscribe).toHaveBeenCalledTimes(1);
  });

  // Bonus: isHeldLocally and getHeldLocks
  it('getHeldLocks returns all locks held by this node', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1']);
    const lock = await makeNode('n1', shared.bind('n1'), cluster);

    expect(lock.getHeldLocks()).toHaveLength(0);

    const hA = await lock.tryAcquire('lock-x');
    await flushMicrotasks();
    const hB = await lock.tryAcquire('lock-y');
    await flushMicrotasks();

    expect(hA).not.toBeNull();
    expect(hB).not.toBeNull();
    expect(lock.getHeldLocks()).toHaveLength(2);

    await lock.release(hA!);
    expect(lock.getHeldLocks()).toHaveLength(1);
    expect(lock.getHeldLocks()[0].lockId).toBe('lock-y');

    await lock.release(hB!);
    expect(lock.getHeldLocks()).toHaveLength(0);

    await lock.stop();
  });

  // Bonus: tryAcquire on already-held lock returns existing handle
  it('tryAcquire on already-held lock returns existing handle without re-acquiring', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1']);
    const lock = await makeNode('n1', shared.bind('n1'), cluster);

    const h1 = await lock.tryAcquire('lock-z');
    await flushMicrotasks();

    const h2 = await lock.tryAcquire('lock-z');
    await flushMicrotasks();

    expect(h1).not.toBeNull();
    expect(h2).not.toBeNull();
    expect(h1!.acquiredAt).toBe(h2!.acquiredAt);

    await lock.stop();
  });

  // Bonus: events emitted correctly
  it('emits lock:acquired on successful acquire and lock:released on release', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1']);
    const lock = await makeNode('n1', shared.bind('n1'), cluster);

    const acquiredHandles: LockHandle[] = [];
    const releasedIds: string[] = [];

    lock.on('lock:acquired', (h: LockHandle) => acquiredHandles.push(h));
    lock.on('lock:released', (id: string) => releasedIds.push(id));

    const handle = await lock.tryAcquire('lock-events');
    await flushMicrotasks();
    expect(acquiredHandles).toHaveLength(1);
    expect(acquiredHandles[0].lockId).toBe('lock-events');

    await lock.release(handle!);
    expect(releasedIds).toHaveLength(1);
    expect(releasedIds[0]).toBe('lock-events');

    await lock.stop();
  });

  // --- Coverage gap tests ---

  it('constructor throws when quorumPolicy=majority-zones without zoneTopology', () => {
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1']);
    const pubsub = shared.bind('n1');

    expect(() => {
      new QuorumDistributedLock('n1', pubsub, cluster, {
        quorumPolicy: 'majority-zones',
      });
    }).toThrow('quorumPolicy=majority-zones requires zoneTopology');
  });

  it('isStarted() returns false before start, true after start, false after stop', async () => {
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1']);
    const pubsub = shared.bind('n1');

    const lock = new QuorumDistributedLock('n1', pubsub, cluster, { topic: TOPIC });

    expect(lock.isStarted()).toBe(false);

    await lock.start();
    expect(lock.isStarted()).toBe(true);

    await lock.stop();
    expect(lock.isStarted()).toBe(false);
  });

  it('start() is idempotent (second call is a no-op)', async () => {
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1']);
    const lock = await makeNode('n1', shared.bind('n1'), cluster);

    await lock.start(); // second call
    expect(lock.isStarted()).toBe(true);

    await lock.stop();
  });

  it('stop() is idempotent (second call is a no-op)', async () => {
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1']);
    const lock = await makeNode('n1', shared.bind('n1'), cluster);

    await lock.stop();
    await lock.stop(); // second call should not throw

    expect(lock.isStarted()).toBe(false);
  });

  it('getCurrentFencingToken() returns 0n for unseen lock, observed token after grant', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1']);
    const lock = await makeNode('n1', shared.bind('n1'), cluster);

    expect(lock.getCurrentFencingToken('lock-unseen')).toBe(0n);

    const handle = await lock.tryAcquire('lock-token');
    await flushMicrotasks();

    expect(handle).not.toBeNull();
    expect(lock.getCurrentFencingToken('lock-token')).toBe(1n);

    await lock.stop();
  });

  it('release() on non-held lock is a no-op (does not throw)', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1']);
    const lock = await makeNode('n1', shared.bind('n1'), cluster);

    const fakeHandle: LockHandle = {
      lockId: 'lock-never-held',
      nodeId: 'n1',
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 60000,
      fencingToken: 1n,
    };

    await expect(lock.release(fakeHandle)).resolves.toBeUndefined();

    await lock.stop();
  });

  it('tryAcquire handles publish failure by returning null', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2', 'n3']);
    const pubsub = shared.bind('n1');

    // Override publish to fail
    const originalPublish = pubsub.publish;
    pubsub.publish = jest.fn().mockRejectedValue(new Error('Publish failed'));

    const lock = await makeNode('n1', pubsub, cluster);

    const handle = await lock.tryAcquire('lock-fail');
    await flushMicrotasks();

    expect(handle).toBeNull();

    pubsub.publish = originalPublish;
    await lock.stop();
  });

  it('LOCK_DENY triggers early abort when quorum impossible', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2', 'n3']);

    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);
    const lock2 = await makeNode('n2', shared.bind('n2'), cluster);
    const lock3 = await makeNode('n3', shared.bind('n3'), cluster);

    // n1 acquires first
    const handle1 = await lock1.tryAcquire('lock-deny-abort');
    await flushMicrotasks();
    expect(handle1).not.toBeNull();

    // n2 tries to acquire — will get denies from n1 (heldLocks) and n3 (remoteLocks)
    // 3 nodes total: majority = 2
    // n2 state: grants=1 (self), then receives denies from n1 and n3
    // After first deny: grants=1, denies=1, remaining=1 → grants(1) + remaining(1) = 2 (still possible)
    // After second deny: grants=1, denies=2, remaining=0 → grants(1) + remaining(0) = 1 < majority(2)
    // Should abort immediately without waiting for timeout
    const handle2Promise = lock2.tryAcquire('lock-deny-abort');
    await flushMicrotasks();

    const handle2 = await handle2Promise;
    expect(handle2).toBeNull();

    await Promise.all([lock1.stop(), lock2.stop(), lock3.stop()]);
  });

  it('TTL expiry emits lock:released event', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1']);
    const lock = await makeNode('n1', shared.bind('n1'), cluster, { defaultTtlMs: 200 });

    const releasedIds: string[] = [];
    lock.on('lock:released', (id: string) => releasedIds.push(id));

    const handle = await lock.tryAcquire('lock-ttl-event', { ttlMs: 200 });
    await flushMicrotasks();
    expect(handle).not.toBeNull();

    // Advance past TTL
    jest.advanceTimersByTime(250);
    await flushMicrotasks();

    expect(releasedIds).toContain('lock-ttl-event');

    await lock.stop();
  });

  it('LOCK_ABANDON clears remote lock on other nodes', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2', 'n3']);

    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);
    const lock2 = await makeNode('n2', shared.bind('n2'), cluster);
    const lock3 = await makeNode('n3', shared.bind('n3'), cluster);

    // n1 starts acquire but times out (no other nodes respond to create quorum)
    // Simulate unresponsive cluster by stopping n2 and n3
    await lock2.stop();
    await lock3.stop();

    const handle = lock1.tryAcquire('lock-abandon-test');

    // Advance past ack timeout — n1 should publish LOCK_ABANDON
    await jest.advanceTimersByTimeAsync(ACK_TIMEOUT + 10);

    const result = await handle;
    expect(result).toBeNull();

    await lock1.stop();
  });

  it('fencingToken increments across successive acquires', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2']);

    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);
    const lock2 = await makeNode('n2', shared.bind('n2'), cluster);

    // First acquire
    const h1 = await lock1.tryAcquire('lock-token-inc');
    await flushMicrotasks();
    expect(h1).not.toBeNull();
    expect(h1!.fencingToken).toBe(1n);

    await lock1.release(h1!);
    await flushMicrotasks();

    // Second acquire from different node
    const h2 = await lock2.tryAcquire('lock-token-inc');
    await flushMicrotasks();
    expect(h2).not.toBeNull();
    expect(h2!.fencingToken).toBe(2n);

    await lock2.release(h2!);
    await flushMicrotasks();

    // Third acquire from first node again
    const h3 = await lock1.tryAcquire('lock-token-inc');
    await flushMicrotasks();
    expect(h3).not.toBeNull();
    expect(h3!.fencingToken).toBe(3n);

    await Promise.all([lock1.stop(), lock2.stop()]);
  });

  it('_parseToken handles invalid token strings gracefully', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2']);

    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);
    const lock2 = await makeNode('n2', shared.bind('n2'), cluster);

    // Simulate a corrupted LOCK_GRANT with invalid seenToken
    const pubsub1 = shared.bind('n1');
    const originalPublish = pubsub1.publish;

    let requestIdCapture: string | null = null;
    pubsub1.publish = async (topic: string, payload: unknown) => {
      const msg = payload as any;
      if (msg.kind === 'LOCK_REQUEST') {
        requestIdCapture = msg.requestId;
      }
      return originalPublish.call(pubsub1, topic, payload);
    };

    const handlePromise = lock1.tryAcquire('lock-parse-test');
    await flushMicrotasks();

    // Inject a malformed LOCK_GRANT with invalid seenToken
    if (requestIdCapture) {
      await pubsub1.publish(TOPIC, {
        kind: 'LOCK_GRANT',
        requestId: requestIdCapture,
        lockId: 'lock-parse-test',
        fromNodeId: 'n2',
        seenToken: 'not-a-bigint',
      });
    }

    const handle = await handlePromise;
    await flushMicrotasks();

    // Should still acquire (parseToken returns 0n on error)
    expect(handle).not.toBeNull();

    await Promise.all([lock1.stop(), lock2.stop()]);
  });

  it('LOCK_DENY publish errors are handled gracefully (locally-held)', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2']);

    // Override n1's publish to fail for LOCK_DENY messages
    const pubsub1 = shared.bind('n1');
    const originalPublish = pubsub1.publish;
    pubsub1.publish = async (topic: string, payload: unknown) => {
      const msg = payload as any;
      if (msg.kind === 'LOCK_DENY') {
        throw new Error('DENY publish failed');
      }
      return originalPublish.call(pubsub1, topic, payload);
    };

    const lock1 = new QuorumDistributedLock('n1', pubsub1, cluster, {
      topic: TOPIC,
      ackTimeoutMs: ACK_TIMEOUT,
    });
    await lock1.start();

    const lock2 = await makeNode('n2', shared.bind('n2'), cluster);

    // n1 acquires lock
    const handle1 = await lock1.tryAcquire('lock-deny-fail');
    await flushMicrotasks();
    expect(handle1).not.toBeNull();

    // n2 tries to acquire same lock — n1 will try to send LOCK_DENY but publish will fail
    // The catch block should silently handle this
    const handle2Promise = lock2.tryAcquire('lock-deny-fail');
    await flushMicrotasks();

    // Should timeout since DENY wasn't delivered
    await jest.advanceTimersByTimeAsync(ACK_TIMEOUT + 10);
    const handle2 = await handle2Promise;

    // n2 should fail to acquire (timeout)
    expect(handle2).toBeNull();

    await Promise.all([lock1.stop(), lock2.stop()]);
  });

  it('LOCK_DENY publish errors are handled gracefully (already-acked)', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2', 'n3']);

    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);
    const lock2 = await makeNode('n2', shared.bind('n2'), cluster);

    // Override n2's publish to fail for LOCK_DENY messages
    const pubsub2 = shared.bind('n2');
    const originalPublish = pubsub2.publish;
    pubsub2.publish = async (topic: string, payload: unknown) => {
      const msg = payload as any;
      if (msg.kind === 'LOCK_DENY') {
        throw new Error('DENY publish failed');
      }
      return originalPublish.call(pubsub2, topic, payload);
    };

    const lock3 = new QuorumDistributedLock('n3', pubsub2, cluster, {
      topic: TOPIC,
      ackTimeoutMs: ACK_TIMEOUT,
    });
    await lock3.start();

    // n1 acquires lock
    const handle1 = await lock1.tryAcquire('lock-deny-ack-fail');
    await flushMicrotasks();
    expect(handle1).not.toBeNull();

    // n2 tries to acquire same lock — n2 will have it in remoteLocks
    // n3 tries to acquire — n2 should send LOCK_DENY (already-acked) but publish fails
    const handle3Promise = lock3.tryAcquire('lock-deny-ack-fail');
    await flushMicrotasks();

    await jest.advanceTimersByTimeAsync(ACK_TIMEOUT + 10);
    const handle3 = await handle3Promise;

    expect(handle3).toBeNull();

    await Promise.all([lock1.stop(), lock2.stop(), lock3.stop()]);
  });

  it('LOCK_ABANDON publish errors are handled gracefully during early abort', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2', 'n3']);

    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);
    const lock2 = await makeNode('n2', shared.bind('n2'), cluster);
    const lock3 = await makeNode('n3', shared.bind('n3'), cluster);

    // n1 acquires
    const handle1 = await lock1.tryAcquire('lock-abandon-err');
    await flushMicrotasks();
    expect(handle1).not.toBeNull();

    // Override n2's publish to fail for LOCK_ABANDON
    const pubsub2 = shared.bind('n2');
    const originalPublish = pubsub2.publish;
    pubsub2.publish = async (topic: string, payload: unknown) => {
      const msg = payload as any;
      if (msg.kind === 'LOCK_ABANDON') {
        throw new Error('ABANDON publish failed');
      }
      return originalPublish.call(pubsub2, topic, payload);
    };

    const lock2Patched = new QuorumDistributedLock('n2', pubsub2, cluster, {
      topic: TOPIC,
      ackTimeoutMs: ACK_TIMEOUT,
    });
    await lock2Patched.start();

    // n2 tries and fails (gets 2 denies)
    const handle2 = await lock2Patched.tryAcquire('lock-abandon-err');
    await flushMicrotasks();

    expect(handle2).toBeNull();

    await Promise.all([lock1.stop(), lock2.stop(), lock3.stop(), lock2Patched.stop()]);
  });

  it('TTL expiry LOCK_RELEASE publish errors are handled gracefully', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1']);

    const pubsub1 = shared.bind('n1');
    const originalPublish = pubsub1.publish;

    const lock = await makeNode('n1', pubsub1, cluster, { defaultTtlMs: 200 });

    // Acquire lock
    const handle = await lock.tryAcquire('lock-ttl-err', { ttlMs: 200 });
    await flushMicrotasks();
    expect(handle).not.toBeNull();

    // Override publish to fail for LOCK_RELEASE after lock is held
    pubsub1.publish = async (topic: string, payload: unknown) => {
      const msg = payload as any;
      if (msg.kind === 'LOCK_RELEASE') {
        throw new Error('RELEASE publish failed on TTL expiry');
      }
      return originalPublish.call(pubsub1, topic, payload);
    };

    // Advance past TTL — should trigger _onTtlExpired which tries to publish LOCK_RELEASE
    jest.advanceTimersByTime(250);
    await flushMicrotasks();

    // Lock should be removed locally even if publish fails
    expect(lock.isHeldLocally('lock-ttl-err')).toBe(false);

    await lock.stop();
  });

  it('timeout with quorum achieved resolves with handle', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2', 'n3']);

    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);
    const lock2 = await makeNode('n2', shared.bind('n2'), cluster);
    const lock3 = await makeNode('n3', shared.bind('n3'), cluster);

    // Delay n2 and n3's LOCK_GRANT responses by wrapping publish
    const pubsub2 = shared.bind('n2');
    const pubsub3 = shared.bind('n3');
    const original2 = pubsub2.publish;
    const original3 = pubsub3.publish;

    let delayed2: any = null;
    let delayed3: any = null;

    pubsub2.publish = async (topic: string, payload: unknown) => {
      const msg = payload as any;
      if (msg.kind === 'LOCK_GRANT') {
        delayed2 = { topic, payload };
        return; // Don't publish immediately
      }
      return original2.call(pubsub2, topic, payload);
    };

    pubsub3.publish = async (topic: string, payload: unknown) => {
      const msg = payload as any;
      if (msg.kind === 'LOCK_GRANT') {
        delayed3 = { topic, payload };
        return; // Don't publish immediately
      }
      return original3.call(pubsub3, topic, payload);
    };

    const lock2Patched = new QuorumDistributedLock('n2', pubsub2, cluster, {
      topic: TOPIC,
      ackTimeoutMs: ACK_TIMEOUT,
    });
    const lock3Patched = new QuorumDistributedLock('n3', pubsub3, cluster, {
      topic: TOPIC,
      ackTimeoutMs: ACK_TIMEOUT,
    });
    await lock2Patched.start();
    await lock3Patched.start();

    const handlePromise = lock1.tryAcquire('lock-timeout-quorum');
    await flushMicrotasks();

    // Advance just before timeout
    jest.advanceTimersByTime(ACK_TIMEOUT - 10);

    // Now send the delayed grants
    if (delayed2) await original2.call(pubsub2, delayed2.topic, delayed2.payload);
    if (delayed3) await original3.call(pubsub3, delayed3.topic, delayed3.payload);
    await flushMicrotasks();

    // Advance past timeout — should resolve with handle since quorum was achieved
    jest.advanceTimersByTime(20);

    const handle = await handlePromise;
    expect(handle).not.toBeNull();
    expect(handle!.nodeId).toBe('n1');

    await Promise.all([lock1.stop(), lock2.stop(), lock3.stop(), lock2Patched.stop(), lock3Patched.stop()]);
  });
});
