/**
 * Standard queue + consumer-group metrics (T12 / library-expansion-3).
 *
 * Wires the prescribed `dc_queue_*` and `dc_consumer_group_*` metric
 * names + labels into a `MetricsRegistry`. Matches the convention
 * confirmed with the gateway team (handoff #4) that all distributed-
 * core metrics use the `dc_*` prefix — same shape as
 * `FailureDetector` / `Raft` / `PeerMessaging` already do.
 *
 * Library ships the *emitters*; consumers wire them into their own
 * queue / consumer-group state. Two thin wrapper classes:
 *
 *   - `QueueMetrics` — per-queue (one instance per logical queue).
 *     Tracks depth / inflight / failed / oldestPendingAgeMs gauges +
 *     enqueued / completed / failed counters. `recordFromQueueSummary`
 *     auto-populates from a T13 `QueueSummary`.
 *
 *   - `ConsumerGroupMetrics` — per-consumer-group. Tracks per-partition
 *     `lag` and `committed_offset` gauges + per-group `members` gauge
 *     and `rebalance_count_total` counter.
 *
 *     - `members` and `rebalance_count_total` are auto-populated by
 *       `InMemoryConsumerGroup` when the metrics are wired in (see
 *       T6d / hub#42).
 *     - `committed_offset` is auto-populated at member-join time by
 *       `InMemoryConsumerGroup`; for live tracking on every commit,
 *       wrap your `OffsetStore` in `MeteredOffsetStore` (T6 hardening
 *       F2 / hub#73).
 *     - `lag` is **caller-driven** — `endOfLog` lives on the queue, not
 *       on the consumer group, so the library cannot compute lag without
 *       a consumer hook. See `docs/patterns/job-queue.md` §"Optional:
 *       T6 ConsumerGroup" for the recipe.
 *
 * Cardinality contract (the open question flagged in the task): both
 * `queue` and `groupId` labels are caller-supplied. Each unique value
 * registers a fresh metric instance in the registry. The library does
 * NOT enforce a cap — consumers must not allocate metric instances per
 * request / per ad-hoc queue. Use bounded enums or a small set of
 * named queues.
 *
 * Per-partition lag is per-(groupId, partitionId): cardinality
 * multiplies. Documented intent — for clusters with many partitions,
 * consider whether per-partition lag is necessary (Kafka exposes it
 * because partitions are explicit topology; lower-cardinality designs
 * can roll up to per-group max-lag).
 *
 * Histograms vs gauges (open question): age-of-oldest is shipped as a
 * gauge (current value). Consumers wanting distribution can layer a
 * histogram on top by calling their registry's histogram() with their
 * own observations — library doesn't impose either choice.
 *
 * Metric type / shape:
 *
 *   dc_queue_depth{queue}                          — Gauge
 *   dc_queue_inflight{queue}                       — Gauge
 *   dc_queue_failed{queue}                         — Gauge
 *   dc_queue_oldest_pending_age_ms{queue}          — Gauge (-1 when empty)
 *   dc_queue_throughput_enqueued_total{queue}      — Counter
 *   dc_queue_throughput_completed_total{queue}     — Counter
 *   dc_queue_throughput_failed_total{queue}        — Counter
 *
 *   dc_consumer_group_lag{groupId, partitionId}            — Gauge
 *   dc_consumer_group_committed_offset{groupId, partitionId} — Gauge
 *   dc_consumer_group_members{groupId}                     — Gauge
 *   dc_consumer_group_rebalance_count_total{groupId}       — Counter
 */

import type { MetricsRegistry, Counter, Gauge } from '../../monitoring/metrics/MetricsRegistry';
import type { QueueSummary } from './Inspector';

// =============================================================================
// Metric name constants
// =============================================================================

/** Sentinel value for `dc_queue_oldest_pending_age_ms` when no pending. */
export const OLDEST_PENDING_AGE_NONE = -1;

const DC_QUEUE_DEPTH = 'dc_queue_depth';
const DC_QUEUE_INFLIGHT = 'dc_queue_inflight';
const DC_QUEUE_FAILED = 'dc_queue_failed';
const DC_QUEUE_OLDEST_PENDING_AGE_MS = 'dc_queue_oldest_pending_age_ms';
const DC_QUEUE_THROUGHPUT_ENQUEUED_TOTAL = 'dc_queue_throughput_enqueued_total';
const DC_QUEUE_THROUGHPUT_COMPLETED_TOTAL = 'dc_queue_throughput_completed_total';
const DC_QUEUE_THROUGHPUT_FAILED_TOTAL = 'dc_queue_throughput_failed_total';

