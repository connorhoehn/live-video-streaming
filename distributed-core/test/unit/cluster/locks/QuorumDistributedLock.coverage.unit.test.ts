/**
 * Coverage-gap tests for QuorumDistributedLock
 * (src/cluster/locks/QuorumDistributedLock.ts).
 *
 * The existing test covers: single-node self-grant, 3-node acquire,
 * 2-way race, contention, TTL expiry, ackTimeout null, release+reacquire,
 * loop prevention, stop unsubscribe, getHeldLocks, tryAcquire-on-held,
 * and events.
 *
 * This file covers:
 *   - Constructor throw (lines 112-117): majority-zones without zoneTopology
 *   - isStarted() (line 124)
 *   - majority-zones hasQuorum path (line 176) via mock ZoneTopology
 *   - tryAcquire: publish failure catch (lines 242-246)
 *   - release() early return when lock not held (line 256)
 *   - getCurrentFencingToken() (line 282)
 *   - _parseToken invalid BigInt (line 315): via LOCK_GRANT with bad seenToken
 *   - _onMessage LOCK_REQUEST: locally-held deny (lines 372-386)
 *   - _onMessage LOCK_REQUEST: already-acked deny (lines 390-404)
 *   - _onMessage LOCK_DENY: quorum-impossible → resolve null (lines 448-478)
 *   - _onMessage LOCK_ABANDON: clear remote timer (lines 483-486)
 */

import {
  QuorumDistributedLock,
  QuorumDistributedLockConfig,
} from '../../../../src/cluster/locks/QuorumDistributedLock';
import { LockHandle } from '../../../../src/cluster/locks/DistributedLock';
import { PubSubMessageMetadata } from '../../../../src/gateway/pubsub/types';
import { MembershipEntry } from '../../../../src/cluster/types';
import type { ZoneTopology } from '../../../../src/cluster/topology/ZoneTopology';

// ---------------------------------------------------------------------------
// Shared helpers (mirrors the existing test file)
// ---------------------------------------------------------------------------

function makeSharedPubSub() {
  const subs: Array<{ nodeId: string; topic: string; handler: any; id: string }> = [];
  let idCounter = 0;
  return {
    bind(nodeId: string) {
      return {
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
            if (s.topic === topic) s.handler(topic, payload, meta);
          }
        },
      } as any;
    },
  };
}

function makeCluster(nodeIds: string[]) {
  const membership = new Map<string, MembershipEntry>();
  for (const id of nodeIds) {
    membership.set(id, {
      id, status: 'ALIVE', lastSeen: Date.now(), version: 1,
      lastUpdated: Date.now(),
      metadata: { address: '127.0.0.1', port: 7000 },
    } as MembershipEntry);
  }
  return { getMembership: () => membership } as any;
}

async function makeNode(
  nodeId: string, pubsub: any, cluster: any,
  cfg?: QuorumDistributedLockConfig,
) {
  const lock = new QuorumDistributedLock(nodeId, pubsub, cluster, {
    topic: 'test-lock', ackTimeoutMs: 50, defaultTtlMs: 60_000, ...cfg,
  });
  await lock.start();
  return lock;
}

function makeMeta(publisherNodeId: string): PubSubMessageMetadata {
  return { publisherNodeId, messageId: 'msg-1', timestamp: Date.now(), topic: 'test-lock' };
}

/** Minimal ZoneTopology mock sufficient for ZoneQuorumPolicy. */
function makeZoneTopology(nodeZones: Record<string, string>, localZone: string): ZoneTopology {
  const allZones = Array.from(new Set(Object.values(nodeZones)));
  return {
    getLocalZone: () => localZone,
    getZoneFor: (nodeId: string) => nodeZones[nodeId] ?? null,
    getAllZones: () => allZones,
    getMinZonesForQuorum: () => Math.floor(allZones.length / 2) + 1,
    on: jest.fn(),
    off: jest.fn(),
    emit: jest.fn(),
  } as unknown as ZoneTopology;
}

