// Manager — orchestrates controllers, leader election, and graceful shutdown.
//
// Mirrors the controller-runtime Manager pattern:
//   1. Holds the ObjectApplier (K8s client abstraction).
//   2. Registers Controller instances.
//   3. Optionally gates reconciliation behind a leader election Lease.
//   4. Handles SIGTERM/SIGINT → drains all controllers.
//
// Usage:
//   const mgr = new Manager({ applier, namespace: 'dcore-system' });
//   mgr.add(new WorkloadController({ name: 'workload', applier }));
//   mgr.add(new ApplicationController({ name: 'application', applier }));
//   await mgr.start();  // blocks until shutdown signal

import type { ObjectApplier } from '../workload/types';
import type { Controller } from './Controller';

const LEASE_API_VERSION = 'coordination.k8s.io/v1';
const LEADER_LEASE_NAME = 'dcore-operator-leader';
const LEASE_DURATION_SECONDS = 15;
const RENEW_INTERVAL_MS = 10_000;   // renew at 2/3 of leaseDurationSeconds
const ACQUIRE_RETRY_MS = 5_000;

export interface ManagerOptions {
  applier: ObjectApplier;
  /** Namespace where the leader Lease lives. Default: 'dcore-system'. */
  namespace?: string;
  /** Identity for this instance in the Lease holder field. Defaults to hostname+pid. */
  identity?: string;
  /** When false, skip leader election and always act as leader. Default: true. */
  leaderElection?: boolean;
}

export class Manager {
  private readonly applier: ObjectApplier;
  private readonly namespace: string;
  private readonly identity: string;
  private readonly leaderElection: boolean;

  private readonly controllers: Controller[] = [];
  private isLeader = false;
  private leadershipCallbacks: Array<() => void> = [];
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private acquireTimer: ReturnType<typeof setTimeout> | null = null;
  private stopping = false;

  constructor(opts: ManagerOptions) {
    this.applier = opts.applier;
    this.namespace = opts.namespace ?? 'dcore-system';
    this.identity = opts.identity ?? `${require('node:os').hostname()}-${process.pid}`;
    this.leaderElection = opts.leaderElection ?? true;
  }

  /** Register a controller. Must be called before start(). */
  add(controller: Controller): void {
    this.controllers.push(controller);
  }

  /** Register a callback invoked once this instance becomes leader. */
  onLeader(fn: () => void): void {
    this.leadershipCallbacks.push(fn);
    if (this.isLeader) fn();
  }