const DC_CONSUMER_GROUP_LAG = 'dc_consumer_group_lag';
const DC_CONSUMER_GROUP_COMMITTED_OFFSET = 'dc_consumer_group_committed_offset';
const DC_CONSUMER_GROUP_MEMBERS = 'dc_consumer_group_members';
const DC_CONSUMER_GROUP_REBALANCE_COUNT_TOTAL = 'dc_consumer_group_rebalance_count_total';

// =============================================================================
// QueueMetrics
// =============================================================================

/** Options for `QueueMetrics`. */
export interface QueueMetricsOptions {
  registry: MetricsRegistry;
  /** Logical queue name — becomes the `queue` label on every metric. */
  queueName: string;
}

/** Per-queue metric emitter. */
export class QueueMetrics {
  private readonly depthGauge: Gauge;
  private readonly inflightGauge: Gauge;
  private readonly failedGauge: Gauge;
  private readonly oldestPendingAgeMsGauge: Gauge;
  private readonly enqueuedCounter: Counter;
  private readonly completedCounter: Counter;
  private readonly failedCounter: Counter;

  constructor(opts: QueueMetricsOptions) {
    const labels = { queue: opts.queueName };
    const r = opts.registry;
    this.depthGauge = r.gauge(DC_QUEUE_DEPTH, labels, 'Pending message count');
    this.inflightGauge = r.gauge(DC_QUEUE_INFLIGHT, labels, 'In-flight (leased) message count');
    this.failedGauge = r.gauge(DC_QUEUE_FAILED, labels, 'DLQ entry count');
    this.oldestPendingAgeMsGauge = r.gauge(
      DC_QUEUE_OLDEST_PENDING_AGE_MS,
      labels,
      'Age of oldest pending message in ms (-1 when empty)',
    );
    this.enqueuedCounter = r.counter(DC_QUEUE_THROUGHPUT_ENQUEUED_TOTAL, labels);
    this.completedCounter = r.counter(DC_QUEUE_THROUGHPUT_COMPLETED_TOTAL, labels);
    this.failedCounter = r.counter(DC_QUEUE_THROUGHPUT_FAILED_TOTAL, labels);
  }

  /** Set the current pending-count gauge. */
  setDepth(value: number): void {
    this.depthGauge.set(value);
  }

  /** Set the current inflight-count gauge. */
  setInflight(value: number): void {
    this.inflightGauge.set(value);
  }

  /** Set the current DLQ-count gauge. */
  setFailed(value: number): void {
    this.failedGauge.set(value);
  }

  /**
   * Set the oldest-pending-age gauge. Pass null when empty — the
   * underlying gauge holds `OLDEST_PENDING_AGE_NONE` (-1) so dashboards
   * can distinguish "no data" from "age = 0".
   */
  setOldestPendingAgeMs(value: number | null): void {
    this.oldestPendingAgeMsGauge.set(value ?? OLDEST_PENDING_AGE_NONE);
  }

  /** Increment the enqueued-throughput counter. */
  recordEnqueued(amount = 1): void {
    this.enqueuedCounter.inc(amount);
  }

  /** Increment the completed-throughput counter. */
  recordCompleted(amount = 1): void {
    this.completedCounter.inc(amount);
  }

  /** Increment the failed-throughput counter. */
  recordFailed(amount = 1): void {
    this.failedCounter.inc(amount);
  }

  /**
   * Auto-populate the gauges from a T13 `QueueSummary`. Convenience
   * for consumers that already produce summaries via `summarizeQueue`
   * — wires depth/inflight/failed/oldest from one call.
   */
  recordFromQueueSummary(summary: QueueSummary): void {
    this.setDepth(summary.pending);
    this.setInflight(summary.inflight);
    this.setFailed(summary.failed);
    this.setOldestPendingAgeMs(summary.oldestPendingAgeMs);
  }
}

// =============================================================================
// ConsumerGroupMetrics
// =============================================================================

/** Options for `ConsumerGroupMetrics`. */
export interface ConsumerGroupMetricsOptions {
  registry: MetricsRegistry;
  /** Group id — becomes the `groupId` label on every metric. */
  groupId: string;
}

/**
 * Per-consumer-group metric emitter. Per-partition gauges (lag,
 * committed_offset) lazy-create on first use. Per-group gauges and
 * counters resolve eagerly at construction.
 */
