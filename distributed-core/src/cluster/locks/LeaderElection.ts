import { EventEmitter } from 'events';
import { DistributedLock, LockHandle } from './DistributedLock';
import { LifecycleAware } from '../../common/LifecycleAware';

export interface LeaderElectionConfig {
  leaseDurationMs?: number;
  renewIntervalMs?: number;
}

const DEFAULT_LEASE_DURATION_MS = 15_000;
const DEFAULT_RENEW_INTERVAL_MS = 5_000;

export class LeaderElection extends EventEmitter implements LifecycleAware {
  private readonly groupId: string;
  private readonly nodeId: string;
  private readonly lock: DistributedLock;
  private readonly config: Required<LeaderElectionConfig>;
  private currentHandle: LockHandle | null = null;
  private renewTimer: NodeJS.Timeout | null = null;
  private isRunning = false;

  constructor(groupId: string, nodeId: string, lock: DistributedLock, config?: LeaderElectionConfig) {
    super();
    this.groupId = groupId;
    this.nodeId = nodeId;
    this.lock = lock;
    this.config = {
      leaseDurationMs: config?.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS,
      renewIntervalMs: config?.renewIntervalMs ?? DEFAULT_RENEW_INTERVAL_MS,
    };
  }

  isStarted(): boolean {
    return this.isRunning;
  }

  async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    await this._cycle();
    this.renewTimer = setInterval(() => this._cycle(), this.config.renewIntervalMs);
    (this.renewTimer as NodeJS.Timeout).unref?.();
  }

  async stop(): Promise<void> {
    if (!this.isRunning) return;
    this.isRunning = false;
    if (this.renewTimer !== null) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
    if (this.currentHandle !== null) {
      const handle = this.currentHandle;
      this.currentHandle = null;
      await this.lock.release(handle);
      this.emit('deposed');
      this.emit('leader-changed', null);
    }
  }

  isLeader(): boolean {
    return this.currentHandle !== null;
  }

  getLeaderId(): string | null {
    return this.isLeader() ? this.nodeId : null;
  }

  /**
   * Returns the currently-held `LockHandle`, or `null` if not leader.
   * Exposed so wrappers (e.g. `ClusterLeaderElection`) can read the fencing
   * token / epoch without duplicating renewal logic.
   */
  getCurrentHandle(): LockHandle | null {
    return this.currentHandle;
  }

  /**
   * Returns the fencing token of the currently-held lease, treating it as
   * the leader's epoch. Throws if not leader.
   */
  currentEpoch(): bigint {
    if (this.currentHandle === null) {
      throw new Error(`Not leader for group "${this.groupId}"`);
    }
    return this.currentHandle.fencingToken;
  }

  /**
   * Underlying lock instance — exposed so wrappers can read the registry's
   * authoritative fencing token after a guarded operation completes.
   */
  getLock(): DistributedLock {
    return this.lock;
  }

  /**
   * Group identifier — exposed for diagnostic / error-message use by wrappers.
   */
  getGroupId(): string {
    return this.groupId;
  }

  private async _cycle(): Promise<void> {
    if (!this.isRunning) {
      return;
    }
    if (this.currentHandle !== null) {
      const handleBeforeExtend = this.currentHandle;
      try {
        const extended = await this.lock.extend(handleBeforeExtend, this.config.leaseDurationMs);
        // Re-check after the await: stop() may have run while extend() was in flight.
        // If so, release the freshly-extended handle (best-effort) and bail.
        if (!this.isRunning) {
          try {
            await this.lock.release(extended);
          } catch {
            // best-effort — swallow release errors during stop race
          }
          return;
        }
        this.currentHandle = extended;
      } catch {
        // If we already stopped, leave currentHandle as it was cleared by stop().
        if (!this.isRunning) {
          return;
        }
        this.currentHandle = null;
        this.emit('deposed');
        this.emit('leader-changed', null);
      }
    } else {
      const handle = await this.lock.tryAcquire(`election:${this.groupId}`, {
        ttlMs: this.config.leaseDurationMs,
      });
      // Re-check after the await: stop() may have flipped isRunning while
      // tryAcquire was in flight. If so, release the handle (best-effort) and
      // do NOT emit 'elected' — otherwise a stopped node would "become leader"
      // and leak its fencing token.
      if (!this.isRunning) {
        if (handle !== null) {
          try {
            await this.lock.release(handle);
          } catch {
            // best-effort — swallow release errors during stop race
          }
        }
        return;
      }
      if (handle !== null) {
        this.currentHandle = handle;
        this.emit('elected');
        this.emit('leader-changed', this.nodeId);
      }
    }
  }
}