  /**
   * Start the Manager:
   *   - Installs SIGTERM/SIGINT handlers.
   *   - Starts leader election (if enabled) or starts controllers immediately.
   *   - Returns a Promise that resolves when shutdown completes.
   */
  async start(): Promise<void> {
    process.once('SIGTERM', () => void this.stop('SIGTERM'));
    process.once('SIGINT', () => void this.stop('SIGINT'));

    if (this.leaderElection) {
      await this.runLeaderElection();
    } else {
      this.becomeLeader();
    }

    // Block until stopped.
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (this.stopping) {
          clearInterval(check);
          resolve();
        }
      }, 500);
    });
  }

  /** Gracefully stop all controllers and release the leader lease. */
  async stop(reason = 'manual'): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;

    if (this.renewTimer) { clearInterval(this.renewTimer); this.renewTimer = null; }
    if (this.acquireTimer) { clearTimeout(this.acquireTimer); this.acquireTimer = null; }

    for (const ctrl of this.controllers) {
      ctrl.stop();
    }

    if (this.isLeader && this.leaderElection) {
      await this.releaseLease().catch(() => undefined);
    }

    console.log(`[Manager] stopped (reason=${reason})`);
  }

  // ── leader election ───────────────────────────────────────────────────────

  private async runLeaderElection(): Promise<void> {
    await this.tryAcquire();
  }

  private async tryAcquire(): Promise<void> {
    if (this.stopping) return;
    try {
      const now = new Date();
      const renewTime = now.toISOString();
      const acquireTime = renewTime;

      const existing = await this.applier.get(
        LEASE_API_VERSION, 'Lease', this.namespace, LEADER_LEASE_NAME,
      ) as LeaseObject | null;

      if (!existing) {
        // Create new Lease.
        await this.applier.apply(this.buildLease(acquireTime, renewTime, 0));
        this.becomeLeader();
        return;
      }

      const spec = existing.spec ?? {};
      const expiry = this.leaseExpiry(spec);

      if (spec.holderIdentity === this.identity || now >= expiry) {
        // We hold or the lease expired — take it.
        const g = (existing.metadata?.generation ?? 0) + 1;
        await this.applier.apply(this.buildLease(spec.acquireTime ?? acquireTime, renewTime, g));
        this.becomeLeader();
        return;
      }

      // Another instance holds; retry after half the remaining TTL.
      const waitMs = Math.max(ACQUIRE_RETRY_MS, (expiry.getTime() - now.getTime()) / 2);
      this.acquireTimer = setTimeout(() => void this.tryAcquire(), waitMs);
    } catch {
      this.acquireTimer = setTimeout(() => void this.tryAcquire(), ACQUIRE_RETRY_MS);
    }
  }

  private becomeLeader(): void {
    if (this.isLeader) return;
    this.isLeader = true;
    console.log(`[Manager] leader acquired (identity=${this.identity})`);

    // Start controllers.
    for (const ctrl of this.controllers) {
      ctrl.start();
    }

    // Invoke on-leader callbacks.
    for (const fn of this.leadershipCallbacks) {
      fn();
    }

    // Start renewal loop.
    this.renewTimer = setInterval(() => void this.renewLease(), RENEW_INTERVAL_MS);
  }

  private async renewLease(): Promise<void> {
    if (!this.isLeader || this.stopping) return;
    try {
      const renewTime = new Date().toISOString();
      await this.applier.apply(this.buildLease(undefined, renewTime, undefined));
    } catch {
      // Renewal failed — relinquish and try to re-acquire.
      this.isLeader = false;
      if (this.renewTimer) { clearInterval(this.renewTimer); this.renewTimer = null; }
      for (const ctrl of this.controllers) ctrl.stop();
      this.acquireTimer = setTimeout(() => void this.tryAcquire(), ACQUIRE_RETRY_MS);
    }
  }

  private async releaseLease(): Promise<void> {
    try {
      await this.applier.apply({
        apiVersion: LEASE_API_VERSION,
        kind: 'Lease',
        metadata: { name: LEADER_LEASE_NAME, namespace: this.namespace },
        spec: {
          holderIdentity: '',
          leaseDurationSeconds: LEASE_DURATION_SECONDS,
          renewTime: new Date().toISOString(),
        },
      } as LeaseObject);
    } catch { /* best-effort */ }
  }

  private buildLease(acquireTime: string | undefined, renewTime: string, generation: number | undefined): LeaseObject {
    return {
      apiVersion: LEASE_API_VERSION,
      kind: 'Lease',
      metadata: {
        name: LEADER_LEASE_NAME,
        namespace: this.namespace,
        ...(generation !== undefined ? { generation } : {}),
      },
      spec: {
        holderIdentity: this.identity,
        leaseDurationSeconds: LEASE_DURATION_SECONDS,
        acquireTime: acquireTime ?? renewTime,
        renewTime,
      },
    };
  }

  private leaseExpiry(spec: LeaseSpec): Date {
    const renewed = new Date(spec.renewTime ?? 0);
    return new Date(renewed.getTime() + (spec.leaseDurationSeconds ?? LEASE_DURATION_SECONDS) * 1000);
  }
}

// ── internal types ────────────────────────────────────────────────────────────

interface LeaseSpec {
  holderIdentity?: string;
  leaseDurationSeconds?: number;
  acquireTime?: string;
  renewTime?: string;
}

interface LeaseObject {
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace: string; generation?: number };
  spec?: LeaseSpec;
}
