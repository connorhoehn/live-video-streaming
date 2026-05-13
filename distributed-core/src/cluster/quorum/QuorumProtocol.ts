/**
 * B2 — Dynamo-style quorum read/write protocol.
 *
 * The coordinator picks the partition's RF replicas (owner + replicas),
 * fires the caller-supplied `replicaOp` against all of them in parallel,
 * waits for the consistency-derived ack threshold, aggregates the wins
 * via a caller-supplied `ResponseAggregator`, and stashes hints for any
 * replica that fails to ack via the existing `HintedHandoffQueue`.
 *
 * Scope notes (per the B2 brief):
 *   - Read-repair logic is the consumer's `ResponseAggregator` — the
 *     protocol does not inspect or rewrite responses.
 *   - Vector-clock conflict resolution is also out of scope.
 *   - The handoff substrate is the existing `HintedHandoffQueue`; this
 *     protocol does NOT roll its own queue.
 *   - `partition.replicas` (plus `owner`) is authoritative for replica
 *     selection. The protocol does not consult gossip or membership.
 */

import type { Partition, NodeId } from '../partition';
import {
  type ConsistencyLevel,
  type ConsistencyAware,
  UnsupportedConsistencyError,
  computeZoneAwareThreshold,
} from '../consistency';
import type { ZoneTopology } from '../topology/ZoneTopology';
import type { HintedHandoffQueue } from '../../messaging/handoff/HintedHandoffQueue';
import type { MetricsRegistry } from '../../monitoring/metrics/MetricsRegistry';
import {
  type ReplicaOp,
  type ResponseAggregator,
  QuorumNotReachedError,
} from './types';

const PROTOCOL_NAME = 'QuorumProtocol';

export interface QuorumProtocolOptions<TReq, TResp> {
  /** Per-replica RPC. */
  replicaOp: ReplicaOp<TReq, TResp>;
  /** Aggregator combines replica responses into a single result. */
  aggregator: ResponseAggregator<TResp>;
  /** Hinted handoff for unavailable replicas. */
  handoff: HintedHandoffQueue;
  /** Local node id (used as the hint's source identifier in metrics). */
  localNodeId: NodeId;
  /** Optional metrics. */
  metrics?: MetricsRegistry;
  /**
   * Caller-supplied serializer for hint payloads. The handoff queue stores
   * `Buffer | string`; consumers know how to encode their own request type.
   * Default: `JSON.stringify`. Throwing here aborts the hint enqueue (the
   * failure is logged via the `quorum.handoff.errors` counter).
   */
  serializeHint?: (req: TReq) => Buffer | string;
  /**
   * Zone topology for zone-aware consistency levels (`'LOCAL_QUORUM'` /
   * `'EACH_QUORUM'`). Both `zoneTopology` and `localZone` MUST be
   * supplied together; if either is missing, the protocol rejects
   * zone-aware levels with {@link UnsupportedConsistencyError}.
   *
   * Single-AZ deployments can omit both — `'ONE'` / `'QUORUM'` / `'ALL'`
   * keep working unchanged.
   */
  zoneTopology?: ZoneTopology;
  /**
   * Caller's local zone for `'LOCAL_QUORUM'`. Required alongside
   * `zoneTopology` for any zone-aware level. See {@link zoneTopology}.
   */
  localZone?: string;
}

/**
 * Internal: per-target dispatch state. Tracks whether this replica has
 * resolved (with a value or an error) so we know whether to enqueue a
 * hint when the call is finalized.
 */
interface ReplicaCall<TResp> {
  readonly replica: NodeId;
  readonly promise: Promise<TResp>;
  resolved: boolean;
  failed: boolean;
}

export class QuorumProtocol<TReq, TResp> implements ConsistencyAware {
  /**
   * Levels this protocol accepts. Widened to include the zone-aware
   * variants (`'LOCAL_QUORUM'` / `'EACH_QUORUM'`) when the protocol was
   * constructed with both `zoneTopology` and `localZone`.
   *
   * `'LINEAR'` is never advertised — that path is Raft-only.
   */
  readonly supportedLevels: readonly ConsistencyLevel[];

  private readonly replicaOp: ReplicaOp<TReq, TResp>;
  private readonly aggregator: ResponseAggregator<TResp>;
  private readonly handoff: HintedHandoffQueue;
  private readonly localNodeId: NodeId;
  private readonly metrics?: MetricsRegistry;
  private readonly serializeHint: (req: TReq) => Buffer | string;
  private readonly zoneTopology?: ZoneTopology;
  private readonly localZone?: string;