export class ConsumerGroupMetrics {
  private readonly registry: MetricsRegistry;
  private readonly groupId: string;
  private readonly membersGauge: Gauge;
  private readonly rebalanceCounter: Counter;
  private readonly lagGauges = new Map<string, Gauge>();
  private readonly committedOffsetGauges = new Map<string, Gauge>();

  constructor(opts: ConsumerGroupMetricsOptions) {
    this.registry = opts.registry;
    this.groupId = opts.groupId;
    const labels = { groupId: this.groupId };
    this.membersGauge = this.registry.gauge(
      DC_CONSUMER_GROUP_MEMBERS,
      labels,
      'Active members in the consumer group',
    );
    this.rebalanceCounter = this.registry.counter(
      DC_CONSUMER_GROUP_REBALANCE_COUNT_TOTAL,
      labels,
      'Total rebalance events for the consumer group',
    );
  }

  /**
   * Set lag (msgs behind end-of-log) for a partition.
   *
   * **Caller-driven; the library does not auto-populate this gauge.** Lag is
   * `endOfLog - lastReadOffset`; neither value lives in `ConsumerGroup`
   * (end-of-log is consumer-side queue state). Compute and call this from
   * your worker's main loop after every successful read. See
   * `docs/patterns/job-queue.md` §"Optional: T6 ConsumerGroup" for the
   * canonical recipe.
   */
  setLag(partitionId: string, lag: number): void {
    this.getLagGauge(partitionId).set(lag);
  }

  /**
   * Set last-committed offset for a partition.
   *
   * The library auto-populates this gauge in two paths: (1) at member-join
   * time, when `InMemoryConsumerGroup` looks up the joiner's resume offsets
   * via the supplied `OffsetStore`; (2) on every commit, when the consumer
   * wraps their `OffsetStore` in `MeteredOffsetStore` (recommended — see
   * the T6 audit hub#67 finding F2). Without `MeteredOffsetStore`, the
   * gauge stays on the join-time snapshot.
   */
  setCommittedOffset(partitionId: string, offset: number): void {
    this.getCommittedOffsetGauge(partitionId).set(offset);
  }

  /** Set the active-members gauge for the group. */
  setMembers(count: number): void {
    this.membersGauge.set(count);
  }

  /** Increment the rebalance counter (call once per rebalance event). */
  recordRebalance(amount = 1): void {
    this.rebalanceCounter.inc(amount);
  }

  // ---- internals --------------------------------------------------------

  private getLagGauge(partitionId: string): Gauge {
    let g = this.lagGauges.get(partitionId);
    if (!g) {
      g = this.registry.gauge(
        DC_CONSUMER_GROUP_LAG,
        { groupId: this.groupId, partitionId },
        'Consumer-group lag in messages (end-of-log - committed)',
      );
      this.lagGauges.set(partitionId, g);
    }
    return g;
  }

  private getCommittedOffsetGauge(partitionId: string): Gauge {
    let g = this.committedOffsetGauges.get(partitionId);
    if (!g) {
      g = this.registry.gauge(
        DC_CONSUMER_GROUP_COMMITTED_OFFSET,
        { groupId: this.groupId, partitionId },
        'Last-committed offset for the partition in the group',
      );
      this.committedOffsetGauges.set(partitionId, g);
    }
    return g;
  }
}

// =============================================================================
// Re-exports for callers wanting metric-name constants in dashboards
// =============================================================================

export const QUEUE_METRIC_NAMES = {
  depth: DC_QUEUE_DEPTH,
  inflight: DC_QUEUE_INFLIGHT,
  failed: DC_QUEUE_FAILED,
  oldestPendingAgeMs: DC_QUEUE_OLDEST_PENDING_AGE_MS,
  enqueuedTotal: DC_QUEUE_THROUGHPUT_ENQUEUED_TOTAL,
  completedTotal: DC_QUEUE_THROUGHPUT_COMPLETED_TOTAL,
  failedTotal: DC_QUEUE_THROUGHPUT_FAILED_TOTAL,
} as const;

export const CONSUMER_GROUP_METRIC_NAMES = {
  lag: DC_CONSUMER_GROUP_LAG,
  committedOffset: DC_CONSUMER_GROUP_COMMITTED_OFFSET,
  members: DC_CONSUMER_GROUP_MEMBERS,
  rebalanceCountTotal: DC_CONSUMER_GROUP_REBALANCE_COUNT_TOTAL,
} as const;