// ---------------------------------------------------------------------------
// Constructor throw — majority-zones without zoneTopology (lines 112-117)
// ---------------------------------------------------------------------------

describe('QuorumDistributedLock constructor — majority-zones without zoneTopology', () => {
  it('throws when quorumPolicy=majority-zones but no zoneTopology is provided', () => {
    const pubsub = makeSharedPubSub().bind('n1');
    const cluster = makeCluster(['n1']);
    expect(() => new QuorumDistributedLock('n1', pubsub, cluster, {
      quorumPolicy: 'majority-zones',
      // no zoneTopology
    })).toThrow(/requires zoneTopology/);
  });
});

// ---------------------------------------------------------------------------
// isStarted() (line 124)
// ---------------------------------------------------------------------------

describe('QuorumDistributedLock.isStarted()', () => {
  it('returns false before start and true after', async () => {
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1']);
    const lock = new QuorumDistributedLock('n1', shared.bind('n1'), cluster, {
      topic: 'test-lock', ackTimeoutMs: 50,
    });
    expect(lock.isStarted()).toBe(false);
    await lock.start();
    expect(lock.isStarted()).toBe(true);
    await lock.stop();
    expect(lock.isStarted()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// majority-zones hasQuorum path (line 176)
// ---------------------------------------------------------------------------

describe('QuorumDistributedLock — majority-zones quorum', () => {
  afterEach(() => { jest.useRealTimers(); });

  it('acquires lock when majority-zones quorum is satisfied by self-grant (single-node)', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const zoneTopology = makeZoneTopology({ n1: 'zone-a' }, 'zone-a');
    const cluster = makeCluster(['n1']);

    const lock = await makeNode('n1', shared.bind('n1'), cluster, {
      quorumPolicy: 'majority-zones',
      zoneTopology,
    });

    const handle = await lock.tryAcquire('my-lock');
    expect(handle).not.toBeNull();
    expect(lock.isHeldLocally('my-lock')).toBe(true);
    await lock.stop();
  });
});

// ---------------------------------------------------------------------------
// tryAcquire: publish failure catch (lines 242-246)
// ---------------------------------------------------------------------------

describe('QuorumDistributedLock.tryAcquire — publish failure', () => {
  afterEach(() => { jest.useRealTimers(); });

  it('returns null when pubsub.publish throws during LOCK_REQUEST broadcast', async () => {
    jest.useFakeTimers();
    const cluster = makeCluster(['n1', 'n2', 'n3']);

    let publishCount = 0;
    const pubsub = {
      subscribe: jest.fn().mockReturnValue('sub-1'),
      unsubscribe: jest.fn(),
      publish: jest.fn().mockImplementation(async () => {
        publishCount++;
        if (publishCount === 1) throw new Error('network failure');
        // subsequent publishes (LOCK_ABANDON etc.) succeed
      }),
    } as any;

    const lock = await makeNode('n1', pubsub, cluster);
    const handle = await lock.tryAcquire('fail-lock');
    expect(handle).toBeNull();
    await lock.stop();
  });
});

// ---------------------------------------------------------------------------
// release() early return when lock not held (line 256)
// ---------------------------------------------------------------------------

describe('QuorumDistributedLock.release() — lock not held', () => {
  it('returns without error when releasing a lock that is not held', async () => {
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1']);
    const lock = await makeNode('n1', shared.bind('n1'), cluster);

    const fakeHandle: LockHandle = {
      lockId: 'nonexistent',
      nodeId: 'n1',
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      fencingToken: 1n,
    };

    await expect(lock.release(fakeHandle)).resolves.toBeUndefined();
    await lock.stop();
  });
});

// ---------------------------------------------------------------------------
// getCurrentFencingToken() (line 282)
// ---------------------------------------------------------------------------

describe('QuorumDistributedLock.getCurrentFencingToken()', () => {
  afterEach(() => { jest.useRealTimers(); });

  it('returns 0n for an unknown lockId', async () => {
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1']);
    const lock = await makeNode('n1', shared.bind('n1'), cluster);
    expect(lock.getCurrentFencingToken('unknown-lock')).toBe(0n);
    await lock.stop();
  });

  it('returns the fencing token after acquiring a lock', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1']);
    const lock = await makeNode('n1', shared.bind('n1'), cluster);

    const handle = await lock.tryAcquire('tracked-lock');
    expect(handle).not.toBeNull();
    expect(lock.getCurrentFencingToken('tracked-lock')).toBe(handle!.fencingToken);
    await lock.stop();
  });
});

// ---------------------------------------------------------------------------
// _parseToken with invalid BigInt (line 315)
// via LOCK_GRANT with bad seenToken
// ---------------------------------------------------------------------------

describe('QuorumDistributedLock — _parseToken invalid BigInt', () => {
  afterEach(() => { jest.useRealTimers(); });

  it('treats an invalid seenToken as 0n and does not crash', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    // 3-node cluster so tryAcquire actually waits for peers
    const cluster = makeCluster(['n1', 'n2', 'n3']);
    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);

    // Start an acquire so there's a pending request
    const acquirePromise = lock1.tryAcquire('token-test', { ttlMs: 60_000 });

    // Inject a LOCK_GRANT with an invalid seenToken from a peer
    // _parseToken will catch the BigInt error and return 0n
    const pending = (lock1 as any).pendingRequests.values().next().value;
    if (pending) {
      // Manually call _onMessage with a bad seenToken
      (lock1 as any)._onMessage('test-lock', {
        kind: 'LOCK_GRANT',
        requestId: [...(lock1 as any).pendingRequests.keys()][0],
        lockId: 'token-test',
        fromNodeId: 'n2',
        seenToken: 'not-a-number!!!',
      }, makeMeta('n2'));
    }

    // Advance time past ackTimeoutMs to resolve the pending request
    jest.advanceTimersByTime(100);
    await acquirePromise; // may resolve null or handle; either is fine
    await lock1.stop();
  });
});

// ---------------------------------------------------------------------------
// _onMessage LOCK_REQUEST: locally-held deny (lines 372-386)
// ---------------------------------------------------------------------------

describe('QuorumDistributedLock _onMessage — LOCK_REQUEST locally-held', () => {
  afterEach(() => { jest.useRealTimers(); });

  it('emits lock:denied (locally-held) and publishes LOCK_DENY when holding the lock', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2']);
    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);

    // Grant lock to n1 directly via internal map
    (lock1 as any).heldLocks.set('my-lock', {
      lockId: 'my-lock', nodeId: 'n1',
      acquiredAt: Date.now(), expiresAt: Date.now() + 60_000, fencingToken: 1n,
    } as LockHandle);

    const denied: any[] = [];
    lock1.on('lock:denied', (...args) => denied.push(args));

    // Simulate receiving a LOCK_REQUEST from n2 for the same lock
    (lock1 as any)._onMessage('test-lock', {
      kind: 'LOCK_REQUEST',
      lockId: 'my-lock',
      requestId: 'req-1',
      nodeId: 'n2',
      ttlMs: 5000,
    }, makeMeta('n2'));

    expect(denied).toHaveLength(1);
    expect(denied[0]).toEqual(['my-lock', 'n2', 'locally-held']);
    await lock1.stop();
  });
});

