/**
 * Unit tests for the {@link DistributedLock} config-object constructor
 * overload (M2, v0.3.6) and the LifecycleAware contract on the lock (M1).
 */

import { EntityRegistryFactory } from '../../../../src/cluster/entity/EntityRegistryFactory';
import { EntityRegistry } from '../../../../src/cluster/entity/types';
import { DistributedLock } from '../../../../src/cluster/locks/DistributedLock';
import { LifecycleAware } from '../../../../src/common/LifecycleAware';
import { defaultLogger } from '../../../../src/common/logger';

describe('DistributedLock — config-object overload (M2)', () => {
  let registry: EntityRegistry;

  beforeEach(async () => {
    registry = EntityRegistryFactory.createMemory('node-A', { enableTestMode: true });
    await registry.start();
    // Reset the once-per-process deprecation flag between tests so we can
    // assert the warning fires on the legacy form.
    (DistributedLock as unknown as { _loggedPositionalDeprecation: boolean })._loggedPositionalDeprecation = false;
  });

  afterEach(async () => {
    await registry.stop();
  });

  it('accepts the new config-object form { registry, localNodeId, ...config }', async () => {
    const lock = new DistributedLock({
      registry,
      localNodeId: 'node-A',
      defaultTtlMs: 1_000,
      acquireTimeoutMs: 250,
      retryIntervalMs: 50,
    });
    const handle = await lock.tryAcquire('lock-1');
    expect(handle).not.toBeNull();
    expect(handle!.lockId).toBe('lock-1');
    expect(handle!.nodeId).toBe('node-A');
    expect(handle!.expiresAt - handle!.acquiredAt).toBe(1_000);
  });

  it('still accepts the legacy positional form (registry, localNodeId, config?)', async () => {
    const warnSpy = jest.spyOn(defaultLogger, 'warn').mockImplementation(() => {});
    try {
      const lock = new DistributedLock(registry, 'node-A', { defaultTtlMs: 1_000 });
      const handle = await lock.tryAcquire('lock-2');
      expect(handle).not.toBeNull();
      expect(handle!.nodeId).toBe('node-A');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('legacy positional form logs [DEPRECATED v0.3.6] once per process', () => {
    const warnSpy = jest.spyOn(defaultLogger, 'warn').mockImplementation(() => {});
    try {
      // Reset the class-level flag so this construction triggers the warning.
      (DistributedLock as unknown as { _loggedPositionalDeprecation: boolean })._loggedPositionalDeprecation = false;
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const lock1 = new DistributedLock(registry, 'node-A');
      // Second positional construction must NOT re-warn.
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const lock2 = new DistributedLock(registry, 'node-A');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0][0])).toMatch(/\[DEPRECATED v0\.3\.6\]/);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('config-object form does NOT log the deprecation warning', () => {
    const warnSpy = jest.spyOn(defaultLogger, 'warn').mockImplementation(() => {});
    try {
      (DistributedLock as unknown as { _loggedPositionalDeprecation: boolean })._loggedPositionalDeprecation = false;
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const lock = new DistributedLock({ registry, localNodeId: 'node-A' });
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('throws when positional form is used with a missing localNodeId', () => {
    const warnSpy = jest.spyOn(defaultLogger, 'warn').mockImplementation(() => {});
    try {
      // Cast through unknown so TS doesn't reject the malformed call shape.
      expect(() =>
        new (DistributedLock as unknown as new (...args: unknown[]) => DistributedLock)(
          registry,
        ),
      ).toThrow(/localNodeId/);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('DistributedLock — LifecycleAware (M1)', () => {
  let registry: EntityRegistry;

  beforeEach(async () => {
    registry = EntityRegistryFactory.createMemory('node-B', { enableTestMode: true });
    await registry.start();
  });

  afterEach(async () => {
    await registry.stop();
  });

  it('declares start / stop / isStarted (structural LifecycleAware)', async () => {
    const lock = new DistributedLock({ registry, localNodeId: 'node-B' });
    const asLifecycle: LifecycleAware = lock;
    expect(typeof asLifecycle.start).toBe('function');
    expect(typeof asLifecycle.stop).toBe('function');
    expect(typeof asLifecycle.isStarted).toBe('function');
    expect(asLifecycle.isStarted()).toBe(false);
    await asLifecycle.start();
    expect(asLifecycle.isStarted()).toBe(true);
    await asLifecycle.stop();
    expect(asLifecycle.isStarted()).toBe(false);
  });

  it('start() is idempotent', async () => {
    const lock = new DistributedLock({ registry, localNodeId: 'node-B' });
    await lock.start();
    await lock.start();
    expect(lock.isStarted()).toBe(true);
  });

  it('stop() is idempotent and clears any held timers / handles', async () => {
    const lock = new DistributedLock({ registry, localNodeId: 'node-B', defaultTtlMs: 60_000 });
    await lock.start();
    const handle = await lock.tryAcquire('lock-Z');
    expect(handle).not.toBeNull();
    expect(lock.getHeldLocks().length).toBe(1);
    await lock.stop();
    await lock.stop(); // no-op
    expect(lock.isStarted()).toBe(false);
    expect(lock.getHeldLocks().length).toBe(0);
  });
});
