import { EventEmitter } from 'events';
import { ResourceRouter } from './ResourceRouter';
import { PlacementStrategy, ResourceHandle } from './types';
import { LocalPlacement } from './PlacementStrategy';
import { LifecycleAware } from '../common/LifecycleAware';
import { MetricsRegistry } from '../monitoring/metrics/MetricsRegistry';
import { KeyedTimer } from '../common/KeyedTimer';

export interface AutoReclaimPolicyConfig {
  strategy?: PlacementStrategy;
  jitterMs?: number;
  maxClaimAttempts?: number;
  /**
   * Optional metrics registry. When provided, the policy emits:
   *   - `reclaim.attempt.count` — counter, on every reclaim attempt scheduled.
   *   - `reclaim.success.count` — counter, on `reclaim:succeeded`.
   *   - `reclaim.skip.count{reason}` — counter, on `reclaim:skipped`.
   *   - `reclaim.failure.count` — counter, on `reclaim:failed`.
   * Mirrors the optional-registry pattern from FailureDetector / ResourceRouter.
   */
  metrics?: MetricsRegistry;
  /**
   * Optional async hook invoked AFTER the registry claim succeeds but BEFORE
   * the `reclaim:succeeded` event fires. Use it to re-acquire any locks or
   * external state scoped to the reclaimed resource so that downstream
   * `reclaim:succeeded` listeners observe a fully-re-owned resource.
   *
   * Contract:
   * 1. **Ordering.** Awaited between `router.claim()` and `reclaim:succeeded`.
   *    Listeners only see "succeeded" after the hook resolves.
   * 2. **Throw semantics.** If the hook throws, the policy releases the
   *    just-claimed resource on the registry and treats this as a failed
   *    attempt. Behavior then matches a `claim()` failure: retry while
   *    `maxClaimAttempts` allows; on exhaustion emit `reclaim:failed` with
   *    the wrapped hook error. Prevents the silent-zombie state where the
   *    resource is owned-locally but no application listener was notified.
   * 3. **Async.** Returns `Promise<void>` and is awaited; synchronous-only
   *    semantics would force integrators into setImmediate gymnastics for
   *    real I/O (Redis, mediasoup teardown, ffmpeg SIGKILL, etc.).
   */
  onReclaim?: (resourceId: string, handle: ResourceHandle) => Promise<void>;
}

export class AutoReclaimPolicy extends EventEmitter implements LifecycleAware {
  private readonly router: ResourceRouter;
  private readonly strategy: PlacementStrategy;
  private readonly jitterMs: number;
  private readonly maxClaimAttempts: number;
  private readonly onReclaim?: (resourceId: string, handle: ResourceHandle) => Promise<void>;
  private readonly metrics: MetricsRegistry | null;
  private readonly timers = new KeyedTimer<string>();
  private started = false;

  private readonly _onOrphaned: (handle: ResourceHandle) => void;

  constructor(router: ResourceRouter, config?: AutoReclaimPolicyConfig) {
    super();
    this.router = router;
    this.strategy = config?.strategy ?? new LocalPlacement();
    this.jitterMs = config?.jitterMs ?? 500;
    this.maxClaimAttempts = config?.maxClaimAttempts ?? 1;
    this.onReclaim = config?.onReclaim;
    this.metrics = config?.metrics ?? null;

    this._onOrphaned = (handle: ResourceHandle) => this._handleOrphaned(handle);
  }

  isStarted(): boolean {
    return this.started;
  }

  start(): Promise<void> {
    if (this.started) return Promise.resolve();
    this.started = true;
    this.router.on('resource:orphaned', this._onOrphaned);
    return Promise.resolve();
  }

  stop(): Promise<void> {
    if (!this.started) return Promise.resolve();
    this.started = false;
    this.router.off('resource:orphaned', this._onOrphaned);
    this.timers.cancelAll();
    return Promise.resolve();
  }

  private _handleOrphaned(handle: ResourceHandle): void {
    const { resourceId } = handle;
    const candidates = this.router.getAliveNodeIds();
    const selected = this.strategy.selectNode(resourceId, this.router.nodeId, candidates);

    if (selected !== this.router.nodeId) {
      this.emit('reclaim:skipped', resourceId, 'strategy-chose-other');
      this.metrics?.counter('reclaim.skip.count', { reason: 'strategy-chose-other' }).inc();
      return;
    }

    this.emit('reclaim:attempted', resourceId);
    this.metrics?.counter('reclaim.attempt.count').inc();

    const delay = Math.random() * this.jitterMs;
    this.timers.schedule(resourceId, delay, async () => {
      await this._attemptClaim(resourceId, handle, this.maxClaimAttempts);
    });
  }

  private async _attemptClaim(
    resourceId: string,
    handle: ResourceHandle,
    attemptsRemaining: number
  ): Promise<void> {
    const target = await this.router.route(resourceId);
    const alreadyClaimed =
      target !== null &&
      (target.isLocal || this.router.getAliveNodeIds().includes(target.nodeId));
    if (alreadyClaimed) {
      this.emit('reclaim:skipped', resourceId, 'already-claimed');
      this.metrics?.counter('reclaim.skip.count', { reason: 'already-claimed' }).inc();
      return;
    }

    await this.router.applyRemoteUpdate({
      entityId: resourceId,
      ownerNodeId: handle.ownerNodeId,
      version: handle.version + 1,
      timestamp: Date.now(),
      operation: 'DELETE',
      metadata: {},
    });

    let newHandle: ResourceHandle;
    try {
      newHandle = await this.router.claim(resourceId);
    } catch (err: unknown) {
      if (attemptsRemaining > 1) {
        await this._attemptClaim(resourceId, handle, attemptsRemaining - 1);
      } else {
        this.emit('reclaim:failed', resourceId, err instanceof Error ? err : new Error(String(err)));
        this.metrics?.counter('reclaim.failure.count').inc();
      }
      return;
    }

    if (this.onReclaim !== undefined) {
      try {
        await this.onReclaim(resourceId, newHandle);
      } catch (hookErr: unknown) {
        // Roll back: release the just-claimed resource so we don't leave it
        // owned-locally with no application listener notified. Then treat
        // this attempt as failed and let the retry budget decide.
        await this.router.release(resourceId).catch((_err: unknown) => {
          // Best-effort: rollback release after reclaim hook failure —
          // original hookErr is the load-bearing error.
        });
        const wrapped = hookErr instanceof Error ? hookErr : new Error(String(hookErr));
        if (attemptsRemaining > 1) {
          await this._attemptClaim(resourceId, handle, attemptsRemaining - 1);
        } else {
          this.emit('reclaim:failed', resourceId, wrapped);
          this.metrics?.counter('reclaim.failure.count').inc();
        }
        return;
      }
    }

    this.emit('reclaim:succeeded', newHandle);
    this.metrics?.counter('reclaim.success.count').inc();
  }
}