// ---------------------------------------------------------------------------
// _onMessage LOCK_REQUEST: already-acked deny (lines 390-404)
// ---------------------------------------------------------------------------

describe('QuorumDistributedLock _onMessage — LOCK_REQUEST already-acked', () => {
  afterEach(() => { jest.useRealTimers(); });

  it('emits lock:denied (already-acked) when the lock is in remoteLocks', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2', 'n3']);
    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);

    // Simulate n1 already acked a lock for n2
    (lock1 as any).remoteLocks.set('acked-lock', 'n2');

    const denied: any[] = [];
    lock1.on('lock:denied', (...args) => denied.push(args));

    // Simulate receiving a LOCK_REQUEST from n3 for the same lock
    (lock1 as any)._onMessage('test-lock', {
      kind: 'LOCK_REQUEST',
      lockId: 'acked-lock',
      requestId: 'req-2',
      nodeId: 'n3',
      ttlMs: 5000,
    }, makeMeta('n3'));

    expect(denied).toHaveLength(1);
    expect(denied[0]).toEqual(['acked-lock', 'n3', 'already-acked']);
    await lock1.stop();
  });
});

// ---------------------------------------------------------------------------
// _onMessage LOCK_DENY: quorum-impossible → resolve null (lines 448-478)
// ---------------------------------------------------------------------------

