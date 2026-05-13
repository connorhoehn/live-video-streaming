/**
 * Unit tests for the DistributedLock sync-adapter canary timer.
 *
 * When a DistributedLock is started with a registry that implements
 * `hasSyncAdapter()` but no sync adapter has applied a remote update within
 * 5 seconds, the lock should emit a warning via `defaultLogger.warn`.
 */

import { EntityRegistryFactory } from '../../../../src/cluster/entity/EntityRegistryFactory';
import { EntityRegistry } from '../../../../src/cluster/entity/types';
import { DistributedLock } from '../../../../src/cluster/locks/DistributedLock';
import { defaultLogger } from '../../../../src/common/logger';

describe('DistributedLock — sync-adapter canary', () => {
  let registry: EntityRegistry;
  let warnSpy: jest.SpyInstance;

  beforeEach(async () => {
    jest.useFakeTimers();
    registry = EntityRegistryFactory.createMemory('node-A', { enableTestMode: true });
    await registry.start();
    warnSpy = jest.spyOn(defaultLogger, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    warnSpy.mockRestore();
    await registry.stop();
    jest.useRealTimers();
  });

  it('warns after 5s when no sync adapter has applied a remote update', async () => {
    const lock = new DistributedLock({ registry, localNodeId: 'node-A' });
    await lock.start();

    // Before 5s — no warning yet
    jest.advanceTimersByTime(4999);
    expect(warnSpy).not.toHaveBeenCalled();

    // At 5s — warning fires
    jest.advanceTimersByTime(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0][0])).toMatch(
      /No EntityRegistrySyncAdapter detected/,
    );

    await lock.stop();
  });

  it('does NOT warn if a sync adapter has applied a remote update before 5s', async () => {
    const lock = new DistributedLock({ registry, localNodeId: 'node-A' });
    await lock.start();

    // Simulate a remote update arriving at 2s
    jest.advanceTimersByTime(2000);
    await registry.applyRemoteUpdate({
      entityId: 'remote-entity',
      ownerNodeId: 'node-B',
      version: 1,
      timestamp: Date.now(),
      operation: 'CREATE',
      metadata: {},
    });

    // Advance past the 5s mark
    jest.advanceTimersByTime(3000);
    expect(warnSpy).not.toHaveBeenCalled();

    await lock.stop();
  });

  it('does NOT warn if the lock is stopped before the 5s canary fires', async () => {
    const lock = new DistributedLock({ registry, localNodeId: 'node-A' });
    await lock.start();

    // Stop before the canary fires
    jest.advanceTimersByTime(3000);
    await lock.stop();

    // Advance well past 5s
    jest.advanceTimersByTime(10_000);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('does NOT warn if the registry does not implement hasSyncAdapter (custom registry)', async () => {
    // Create a minimal custom registry that does not have hasSyncAdapter
    const customRegistry: EntityRegistry = {
      proposeEntity: jest.fn(),
      getEntityHost: jest.fn().mockReturnValue(null),
      getEntity: jest.fn().mockReturnValue(null),
      releaseEntity: jest.fn(),
      updateEntity: jest.fn(),
      transferEntity: jest.fn(),
      getLocalEntities: jest.fn().mockReturnValue([]),
      getAllKnownEntities: jest.fn().mockReturnValue([]),
      getEntitiesByNode: jest.fn().mockReturnValue([]),
      getEntitiesByPrefix: jest.fn().mockReturnValue([]),
      applyRemoteUpdate: jest.fn().mockResolvedValue(true),
      getUpdatesAfter: jest.fn().mockReturnValue([]),
      exportSnapshot: jest.fn().mockReturnValue({ timestamp: 0, version: 0, entities: {}, nodeId: '' }),
      importSnapshot: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
      on: jest.fn(),
      off: jest.fn(),
      // Deliberately omitting hasSyncAdapter
    };

    const lock = new DistributedLock({ registry: customRegistry, localNodeId: 'node-A' });
    await lock.start();

    // Advance well past 5s
    jest.advanceTimersByTime(10_000);
    expect(warnSpy).not.toHaveBeenCalled();

    await lock.stop();
  });

  it('clears the canary timer on stop() so it does not leak', async () => {
    const lock = new DistributedLock({ registry, localNodeId: 'node-A' });
    await lock.start();

    // Access the private field to verify it was set
    const timerBefore = (lock as unknown as { _canaryTimer: NodeJS.Timeout | null })._canaryTimer;
    expect(timerBefore).not.toBeNull();

    await lock.stop();

    const timerAfter = (lock as unknown as { _canaryTimer: NodeJS.Timeout | null })._canaryTimer;
    expect(timerAfter).toBeNull();
  });
});
