import { CoordinationV1Api, KubeConfig, V1Lease, V1MicroTime } from '@kubernetes/client-node';
import * as http from 'node:http';
import * as os from 'node:os';

export interface LeaderElectionOptions {
  leaseName: string;
  namespace: string;
  holderIdentity?: string;
  leaseDurationSeconds?: number;
  retryPeriodMs?: number;
  onStartedLeading: () => Promise<void>;
  onStoppedLeading: () => void;
}

const DEFAULT_LEASE_DURATION = 15;
const DEFAULT_RETRY_PERIOD_MS = 2_000;

export class LeaderElector {
  private readonly api: CoordinationV1Api;
  private readonly opts: Required<LeaderElectionOptions>;
  private running = false;
  private isLeader = false;
  private renewTimer: NodeJS.Timeout | undefined;

  constructor(kc: KubeConfig, options: LeaderElectionOptions) {
    this.api = kc.makeApiClient(CoordinationV1Api);
    this.opts = {
      holderIdentity: `${os.hostname()}-${process.pid}`,
      leaseDurationSeconds: DEFAULT_LEASE_DURATION,
      retryPeriodMs: DEFAULT_RETRY_PERIOD_MS,
      ...options,
    };
  }

  async run(): Promise<void> {
    this.running = true;
    while (this.running) {
      const acquired = await this.tryAcquireOrRenew();
      if (acquired && !this.isLeader) {
        this.isLeader = true;
        this.scheduleRenew();
        this.opts.onStartedLeading().catch(() => {
          this.release();
        });
      } else if (!acquired && this.isLeader) {
        this.isLeader = false;
        this.clearRenew();
        this.opts.onStoppedLeading();
      }
      if (!acquired) {
        await sleep(this.opts.retryPeriodMs);
      }
    }
  }

  stop(): void {
    this.running = false;
    this.clearRenew();
    if (this.isLeader) {
      this.isLeader = false;
      this.opts.onStoppedLeading();
    }
  }

  private scheduleRenew(): void {
    const renewIntervalMs =
      Math.floor((this.opts.leaseDurationSeconds * 2) / 3) * 1_000;
    this.renewTimer = setInterval(async () => {
      const ok = await this.tryAcquireOrRenew();
      if (!ok) {
        this.clearRenew();
        this.isLeader = false;
        this.opts.onStoppedLeading();
      }
    }, renewIntervalMs);
    this.renewTimer.unref?.();
  }

  private clearRenew(): void {
    if (this.renewTimer !== undefined) {
      clearInterval(this.renewTimer);
      this.renewTimer = undefined;
    }
  }

  private async tryAcquireOrRenew(): Promise<boolean> {
    const { leaseName, namespace, holderIdentity, leaseDurationSeconds } = this.opts;
    const now = new Date();

    let existing: V1Lease | undefined;
    try {
      const { body } = (await this.api.readNamespacedLease(leaseName, namespace)) as {
        response: http.IncomingMessage;
        body: V1Lease;
      };
      existing = body;
    } catch (err: unknown) {
      if (!isNotFound(err)) return false;
    }

    if (!existing) {
      try {
        await this.api.createNamespacedLease(namespace, buildLease(
          leaseName, namespace, holderIdentity, leaseDurationSeconds, now,
        ));
        return true;
      } catch {
        return false;
      }
    }

    const holder = existing.spec?.holderIdentity;
    const renewTime = existing.spec?.renewTime as unknown as Date | undefined;
    const duration = existing.spec?.leaseDurationSeconds ?? leaseDurationSeconds;
    const expired =
      !renewTime ||
      now.getTime() - new Date(renewTime).getTime() > duration * 1_000;

    if (holder !== holderIdentity && !expired) return false;

    const transitions =
      holder !== holderIdentity
        ? (existing.spec?.leaseTransitions ?? 0) + 1
        : (existing.spec?.leaseTransitions ?? 0);

    try {
      await this.api.replaceNamespacedLease(leaseName, namespace, {
        ...existing,
        spec: {
          ...existing.spec,
          holderIdentity,
          leaseDurationSeconds,
          renewTime: now as unknown as V1MicroTime,
          acquireTime: holder !== holderIdentity
            ? (now as unknown as V1MicroTime)
            : (existing.spec?.acquireTime as unknown as V1MicroTime),
          leaseTransitions: transitions,
        },
      });
      return true;
    } catch {
      return false;
    }
  }

  private release(): void {
    this.clearRenew();
    this.isLeader = false;
    this.running = false;
    this.opts.onStoppedLeading();
  }
}

function buildLease(
  name: string,
  namespace: string,
  holderIdentity: string,
  leaseDurationSeconds: number,
  now: Date,
): V1Lease {
  return {
    apiVersion: 'coordination.k8s.io/v1',
    kind: 'Lease',
    metadata: { name, namespace },
    spec: {
      holderIdentity,
      leaseDurationSeconds,
      acquireTime: now as unknown as V1MicroTime,
      renewTime: now as unknown as V1MicroTime,
      leaseTransitions: 0,
    },
  };
}

function isNotFound(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'response' in err &&
    typeof (err as { response: { statusCode?: number } }).response?.statusCode === 'number' &&
    (err as { response: { statusCode: number } }).response.statusCode === 404
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