  constructor(opts: QuorumProtocolOptions<TReq, TResp>) {
    this.replicaOp = opts.replicaOp;
    this.aggregator = opts.aggregator;
    this.handoff = opts.handoff;
    this.localNodeId = opts.localNodeId;
    this.metrics = opts.metrics;
    this.serializeHint =
      opts.serializeHint ?? ((req: TReq) => JSON.stringify(req));
    this.zoneTopology = opts.zoneTopology;
    this.localZone = opts.localZone;

    // Zone-aware levels require BOTH zoneTopology and localZone. If
    // either is missing, advertise only the base set so callers can
    // introspect the supported levels statically.
    const zoneAware =
      this.zoneTopology !== undefined && this.localZone !== undefined;
    this.supportedLevels = zoneAware
      ? (['ONE', 'QUORUM', 'ALL', 'LOCAL_QUORUM', 'EACH_QUORUM'] as const)
      : (['ONE', 'QUORUM', 'ALL'] as const);
  }

  /**
   * Execute an op against a partition with the requested consistency.
   * Throws `UnsupportedConsistencyError` for `'LINEAR'` (and any partition
   * whose replication policy isn't `'quorum'`).
   * Throws `QuorumNotReachedError` if fewer than the required acks
   * arrive within `timeoutMs`.
   *
   * After the threshold is reached, the protocol returns the aggregated
   * response immediately. Outstanding replicas continue in the background;
   * any that subsequently fail get a hint enqueued for retry. Late
   * successes do NOT cause re-aggregation — first aggregation wins.
   */
  async execute(
    partition: Partition<unknown>,
    req: TReq,
    consistency: ConsistencyLevel,
    timeoutMs: number,
  ): Promise<TResp> {
    const start = nowMs();

    if (partition.replicationPolicy.kind !== 'quorum') {
      this.recordError(consistency, 'unsupported_policy');
      throw new UnsupportedConsistencyError(consistency, PROTOCOL_NAME);
    }
    if (consistency === 'LINEAR') {
      this.recordError(consistency, 'unsupported_consistency');
      throw new UnsupportedConsistencyError(consistency, PROTOCOL_NAME);
    }

    // Resolve dispatch targets + threshold semantics. For zone-aware
    // levels this delegates to `computeZoneAwareThreshold`; for the base
    // levels we keep the original `[owner, ...replicas]` fan-out.
    const plan = this.resolveExecutionPlan(partition, consistency);
    const targets = plan.targets;
    const rf = targets.length;
    const requiredAcks = plan.requiredAcks;
    const perZoneAcks = plan.perZoneAcks;
    const zoneOf = plan.zoneOf;

    this.recordExecuteTotal(consistency);

    const ac = new AbortController();
    // Track per-replica status so the timeout/finalize step can decide
    // who needs a hint enqueued.
    const calls: ReplicaCall<TResp>[] = targets.map((replica) => {
      const call: ReplicaCall<TResp> = {
        replica,
        resolved: false,
        failed: false,
        // Promise is filled in next.
        promise: undefined as unknown as Promise<TResp>,
      };
      // Dispatch and instrument.
      const p = (async (): Promise<TResp> => {
        try {
          const r = await this.replicaOp(replica, req, ac.signal);
          call.resolved = true;
          return r;
        } catch (err: unknown) {
          call.failed = true;
          throw err;
        }
      })();
      // Swallow unhandled rejections on the background path — finalize()
      // attaches its own handler. Without this, late rejections after
      // the threshold has been met would surface as
      // "unhandledPromiseRejection".
      p.catch((_err: unknown) => {
        // Swallowed: handled in finalize() — this catch only prevents
        // unhandledPromiseRejection for late-arriving failures.
      });
      (call as { promise: Promise<TResp> }).promise = p;
      return call;
    });

    const responses: TResp[] = [];
    let received = 0;
    let failures = 0;

    // For EACH_QUORUM, track per-zone success + remaining-possible acks
    // so the threshold check is "every zone has hit its quota," and the
    // early-fail check accounts for in-zone failures.
    const zoneReceived: Map<string, number> = new Map();
    // Remaining outstanding (unsettled) calls per zone — decremented on
    // both success and failure. Used to detect "this zone can no longer
    // reach its quota" and bail before timeout.
    const zoneRemaining: Map<string, number> = new Map();
    if (perZoneAcks && zoneOf) {
      for (const t of targets) {
        const z = zoneOf(t);
        if (z === null) continue;
        zoneRemaining.set(z, (zoneRemaining.get(z) ?? 0) + 1);
      }
    }

    const eachZoneSatisfied = (): boolean => {
      if (!perZoneAcks) return false;
      for (const [zone, need] of perZoneAcks) {
        if ((zoneReceived.get(zone) ?? 0) < need) return false;
      }
      return true;
    };

    const eachZoneStillPossible = (): boolean => {
      if (!perZoneAcks) return true;
      for (const [zone, need] of perZoneAcks) {
        const got = zoneReceived.get(zone) ?? 0;
        if (got >= need) continue;
        const stillOut = zoneRemaining.get(zone) ?? 0;
        if (got + stillOut < need) return false;
      }
      return true;
    };

    // Race the calls against `timeoutMs`. We resolve the moment we have
    // `requiredAcks` successes; otherwise once everyone has settled.
    const result = await new Promise<
      | { kind: 'ok'; response: TResp }
      | { kind: 'fail'; received: number }
    >((resolve) => {
      let done = false;
      const finishOk = (response: TResp): void => {
        if (done) return;
        done = true;
        resolve({ kind: 'ok', response });
      };
      const finishFail = (count: number): void => {
        if (done) return;
        done = true;
        resolve({ kind: 'fail', received: count });
      };

      const timer = setTimeout(() => {
        finishFail(received);
      }, timeoutMs);
      // Don't keep the event loop alive purely on this timer.
      (timer as { unref?: () => void }).unref?.();

      // EACH_QUORUM with no targets / zero required acks: finish
      // immediately with an empty aggregate. (Defensive — the protocol
      // layer rejects unreachable plans elsewhere.)
      if (targets.length === 0 && requiredAcks === 0) {
        clearTimeout(timer);
        try {
          const aggregated = this.aggregator.aggregate(responses);
          finishOk(aggregated);
        } catch (err: unknown) {
          this.recordError(consistency, 'aggregator_threw');
          done = true;
          resolve(Promise.reject(err) as never);
        }
        return;
      }

      for (const call of calls) {
        const z = zoneOf ? zoneOf(call.replica) : null;

        call.promise
          .then((value) => {
            if (done) return;
            responses.push(value);
            received++;
            if (z !== null) {
              zoneReceived.set(z, (zoneReceived.get(z) ?? 0) + 1);
              zoneRemaining.set(z, (zoneRemaining.get(z) ?? 1) - 1);
            }
            const flatHit = received >= requiredAcks;
            const zonesHit = perZoneAcks ? eachZoneSatisfied() : flatHit;
            if (zonesHit && flatHit) {
              clearTimeout(timer);
              try {
                const aggregated = this.aggregator.aggregate(responses);
                this.recordAcksReceived(consistency, received);
                finishOk(aggregated);
              } catch (err: unknown) {
                this.recordError(consistency, 'aggregator_threw');
                done = true;
                clearTimeout(timer);
                // Surface aggregator errors as the rejection reason.
                resolve(Promise.reject(err) as never);
              }
            }
          })
          .catch((_err: unknown) => {
            failures++;
            if (z !== null) {
              zoneRemaining.set(z, (zoneRemaining.get(z) ?? 1) - 1);
            }
            // If even with the rest succeeding we can't reach the
            // threshold, finish early as a fail. (Avoids waiting out the
            // full timeout on a known-doomed run.)
            const flatStillPossible = rf - failures >= requiredAcks;
            const zonesStillPossible = eachZoneStillPossible();
            if (!done && (!flatStillPossible || !zonesStillPossible)) {
              clearTimeout(timer);
              finishFail(received);
            }
          });
      }
    });

    // Finalize: cancel any in-flight, enqueue hints for failed replicas.
    // The hint enqueue is awaited so the caller can deterministically
    // assert handoff state in tests.
    ac.abort();

    // Wait briefly for all outstanding calls to settle so we can
    // accurately classify each replica as ack'd vs failed.
    await Promise.allSettled(calls.map((c) => c.promise));

    const failed = calls.filter((c) => c.failed);
    if (failed.length > 0) {
      await this.enqueueHints(
        failed.map((c) => c.replica),
        req,
      );
    }

    this.recordDuration(consistency, result.kind, nowMs() - start);

    if (result.kind === 'ok') {
      return result.response;
    }
    this.recordError(consistency, 'quorum_not_reached');
    throw new QuorumNotReachedError(requiredAcks, result.received);
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  /**
   * Resolve the dispatch plan for an execute() call. Encapsulates the
   * branch on consistency level:
   *
   *   - Base levels (`ONE` / `QUORUM` / `ALL`): targets = `[owner,
   *     ...replicas]`, threshold from {@link baseRequiredAcks}.
   *   - Zone-aware (`LOCAL_QUORUM` / `EACH_QUORUM`): delegates to
   *     `computeZoneAwareThreshold`. `zoneTopology` + `localZone` MUST
   *     have been supplied to the constructor; otherwise throws
   *     {@link UnsupportedConsistencyError}.
   */
  private resolveExecutionPlan(
    partition: Partition<unknown>,
    consistency: ConsistencyLevel,
  ): {
    targets: readonly NodeId[];
    requiredAcks: number;
    perZoneAcks?: ReadonlyMap<string, number>;
    zoneOf?: (n: NodeId) => string | null;
  } {
    if (consistency === 'LOCAL_QUORUM' || consistency === 'EACH_QUORUM') {
      if (this.zoneTopology === undefined || this.localZone === undefined) {
        this.recordError(consistency, 'unsupported_consistency');
        throw new UnsupportedConsistencyError(consistency, PROTOCOL_NAME);
      }
      const threshold = computeZoneAwareThreshold({
        partition,
        zoneTopology: this.zoneTopology,
        localZone: this.localZone,
        level: consistency,
      });
      const zt = this.zoneTopology;
      return {
        targets: threshold.targets,
        requiredAcks: threshold.requiredAcks,
        perZoneAcks: threshold.perZoneAcks,
        zoneOf: (n) => zt.getZoneFor(n),
      };
    }

    const targets: readonly NodeId[] = [
      partition.owner,
      ...partition.replicas,
    ];
    return {
      targets,
      requiredAcks: this.baseRequiredAcks(consistency, targets.length),
    };
  }

  /**
   * Compute required acks for a base (non-zone-aware) consistency over
   * RF replicas. RF is the size of `[owner, ...replicas]`. The numbers
   * exactly mirror the brief: ONE → 1, QUORUM → ⌈RF/2⌉ + 1 (strict
   * majority), ALL → RF.
   *
   * Note: the partition's `r`/`w` from `ReplicationPolicy` are NOT
   * consulted here. B2 doesn't know read vs write at this layer; the
   * protocol speaks `ConsistencyLevel`. Consumers that want fixed
   * R/W counts can pre-compute and pin a consistency level at the
   * call-site.
   */
  private baseRequiredAcks(
    consistency: ConsistencyLevel,
    rf: number,
  ): number {
    switch (consistency) {
      case 'ONE':
        return 1;
      case 'QUORUM':
        return Math.floor(rf / 2) + 1;
      case 'ALL':
        return rf;
      case 'LINEAR':
      case 'LOCAL_QUORUM':
      case 'EACH_QUORUM':
        // Caller already routed elsewhere — keep exhaustive switch happy.
        throw new UnsupportedConsistencyError(consistency, PROTOCOL_NAME);
      default: {
        const _exhaustive: never = consistency;
        throw new Error(`unreachable consistency level: ${_exhaustive}`);
      }
    }
  }

  private async enqueueHints(
    replicas: readonly NodeId[],
    req: TReq,
  ): Promise<void> {
    if (replicas.length === 0) return;
    let payload: Buffer | string;
    try {
      payload = this.serializeHint(req);
    } catch {
      this.recordHandoffError();
      return;
    }
    for (const replica of replicas) {
      try {
        await this.handoff.enqueue(replica, payload);
        this.recordHandoffEnqueued(replica);
      } catch {
        this.recordHandoffError();
      }
    }
  }

  // -- metrics helpers -----------------------------------------------------

  private recordExecuteTotal(consistency: ConsistencyLevel): void {
    this.metrics
      ?.counter('quorum.execute.total', { consistency })
      .inc();
  }

  private recordError(consistency: ConsistencyLevel, reason: string): void {
    this.metrics
      ?.counter('quorum.execute.errors', { consistency, reason })
      .inc();
  }

  private recordAcksReceived(
    consistency: ConsistencyLevel,
    count: number,
  ): void {
    this.metrics
      ?.gauge('quorum.acks.received', { consistency })
      .set(count);
  }

  private recordDuration(
    consistency: ConsistencyLevel,
    outcome: 'ok' | 'fail',
    ms: number,
  ): void {
    this.metrics
      ?.histogram('quorum.execute.duration', { consistency, outcome })
      .observe(ms);
  }

  private recordHandoffEnqueued(replica: NodeId): void {
    this.metrics
      ?.counter('quorum.handoff.enqueued', {
        from: this.localNodeId,
        to: replica,
      })
      .inc();
  }

  private recordHandoffError(): void {
    this.metrics?.counter('quorum.handoff.errors').inc();
  }
}

function nowMs(): number {
  // Wall-clock is fine here; metrics-only.
  return Date.now();
}
