import { ScopedLock } from '../../../../src/cluster/ScopedLock';
import type { LockHandle } from '../../../../src/cluster/locks/DistributedLock';

function mockHandle(lockId: string): LockHandle {
  return { lockId, nodeId: 'node-1', acquiredAt: 0, expiresAt: 9999, fencingToken: 1n };
}

function makeMockLock() {
  return {
    tryAcquire: jest.fn(),
    acquire: jest.fn(),
    release: jest.fn(),
    getCurrentFencingToken: jest.fn(),
  };
}

describe('ScopedLock', () => {
  it('tryAcquire prefixes the lockId with the scope', async () => {
    const mock = makeMockLock();
    mock.tryAcquire.mockResolvedValue(mockHandle('orders:invoice-42'));
    const scoped = new ScopedLock('orders', mock as never);
    await scoped.tryAcquire('invoice-42');
    expect(mock.tryAcquire).toHaveBeenCalledWith('orders:invoice-42', undefined);
  });

  it('acquire prefixes the lockId with the scope', async () => {
    const mock = makeMockLock();
    mock.acquire.mockResolvedValue(mockHandle('payments:tx-7'));
    const scoped = new ScopedLock('payments', mock as never);
    await scoped.acquire('tx-7', { ttlMs: 5000 });
    expect(mock.acquire).toHaveBeenCalledWith('payments:tx-7', { ttlMs: 5000 });
  });

  it('release passes the handle through without modification', async () => {
    const mock = makeMockLock();
    mock.release.mockResolvedValue(undefined);
    const handle = mockHandle('orders:invoice-42');
    const scoped = new ScopedLock('orders', mock as never);
    await scoped.release(handle);
    expect(mock.release).toHaveBeenCalledWith(handle);
  });

  it('getCurrentFencingToken prefixes the lockId with the scope', () => {
    const mock = makeMockLock();
    mock.getCurrentFencingToken.mockReturnValue(7n);
    const scoped = new ScopedLock('inventory', mock as never);
    const token = scoped.getCurrentFencingToken('item-3');
    expect(mock.getCurrentFencingToken).toHaveBeenCalledWith('inventory:item-3');
    expect(token).toBe(7n);
  });

  it('two scopes with different prefixes produce distinct keys', async () => {
    const mock = makeMockLock();
    mock.tryAcquire.mockResolvedValue(null);
    const scopeA = new ScopedLock('domain-a', mock as never);
    const scopeB = new ScopedLock('domain-b', mock as never);
    await scopeA.tryAcquire('lock-1');
    await scopeB.tryAcquire('lock-1');
    const calls = mock.tryAcquire.mock.calls.map((c: unknown[]) => c[0]);
    expect(calls[0]).toBe('domain-a:lock-1');
    expect(calls[1]).toBe('domain-b:lock-1');
    expect(calls[0]).not.toBe(calls[1]);
  });
});
