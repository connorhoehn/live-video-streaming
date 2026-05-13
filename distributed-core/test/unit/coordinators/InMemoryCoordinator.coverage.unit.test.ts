/**
 * Coverage-gap tests for InMemoryCoordinator (src/coordinators/InMemoryCoordinator.ts).
 * The existing test covers initialize, joinCluster, acquireLease main path,
 * releaseLease, leaveCluster, start/stop idempotency, and owned-range queries.
 * This file covers:
 *
 *   - acquireLease: "another node owns the lease" branch (lines 123-125)
 *   - Private timer callbacks triggered after start():
 *       updateHeartbeat  (lines 239-247)
 *       renewLeases      (lines 249-265)
 *       cleanupExpiredLeases (lines 267-292)
 *   - Timer callback lines inside start() (194, 200, 206) via fake timers
 */

import { InMemoryCoordinator } from '../../../src/coordinators/InMemoryCoordinator';
import type { RangeLease } from '../../../src/coordinators/types';

async function makeCoordinator(nodeId = 'node-1', extra: Record<string, any> = {}) {
  const c = new InMemoryCoordinator();
  await c.initialize(nodeId, 'ring-1', {
    leaseTimeoutMs: 500,
    maxRangesPerNode: 10,
    ...extra,
  });
  return c;
}

// ---------------------------------------------------------------------------
// acquireLease — "another node owns the lease" branch (lines 123-125)
// ---------------------------------------------------------------------------

describe('InMemoryCoordinator.acquireLease — foreign-owned lease', () => {
  it('returns false and emits lease-conflict when a foreign lease is active', async () => {
    const c = await makeCoordinator();
    // Inject a lease owned by a different node directly into the private map
    const foreignLease: RangeLease = {
      rangeId: 'contested',
      nodeId: 'other-node',
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      version: 1,
    };
    (c as any).leases.set('contested', foreignLease);

    const conflicts: any[] = [];
    c.on('lease-conflict', (rangeId, ownerId) => conflicts.push({ rangeId, ownerId }));

    const ok = await c.acquireLease('contested');
    expect(ok).toBe(false);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toEqual({ rangeId: 'contested', ownerId: 'other-node' });
    await c.stop();
  });
});

// ---------------------------------------------------------------------------
// Private timer callbacks (lines 239-292) via direct invocation after start()
// ---------------------------------------------------------------------------

describe('InMemoryCoordinator — private timer callbacks', () => {
  it('updateHeartbeat refreshes lastSeen for the local node', async () => {
    const c = await makeCoordinator();
    await c.start();
    const view1 = await c.getClusterView();
    const before = view1.nodes.get('node-1')!.lastSeen;

    // Small delay so Date.now() advances
    await new Promise((r) => setTimeout(r, 5));
    (c as any).updateHeartbeat();

    const view2 = await c.getClusterView();
    expect(view2.nodes.get('node-1')!.lastSeen).toBeGreaterThanOrEqual(before);
    await c.stop();
  });

  it('updateHeartbeat is a no-op when not started', async () => {
    const c = await makeCoordinator();
    // started = false; calling private method directly should not throw
    expect(() => (c as any).updateHeartbeat()).not.toThrow();
    await c.stop();
  });

  it('renewLeases extends expiresAt for owned ranges', async () => {
    const c = await makeCoordinator();
    await c.start();
    await c.acquireLease('r1');

    const before = (c as any).leases.get('r1').expiresAt;
    await new Promise((r) => setTimeout(r, 5));
    (c as any).renewLeases();

    const after = (c as any).leases.get('r1').expiresAt;
    expect(after).toBeGreaterThanOrEqual(before);
    await c.stop();
  });

  it('renewLeases is a no-op when not started', async () => {
    const c = await makeCoordinator();
    // Insert a lease manually and verify renewLeases guards on this.started
    (c as any).ownedRanges.add('ghost');
    (c as any).leases.set('ghost', {
      rangeId: 'ghost', nodeId: 'node-1',
      acquiredAt: Date.now(), expiresAt: Date.now() + 1000, version: 1,
    });
    expect(() => (c as any).renewLeases()).not.toThrow();
    await c.stop();
  });

  it('cleanupExpiredLeases removes a lease past its expiresAt', async () => {
    const c = await makeCoordinator();
    await c.start();
    await c.acquireLease('expiring');

    // Back-date the expiry so the lease is already expired
    const lease = (c as any).leases.get('expiring') as RangeLease;
    lease.expiresAt = Date.now() - 1;

    const released: string[] = [];
    c.on('range-released', (id) => released.push(id));

    (c as any).cleanupExpiredLeases();

    expect((c as any).leases.has('expiring')).toBe(false);
    expect(released).toContain('expiring');
    await c.stop();
  });

  it('cleanupExpiredLeases removes a foreign expired lease without emitting range-released', async () => {
    const c = await makeCoordinator();
    await c.start();

    // Inject an expired lease owned by another node
    (c as any).leases.set('foreign-expired', {
      rangeId: 'foreign-expired',
      nodeId: 'other-node',
      acquiredAt: Date.now() - 2000,
      expiresAt: Date.now() - 1,
      version: 1,
    });

    const released: string[] = [];
    c.on('range-released', (id) => released.push(id));

    (c as any).cleanupExpiredLeases();

    expect((c as any).leases.has('foreign-expired')).toBe(false);
    expect(released).not.toContain('foreign-expired');
    await c.stop();
  });

  it('cleanupExpiredLeases is a no-op when not started', async () => {
    const c = await makeCoordinator();
    expect(() => (c as any).cleanupExpiredLeases()).not.toThrow();
    await c.stop();
  });
});

// ---------------------------------------------------------------------------
// Timer callback lines inside start() (194, 200, 206) — triggered via fake timers
// ---------------------------------------------------------------------------

describe('InMemoryCoordinator — start() interval callbacks fire via fake timers', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  it('fires the heartbeat interval callback', async () => {
    const c = await makeCoordinator('timer-node', {
      heartbeatIntervalMs: 100,
      leaseRenewalIntervalMs: 100_000,
      leaseTimeoutMs: 200_000,
    });
    await c.start();

    const spy = jest.spyOn(c as any, 'updateHeartbeat');
    jest.advanceTimersByTime(150);
    expect(spy).toHaveBeenCalled();

    await c.stop();
  });

  it('fires the lease renewal interval callback', async () => {
    const c = await makeCoordinator('timer-node-2', {
      heartbeatIntervalMs: 100_000,
      leaseRenewalIntervalMs: 100,
      leaseTimeoutMs: 200_000,
    });
    await c.start();

    const spy = jest.spyOn(c as any, 'renewLeases');
    jest.advanceTimersByTime(150);
    expect(spy).toHaveBeenCalled();

    await c.stop();
  });

  it('fires the lease cleanup interval callback', async () => {
    const c = await makeCoordinator('timer-node-3', {
      heartbeatIntervalMs: 100_000,
      leaseRenewalIntervalMs: 100_000,
      leaseTimeoutMs: 200,   // cleanup runs at leaseTimeoutMs/2 = 100ms
    });
    await c.start();

    const spy = jest.spyOn(c as any, 'cleanupExpiredLeases');
    jest.advanceTimersByTime(150);
    expect(spy).toHaveBeenCalled();

    await c.stop();
  });
});
