/**
 * consumer-group — hello-world for T6 ConsumerGroup (v0.12.0+).
 *
 * Three workers compete for ownership of four partitions in a single
 * consumer group called `orders`. Each worker:
 *
 *   1. Joins the group; receives an assignment + per-partition resume
 *      offsets (via the wired OffsetStore).
 *   2. Processes a few fake messages from each owned partition.
 *   3. Commits offsets through `commitFenced` (FencedOffsetStore) so a
 *      stale-but-not-yet-aware member can never overwrite a newer
 *      member's commit.
 *   4. Heartbeats periodically; the group evicts members whose
 *      heartbeat goes stale past `sessionTimeoutMs`.
 *   5. On Ctrl-C, leaves the group cleanly.
 *
 * Metrics: `dc_consumer_group_*` are wired into a shared
 * `MetricsRegistry` and printed in Prometheus text format every 5s.
 *
 * Pattern doc: `docs/patterns/job-queue.md` §"Optional: T6 ConsumerGroup".
 */

import {
  InMemoryConsumerGroup,
  InMemoryOffsetStore,
  FencedOffsetStore,
  MeteredOffsetStore,
  RangeAssignor,
  ConsumerGroupMetrics,
  StaleGenerationError,
  formatPrometheus,
  MetricsRegistry,
  type ConsumerGroupRebalanceEvent,
  type MemberId,
  type AssignmentPartitionId,
} from 'distributed-core';

const PARTITIONS = ['p0', 'p1', 'p2', 'p3'];
const SESSION_TIMEOUT_MS = 30_000;
const HEARTBEAT_MS = 10_000;
const PROCESS_INTERVAL_MS = 2_000;
const METRICS_INTERVAL_MS = 5_000;

// ---- shared deps (outlive any single worker) -------------------------------
const registry = new MetricsRegistry('example-node');
const metrics = new ConsumerGroupMetrics({ registry, groupId: 'orders' });
// Keep an explicit reference to the FencedOffsetStore so workers can
// call commitFenced (the metric layer wraps it transparently for the
// joiner-resume path the group uses).
const fencedStore = new FencedOffsetStore(new InMemoryOffsetStore());
const offsetStore = new MeteredOffsetStore(fencedStore, metrics);

const group = new InMemoryConsumerGroup({
  groupId: 'orders',
  assignor: new RangeAssignor(),
  partitions: PARTITIONS,
  sessionTimeoutMs: SESSION_TIMEOUT_MS,
  offsetStore,
  metrics,
});

// ---- one worker = one logical consumer in the group -----------------------
class Worker {
  private readonly memberId: string;
  // Each worker tracks its own owned partitions + read cursors + the
  // generation it joined under (used for fencing).
  private generation = 0;
  private owned: ReadonlyArray<string> = [];
  private cursor = new Map<string, number>(); // partitionId -> next-offset-to-read
  private timer?: NodeJS.Timeout;
  private hb?: NodeJS.Timeout;

  constructor(memberId: string) {
    this.memberId = memberId;
  }

  async start(): Promise<void> {
    const result = await group.join({ memberId: this.memberId });
    this.generation = result.generation;
    this.owned = result.partitions;
    // Seed cursors from the OffsetStore lookup that join() did for us.
    for (const p of this.owned) {
      const committed = result.committedOffsets?.get(p);
      this.cursor.set(p, committed ? committed.offset + 1 : 0);
    }
    log(this.memberId, `joined gen=${this.generation} owns=[${this.owned.join(',')}]`);

    // Re-bind on every rebalance event.
    group.on('rebalance', (e: ConsumerGroupRebalanceEvent) => {
      const entry = e.assignment.find(([m]: readonly [MemberId, ReadonlyArray<AssignmentPartitionId>]) => m === this.memberId);
      const ours = entry ? entry[1] : [];
      this.generation = e.generation;
      this.owned = ours;
      for (const p of ours) {
        if (!this.cursor.has(p)) this.cursor.set(p, 0);
      }
      log(this.memberId, `rebalanced gen=${e.generation} owns=[${ours.join(',')}]`);
    });

    // Periodic heartbeat.
    this.hb = setInterval(() => {
      group.heartbeat(this.memberId).catch((err: Error) => log(this.memberId, `heartbeat error: ${err.message}`));
    }, HEARTBEAT_MS).unref();

    // Process loop — fake one message per owned partition each tick.
    this.timer = setInterval(() => {
      this.processOnce().catch((err: Error) => log(this.memberId, `process error: ${err.message}`));
    }, PROCESS_INTERVAL_MS).unref();
  }

  private async processOnce(): Promise<void> {
    for (const p of this.owned) {
      const offset = this.cursor.get(p) ?? 0;
      // Fake "process the message at this offset". Real consumers would
      // read from their queue here.
      log(this.memberId, `processing ${p}@${offset}`);
      this.cursor.set(p, offset + 1);
      // Commit through commitFenced — if this worker is no longer the
      // owner of `p` (lost a rebalance race), the commit will be
      // rejected and we stop processing the partition.
      try {
        await fencedStore.commitFenced('orders', p, offset, this.generation);
      } catch (e: unknown) {
        if (e instanceof StaleGenerationError) {
          log(this.memberId, `fenced out on ${p}: gen ${e.attemptedGeneration} < ${e.currentGeneration}; dropping`);
          // Remove from local owned list — wait for next rebalance.
          this.owned = this.owned.filter((x) => x !== p);
          continue;
        }
        throw e;
      }
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.hb) clearInterval(this.hb);
    await group.leave(this.memberId);
    log(this.memberId, 'left');
  }
}

function log(who: string, msg: string): void {
  // eslint-disable-next-line no-console
  console.log(`[${new Date().toISOString()}] ${who}: ${msg}`);
}

async function main(): Promise<void> {
  const workers = [new Worker('worker-1'), new Worker('worker-2'), new Worker('worker-3')];

  for (const w of workers) await w.start();

  // Print metrics periodically so an operator can see what changes.
  const metricsTicker = setInterval(() => {
    const text = formatPrometheus(registry.getSnapshot()).split('\n')
      .filter((line: string) => line.includes('dc_consumer_group') && !line.startsWith('#'))
      .join('\n');
    // eslint-disable-next-line no-console
    console.log('\n--- dc_consumer_group_* ---\n' + text + '\n---');
  }, METRICS_INTERVAL_MS).unref();

  const shutdown = async (): Promise<void> => {
    clearInterval(metricsTicker);
    for (const w of workers) await w.stop();
    log('main', `final group state: ${JSON.stringify(group.current(), null, 2)}`);
    process.exit(0);
  };

  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
}

void main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('fatal:', err);
  process.exit(1);
});
