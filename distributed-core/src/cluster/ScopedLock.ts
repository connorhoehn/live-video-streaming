/**
 * ScopedLock — thin proxy around {@link DistributedLock} that prefixes every
 * lockId with a domain string. Enables multiple logical domains to share a
 * single lock instance without ID collisions.
 *
 * Created via {@link ClusterScope} and returned by `scope.lock`.
 */

import { DistributedLock } from './locks/DistributedLock';
import type { LockHandle } from './locks/DistributedLock';

export class ScopedLock {
  constructor(
    private readonly prefix: string,
    private readonly lock: DistributedLock,
  ) {}

  async tryAcquire(lockId: string, options?: { ttlMs?: number }): Promise<LockHandle | null> {
    return this.lock.tryAcquire(this.scoped(lockId), options);
  }

  async acquire(lockId: string, options?: { ttlMs?: number }): Promise<LockHandle> {
    return this.lock.acquire(this.scoped(lockId), options);
  }

  async release(handle: LockHandle): Promise<void> {
    return this.lock.release(handle);
  }

  getCurrentFencingToken(lockId: string): bigint {
    return this.lock.getCurrentFencingToken(this.scoped(lockId));
  }

  private scoped(id: string): string {
    return `${this.prefix}:${id}`;
  }
}