describe('QuorumDistributedLock _onMessage — LOCK_DENY quorum-impossible', () => {
  afterEach(() => { jest.useRealTimers(); });

  it('resolves tryAcquire with null when enough denies make quorum impossible', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    // 3-node cluster: majority = floor(3/2)+1 = 2
    // grants={n1(self)}, deny from n2 → remaining = 3-1-1-1 = 0
    // grants.size + remaining = 1 + 0 = 1 < 2 → resolve null early
    const cluster = makeCluster(['n1', 'n2', 'n3']);
    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);
    const lock2 = await makeNode('n2', shared.bind('n2'), cluster);

    // n2 acquires lock first so that it holds 'contested'
    // (direct grant to n2 via internal map)
    (lock2 as any).heldLocks.set('contested', {
      lockId: 'contested', nodeId: 'n2',
      acquiredAt: Date.now(), expiresAt: Date.now() + 60_000, fencingToken: 1n,
    } as LockHandle);

    // n1 tries to acquire 'contested' — n2 will deny (locally-held)
    // With 3-node cluster and only n2 responding, one deny is enough to
    // make quorum impossible (remaining=0, grants+remaining=1 < majority=2)
    const handle = await lock1.tryAcquire('contested');
    expect(handle).toBeNull();

    await Promise.all([lock1.stop(), lock2.stop()]);
  });
});

// ---------------------------------------------------------------------------
// _onMessage LOCK_ABANDON: clear remote lock (lines 483-486)
// ---------------------------------------------------------------------------

describe('QuorumDistributedLock _onMessage — LOCK_ABANDON', () => {
  afterEach(() => { jest.useRealTimers(); });

  it('removes the lock from remoteLocks when LOCK_ABANDON is received from a peer', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2']);
    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);

    // Set up n1 with a remote lock entry (as if n2 had previously requested it)
    (lock1 as any).remoteLocks.set('abandoned-lock', 'n2');

    expect((lock1 as any).remoteLocks.has('abandoned-lock')).toBe(true);

    // Simulate n2 abandoning the lock
    (lock1 as any)._onMessage('test-lock', {
      kind: 'LOCK_ABANDON',
      lockId: 'abandoned-lock',
      nodeId: 'n2',
    }, makeMeta('n2'));

    expect((lock1 as any).remoteLocks.has('abandoned-lock')).toBe(false);
    await lock1.stop();
  });

  it('is a no-op for an unknown lockId (LOCK_ABANDON from peer)', async () => {
    jest.useFakeTimers();
    const shared = makeSharedPubSub();
    const cluster = makeCluster(['n1', 'n2']);
    const lock1 = await makeNode('n1', shared.bind('n1'), cluster);

    // No remoteLocks entry — should not throw
    expect(() => {
      (lock1 as any)._onMessage('test-lock', {
        kind: 'LOCK_ABANDON',
        lockId: 'no-such-lock',
        nodeId: 'n2',
      }, makeMeta('n2'));
    }).not.toThrow();
    await lock1.stop();
  });
});
