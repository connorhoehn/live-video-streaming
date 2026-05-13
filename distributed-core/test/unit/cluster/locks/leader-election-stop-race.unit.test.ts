/**
 * H1 — start()/stop() race in LeaderElection._cycle()
 *
 * If `stop()` runs while `tryAcquire` is still in flight, the resolved handle
 * must be released and `'elected'` must NOT be emitted. Otherwise a stopped
 * node "becomes leader" and leaks fencing tokens.
 */

import { LeaderElection } from '../../../../src/cluster/locks/LeaderElection';
import { DistributedLock, LockHandle } from '../../../../src/cluster/locks/DistributedLock';

type Resolver<T> = (v: T) => void;

function makeDeferred<T>() {
  let resolve!: Resolver<T>;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeHandle(lockId: string, nodeId: string, fencingToken = 1n): LockHandle {
  return {
    lockId,
    nodeId,
    acquiredAt: Date.now(),
    expiresAt: Date.now() + 15_000,
    fencingToken,
  };
}

/**
 * Minimal `DistributedLock`-shaped stub. We control when `tryAcquire`
 * resolves and observe `release()` calls.
 */
function makeStubLock(localNodeId: string) {
  const tryAcquireDeferred = makeDeferred<LockHandle | null>();
  const releaseCalls: LockHandle[] = [];

  const stub = {
    tryAcquire: jest.fn(async (_lockId: string, _opts?: { ttlMs?: number }) => {
      return tryAcquireDeferred.promise;
    }),
    release: jest.fn(async (handle: LockHandle) => {
      releaseCalls.push(handle);
    }),
    extend: jest.fn(async (handle: LockHandle, _ms?: number) => handle),
  };

  return {
    lock: stub as unknown as DistributedLock,
    resolveTryAcquire: tryAcquireDeferred.resolve,
    releaseCalls,
    stub,
    localNodeId,
  };
}

describe('LeaderElection — stop() race after await tryAcquire (H1)', () => {
  it('does NOT emit "elected" when stop() runs before tryAcquire resolves, and releases the late handle', async () => {
    const stub = makeStubLock('node-1');
    const election = new LeaderElection('group-1', 'node-1', stub.lock, {
      leaseDurationMs: 15_000,
      renewIntervalMs: 5_000,
    });

    const electedSpy = jest.fn();
    const leaderChangedSpy = jest.fn();
    election.on('elected', electedSpy);
    election.on('leader-changed', leaderChangedSpy);

    // start() awaits the first _cycle(), which is suspended inside tryAcquire
    const startPromise = election.start();

    // Yield once so _cycle() reaches the `await this.lock.tryAcquire(...)` point
    await Promise.resolve();
    await Promise.resolve();

    // Now stop the election while tryAcquire is still pending.
    // Note: stop() awaits release of currentHandle, but currentHandle is still
    // null at this point (tryAcquire hasn't resolved), so stop() resolves quickly.
    const stopPromise = election.stop();
    await stopPromise;

    expect(election.isLeader()).toBe(false);
    expect(election.isStarted()).toBe(false);

    // Now resolve tryAcquire AFTER stop() has flipped isRunning = false.
    const lateHandle = makeHandle('election:group-1', 'node-1', 7n);
    stub.resolveTryAcquire(lateHandle);

    // Let the post-await branch in _cycle run
    await startPromise;
    // And let the async release() inside _cycle settle
    await Promise.resolve();
    await Promise.resolve();

    // (a) 'elected' must NOT have fired
    expect(electedSpy).not.toHaveBeenCalled();
    // 'leader-changed' must not have fired either (no transition happened)
    expect(leaderChangedSpy).not.toHaveBeenCalled();
    expect(election.isLeader()).toBe(false);

    // (b) the late handle must have been released (best-effort cleanup)
    expect(stub.stub.release).toHaveBeenCalledTimes(1);
    expect(stub.releaseCalls[0]).toBe(lateHandle);
  });

  it('swallows release() errors from the stop-race cleanup path', async () => {
    const stub = makeStubLock('node-1');
    // Force release to throw — the race-cleanup must not surface it
    stub.stub.release.mockImplementationOnce(async () => {
      throw new Error('boom');
    });

    const election = new LeaderElection('group-2', 'node-1', stub.lock, {
      leaseDurationMs: 15_000,
      renewIntervalMs: 5_000,
    });

    const electedSpy = jest.fn();
    election.on('elected', electedSpy);

    const startPromise = election.start();
    await Promise.resolve();
    await Promise.resolve();

    const stopPromise = election.stop();
    await stopPromise;

    const lateHandle = makeHandle('election:group-2', 'node-1', 9n);
    stub.resolveTryAcquire(lateHandle);

    // start() must resolve cleanly — the swallowed release error must not bubble
    await expect(startPromise).resolves.toBeUndefined();
    expect(electedSpy).not.toHaveBeenCalled();
    expect(stub.stub.release).toHaveBeenCalledTimes(1);
  });
});
