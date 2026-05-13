# Pattern — distributed job queue on top of distributed-core

This is the recipe for building a multi-worker job queue (SQS-shaped: visibility timeout, retry, DLQ, work-stealing) using the primitives shipped through v0.11.0. **The library does NOT ship a job queue** — that's application-shaped. This page shows how the v0.8.0 / v0.9.0 / v0.10.0 / v0.11.0 (lib-expansion-3) primitives compose into one.

If you're a consumer who wants pipeline runs, async background tasks, or scheduled work to be cluster-coordinated and durable: this is the pattern.

## What you compose

### Core (always required)

| Concern | Primitive | Where it lives |
|---|---|---|
| Cluster facade with custom state machine | `Cluster.create({ registry: { type: 'raft', raftConfig: { stateMachine } } })` | v0.10.0 (techdebt 5.1) |
| Strongly-consistent queue state across replicas | `RaftStateMachineBase` (your subclass) | v0.7.0 (F1) |
| Atomic worker leasing + visibility timeout | TTL primitive (`Expirable<K>` + `TTLSweeper`) | v0.9.0 (U1) |
| Worker invocation routing | `RequestCoordinator` + `raftFanOut` | v0.8.0 (B1) + v0.9.0 (U3) |
| Job-event tail (for audit log / UI feeds) | `ChangeFeed<K, V>` | v0.8.0 (B3) |
| Worker-pool placement | `ResourceRouter` + `LeastLoadedPlacement` | v0.5.0 |
| Failed-peer durability | `HintedHandoffQueue` (via `ClusterConfig.hintedHandoff`) | v0.9.0 (F4) + v0.10.0 (1.3) |
| Per-handoff retry/backoff routing to DLQ callback | `RetryBackoffQueue` | v0.9.0 (U2) |

### lib-expansion-3 toolkit (v0.11.0 / v0.12.0 — opt-in per consumer need)

| Role | Primitive | Module | When to wire |
|---|---|---|---|
| Standard message envelope | `Envelope<T>` + `wrap` / `incrementAttempt` / `withAttributes` | T1 | Adopt at the boundary of any T9/T13/T8 primitive (additive — see "T1 adoption story" below) |
| Idempotent producer | `IdempotentProducer<T>` + `DedupStore` | T2 | When producers retry on transient failure and you need SQS-FIFO-style dedup |
| Batched send/receive | `BatchedQueue<T,L>` + `InMemoryBatchedQueue` | T3 | High-throughput consumers — collapse N consensus rounds into 1 |
| Delayed delivery | `DelayedStore<T>` + `DelayedSweeper` | T4 | Scheduled retries / time-bucketed work / cron-shaped fanout |
| Long-polling receive | `Notifier` + `blockingReceive` helper | T5 | Eliminate the busy-loop Raft proposal pattern for idle workers |
| Offset commit log | `OffsetStore` + `InMemoryOffsetStore` | T7 | Resumable consumers — `(groupId, partitionId) → committed offset` |
| Streaming subscribe | `Subscriber` + `InMemorySubscriber` | T8 | Push-style consumer — worker pool, auto-ack, visibility heartbeat, AbortSignal-on-stop |
| Dead-letter queue | `DeadLetterQueue<T>` + `InMemoryDeadLetterQueue` | T9 | Failure inspection / redrive / purge — wires into U2's `dlqHandler` |
| Pause / resume | `Pausable` + `InMemoryPauseControl` | T10 | Operational kill-switch — halt new leases when bad data goes downstream |
| Drain / graceful shutdown | `Drainable` + `drain(opts)` + `InMemoryInflightTracker` | T11 | k8s preStop, zero-downtime deploys (see [`k8s-prestop-drain.md`](./k8s-prestop-drain.md)) |
| Standard metrics | `QueueMetrics` + `ConsumerGroupMetrics` | T12 | Wire `dc_queue_*` and `dc_consumer_group_*` into your MetricsRegistry |
| Operator introspection | `QueueInspector<T>` + `InMemoryQueueInspector` | T13 | "Show me what's stuck and why" — paginate / peek / stuck-leases / summary |
| Per-identity quotas | `QuotaManager` + `InMemoryQuotaManager` | T14 | Multi-tenant deployments — per-identity produce / consume / storage caps |
| Declarative queue admin | `QueueAdmin` + `InMemoryQueueAdmin` | T15 | create / list / describe / alter / delete with optional lifecycle hooks |
| Replay-from-offset | `Replayer<T>` + `InMemoryReplayLog` | T17 | Reprocess events from N hours ago, bootstrap new consumer with full history, CQRS read-model rebuilds |
| Partition assignors | `RangeAssignor` / `RoundRobinAssignor` + `Assignor` interface | T6a | Multi-consumer Kafka-shaped fan-out — pure deterministic `(members, partitions) → assignment` |
| Consumer-group state machine | `ConsumerGroupStateMachine` (Raft command stream) | T6b | Replicated group state — join / leave / heartbeat / rebalance with index-derived fencing tokens |
| Async ConsumerGroup contract | `ConsumerGroup` + `InMemoryConsumerGroup` | T6c / T6d (v0.12.0) | Public-facing async coordinator — composes Assignor + OffsetStore + Metrics in one wire-up |

**Total library code consumed: ~10k LOC of interfaces.** Total user code: ~1.5–2.5k LOC for the core; opt-in primitives add ~50–200 LOC of adapter each.

## Architecture

```
                         Trigger
                            │
                            ▼
            ┌───────────────────────────────┐
            │   Cluster (Raft-backed)        │
            │  ┌──────────────────────────┐  │
            │  │  JobQueueStateMachine     │  │   ← your code
            │  │  pending: Job[]           │  │
            │  │  inFlight: Map<id, Lease> │  │
            │  │  failed: Map<id, error>   │  │
            │  └──────────────────────────┘  │
            └───────────────┬───────────────┘
                            │ Raft commit
            ┌───────────────┴───────────────┐
            ▼                               ▼
      Worker 1                        Worker 2  …
      lease → exec → ack/nack         lease → exec → ack/nack
            │                               │
            ▼                               ▼
       (LLM call,                      (CPU work,
        DB write,                       network,
        side effect)                    etc.)
```

State changes flow through Raft → all replicas converge. Workers pull jobs by proposing a `Lease` command. Visibility timeout is enforced by a background sweeper that proposes `RequeueExpired` commands.

## State-machine sketch

```ts
import { RaftStateMachineBase } from 'distributed-core';
import type { RaftLogEntry } from 'distributed-core';

type JobId = string;
type WorkerId = string;

interface Job {
  readonly id: JobId;
  readonly payload: unknown;
  readonly enqueuedAtMs: number;
  readonly attempts: number;
}

interface Lease {
  readonly job: Job;
  readonly workerId: WorkerId;
  readonly leasedAtMs: number;
  readonly leaseExpiresAtMs: number;
}

type JobCommand =
  | { kind: 'enqueue'; job: Job }
  | { kind: 'lease'; workerId: WorkerId; durationMs: number; nowMs: number }
  | { kind: 'complete'; jobId: JobId; workerId: WorkerId }
  | { kind: 'fail'; jobId: JobId; workerId: WorkerId; error: string; maxAttempts: number }
  | { kind: 'renew'; jobId: JobId; workerId: WorkerId; durationMs: number; nowMs: number }
  | { kind: 'requeue-expired'; nowMs: number };

type JobResult =
  | { kind: 'enqueued' }
  | { kind: 'leased'; lease: Lease | null }   // null = queue empty
  | { kind: 'completed' }
  | { kind: 'failed'; willRetry: boolean }
  | { kind: 'renewed' }
  | { kind: 'requeued'; jobIds: readonly JobId[] };

interface JobQueueSnapshot {
  pending: Job[];
  inFlight: Array<[JobId, Lease]>;
  failed: Array<[JobId, { lastError: string; attempts: number }]>;
}

export class JobQueueStateMachine extends RaftStateMachineBase<JobCommand, JobResult> {
  private pending: Job[] = [];
  private inFlight = new Map<JobId, Lease>();
  private failed = new Map<JobId, { lastError: string; attempts: number }>();

  protected applyCommand(cmd: JobCommand, _entry: RaftLogEntry<JobCommand>): JobResult {
    switch (cmd.kind) {
      case 'enqueue': {
        this.pending.push(cmd.job);
        return { kind: 'enqueued' };
      }
      case 'lease': {
        const job = this.pending.shift();
        if (!job) return { kind: 'leased', lease: null };
        const lease: Lease = {
          job,
          workerId: cmd.workerId,
          leasedAtMs: cmd.nowMs,
          leaseExpiresAtMs: cmd.nowMs + cmd.durationMs,
        };
        this.inFlight.set(job.id, lease);
        return { kind: 'leased', lease };
      }
      case 'complete': {
        const lease = this.inFlight.get(cmd.jobId);
        if (lease && lease.workerId === cmd.workerId) {
          this.inFlight.delete(cmd.jobId);
        }
        return { kind: 'completed' };
      }
      case 'fail': {
        const lease = this.inFlight.get(cmd.jobId);
        if (!lease || lease.workerId !== cmd.workerId) {
          return { kind: 'failed', willRetry: false };
        }
        this.inFlight.delete(cmd.jobId);
        const next: Job = { ...lease.job, attempts: lease.job.attempts + 1 };
        if (next.attempts >= cmd.maxAttempts) {
          this.failed.set(next.id, { lastError: cmd.error, attempts: next.attempts });
          return { kind: 'failed', willRetry: false };
        }
        this.pending.push(next);
        return { kind: 'failed', willRetry: true };
      }
      case 'renew': {
        const lease = this.inFlight.get(cmd.jobId);
        if (lease && lease.workerId === cmd.workerId) {
          this.inFlight.set(cmd.jobId, {
            ...lease,
            leaseExpiresAtMs: cmd.nowMs + cmd.durationMs,
          });
        }
        return { kind: 'renewed' };
      }
      case 'requeue-expired': {
        const requeued: JobId[] = [];
        for (const [jobId, lease] of this.inFlight) {
          if (lease.leaseExpiresAtMs <= cmd.nowMs) {
            this.inFlight.delete(jobId);
            this.pending.push({ ...lease.job, attempts: lease.job.attempts });
            requeued.push(jobId);
          }
        }
        return { kind: 'requeued', jobIds: requeued };
      }
    }
  }

  protected exportUserState(): JobQueueSnapshot {
    return {
      pending: [...this.pending],
      inFlight: Array.from(this.inFlight.entries()),
      failed: Array.from(this.failed.entries()),
    };
  }

  protected importUserState(state: JobQueueSnapshot): void {
    this.pending = [...state.pending];
    this.inFlight = new Map(state.inFlight);
    this.failed = new Map(state.failed);
  }

  // Read-only accessors for inspection (NOT routed through Raft;
  // for monitoring / dashboards only — reads are stale on followers)
  pendingCount(): number { return this.pending.length; }
  inFlightCount(): number { return this.inFlight.size; }
  failedCount(): number { return this.failed.size; }
  getFailed(): readonly [JobId, { lastError: string; attempts: number }][] {
    return Array.from(this.failed.entries());
  }
}
```

## Wiring through Cluster.create() (the v0.10.0 path)

```ts
import { Cluster } from 'distributed-core';
import { JobQueueStateMachine } from './JobQueueStateMachine';

const stateMachine = new JobQueueStateMachine(/* initial cluster config */);

const cluster = await Cluster.create({
  nodeId: 'node-1',
  topic: 'job-queue',
  pubsub: { type: 'memory' },
  registry: {
    type: 'raft',
    raftConfig: {
      timerConfig: { /* … */ },
      snapshotThreshold: 10000,
      maxBatchSize: 100,
      preVoteEnabled: true,
      leaseReadEnabled: true,
      dataDir: '/var/lib/myapp/raft/node-1',
      maxClockDriftMs: 50,
      staleReadsAllowed: false,
      proposalTimeoutMs: 5000,
      stateMachine,                   // ← v0.10.0 — your custom SM
      // signer: keyManager,           // ← optional, if signed RPCs
    },
  },
  transport: { type: 'tcp', port: 8001, seedNodes: ['host-2:8001', 'host-3:8001'] },
});
await cluster.start();
```

Before v0.10.0 this was unreachable — `Cluster.create()`'s raft branch hard-coded the default `EntityStateMachine`. Now your domain state machine flows through.

## Worker loop

```ts
async function workerLoop(
  cluster: Cluster,
  workerId: string,
  execute: (job: Job, signal: AbortSignal) => Promise<void>,
  opts: { leaseDurationMs: number; maxAttempts: number; pollIntervalMs: number },
): Promise<void> {
  const sm = (cluster.registry as RaftEntityRegistryWithSM).stateMachine as JobQueueStateMachine;

  while (cluster.isStarted()) {
    // 1. Lease the next pending job through Raft (committed across replicas).
    const result = await proposeCommand(cluster, {
      kind: 'lease',
      workerId,
      durationMs: opts.leaseDurationMs,
      nowMs: Date.now(),
    });

    if (result.kind !== 'leased' || !result.lease) {
      await sleep(opts.pollIntervalMs);
      continue;
    }

    const lease = result.lease;
    const abort = new AbortController();
    const heartbeat = setInterval(
      () => proposeCommand(cluster, {
        kind: 'renew',
        jobId: lease.job.id,
        workerId,
        durationMs: opts.leaseDurationMs,
        nowMs: Date.now(),
      }),
      opts.leaseDurationMs / 3,
    );

    try {
      await execute(lease.job, abort.signal);
      await proposeCommand(cluster, { kind: 'complete', jobId: lease.job.id, workerId });
    } catch (err) {
      await proposeCommand(cluster, {
        kind: 'fail',
        jobId: lease.job.id,
        workerId,
        error: String(err),
        maxAttempts: opts.maxAttempts,
      });
    } finally {
      clearInterval(heartbeat);
    }
  }
}
```

## Visibility timeout sweeper

A background sweeper proposes `requeue-expired` periodically. Lives on the leader only — followers don't drive timer-based commands.

```ts
async function startExpirySweeper(cluster: Cluster, intervalMs: number): Promise<void> {
  const tick = setInterval(async () => {
    if (!isLocalLeader(cluster)) return;       // only leader proposes
    await proposeCommand(cluster, { kind: 'requeue-expired', nowMs: Date.now() });
  }, intervalMs);
  tick.unref?.();
}
```

`isLocalLeader(cluster)` checks via `cluster.registry`'s leader query. The actual API depends on whether you've kept `RaftEntityRegistry` underneath your custom state machine; if not, expose a leader-status method on your SM and route through there.

## DLQ + retry composition

The `'fail'` command in the state machine handles **per-job retry with attempt counter** — that's the cheapest DLQ. For exponential backoff, two options:

- **Inline in the SM**: when `fail` is applied, schedule the requeue at `now + backoff(attempts)` instead of immediate. Add a `'requeue-due'` command that the sweeper fires. Keeps everything in the Raft log.
- **External RetryBackoffQueue (U2)**: pop the job out of the SM into a `RetryBackoffQueue`, let it drive the backoff + DLQ, push successful retries back as `enqueue` commands. Adds two queue boundaries; more flexible if you want different backoff per job-type.

For ~95% of consumers, **inline is simpler**.

## Optional: ChangeFeed for audit log

Want a real-time stream of job lifecycle events for a UI / Kafka mirror / audit log? Wire a `ChangeFeed<JobId, JobMutation>` next to the state machine; publish on every `applyCommand`:

```ts
this.changeFeed.publish({
  type: 'put',
  key: job.id,
  value: { event: 'leased', workerId, lease },
  previousValue: undefined,
  timestamp: Date.now(),
});
```

Subscribers get an async iterator of every state mutation. Use it to drive WebSocket fan-out, materialized views, or external sinks.

## Composing the lib-expansion-3 toolkit

The core flow above gets you a working queue. The v0.11.0 toolkit adds operator visibility, push-style consumers, graceful shutdown, and a pile of opt-in production-readiness pieces. Every primitive ships sync state containers (Raft-safe inside `applyCommand`) plus async helpers (orchestration glue) — consumers wire what they need.

Adopt incrementally; nothing here is required.

### Producer side

```ts
import {
  InMemoryDedupStore,
  InMemoryIdempotentProducer,
  batchEnqueueViaSink,
  wrap,
  type Envelope,
} from 'distributed-core';

// SQS-FIFO-style dedup window. Default 5 minutes — drops duplicate
// dedupKeys within the window. Atomic putIfAbsent under the hood, so
// concurrent send() calls race cleanly.
const dedup = new InMemoryDedupStore();
const producer = new InMemoryIdempotentProducer<JobBody>({
  sink: { enqueue: (env) => proposeCommand(cluster, { kind: 'enqueue', job: envToJob(env) }) },
  dedupStore: dedup,
  windowMs: 5 * 60 * 1_000,
});

// Single produce:
const env = wrap({ runId, payload }, { dedupKey: `tx-${requestId}` });
const result = await producer.send(env);
if (!result.accepted) {
  // Dropped — return result.existingId to caller.
}

// Batch produce when amortizing N → 1 round matters (high throughput):
const envs: Envelope<JobBody>[] = batch.map((b) => wrap(b));
const batchResult = await batchEnqueueViaSink(producerSink, envs);
// batchResult.accepted[i].index aligned to input.
// batchResult.failed[i] reports per-item rejection (size cap, schema, etc.).
```

### Consumer side (push-style)

```ts
import { InMemorySubscriber, InMemoryBatchedQueue } from 'distributed-core';

// Adapt your queue (custom Raft SM, BatchedQueue, whatever) to the
// SubscribableQueue<T, L> contract. InMemoryBatchedQueue exposes
// asSubscribableQueue() out of the box for tests / templates.
const queueAdapter = batchedQueue.asSubscribableQueue();

const subscriber = new InMemorySubscriber<JobBody, MyLease>({
  queue: queueAdapter,
  handler: async (env, ctx) => {
    if (ctx.signal.aborted) return; // honor stop({drain:false})
    await runPipeline(env.body, ctx.signal);
    // Auto-ack: handler resolve → ack; throw → nack(retry:true).
    // Explicit nack: return { kind: 'nack', retry: false } to drop.
  },
  concurrency: 4,
  visibilityTimeoutMs: 30_000,
  visibilityRenewMs: 10_000, // heartbeat for long handlers (LLM streams)
  onError: (err, { phase, workerId }) => logger.error({ err, phase, workerId }),
});

await subscriber.start();
```

For pull-style with long-polling, use `T5 blockingReceive` directly:

```ts
import { InMemoryNotifier, blockingReceive } from 'distributed-core';

const notifier = new InMemoryNotifier();
// Inside your state machine's `applyCommand`, call notifier.notify() on every enqueue.

while (running) {
  const lease = await blockingReceive(
    notifier,
    () => proposeLease(cluster, workerId), // returns null on empty queue
    { timeoutMs: 30_000 },
  );
  if (!lease) continue; // timed out, no work — loop
  await handle(lease);
}
```

### Operator side — Phase 50 (Pipeline Error Visibility & Health)

Three primitives map directly to "show me what's stuck and why":

```ts
import {
  InMemoryQueueInspector,
  InMemoryDeadLetterQueue,
  QueueMetrics,
  ConsumerGroupMetrics,
} from 'distributed-core';

const dlq = new InMemoryDeadLetterQueue<JobBody>({
  redriveSink: { enqueue: (env) => proposeCommand(cluster, { kind: 'enqueue', ... }) },
  attemptHistoryCap: 10, // bounded ring buffer per failed message
});

// Wire into your existing RetryBackoffQueue's dlqHandler callback:
const retryQueue = new RetryBackoffQueue({
  ...,
  dlqHandler: async (hint, _reason) => {
    await dlq.put(hint.envelope, {
      lastError: hint.lastError,
      failedAtMs: Date.now(),
      totalAttempts: hint.attempts,
    });
  },
});

// Inspector surface for ops dashboards:
const inspector = new InMemoryQueueInspector<JobBody>({
  pending: () => sm.getPendingAsEnvelopes(),
  inflight: () => sm.getInflightAsLeaseLikes(),
  dlq: () => dlqEntries,
  redactor: (env) => stripPII(env), // optional — scrub before display
});

// In your admin HTTP handler:
app.get('/admin/queue/summary', async (_req, res) => {
  res.json(await inspector.summary());
});
app.get('/admin/queue/stuck', async (_req, res) => {
  res.json(await inspector.stuckLeases({ thresholdMs: 5 * 60 * 1_000 }));
});
app.get('/admin/queue/dlq', async (req, res) => {
  res.json(await dlq.list({
    sinceMs: req.query.sinceMs ? Number(req.query.sinceMs) : undefined,
    failureKindMatches: req.query.kind ? new RegExp(String(req.query.kind)) : undefined,
    limit: 50,
  }));
});
app.post('/admin/queue/dlq/redrive', async (req, res) => {
  // Behind your own authz — library exposes the surface, consumer wraps.
  res.json(await dlq.redrive(req.body.ids, { resetAttempts: true }));
});

// Metrics — additive into your existing MetricsRegistry singleton:
const queueMetrics = new QueueMetrics({ registry, queueName: 'pipeline-runs' });

// On every state-machine apply, refresh the gauges:
function emitQueueMetrics() {
  queueMetrics.recordFromQueueSummary(summarizeQueue({
    pending: sm.getPendingAsEnvelopes(),
    inflight: sm.getInflightAsLeaseLikes(),
    dlq: dlqEntries,
    nowMs: Date.now(),
  }));
}

// Throughput counters fire per-event:
queueMetrics.recordEnqueued();   // on enqueue command apply
queueMetrics.recordCompleted();  // on complete command apply
queueMetrics.recordFailed();     // on fail-with-no-retry / DLQ route
```

**Cardinality contract (T12 preamble):** `queue` and `groupId` labels are caller-supplied — the library does NOT enforce a cap. Use bounded enums (`'pipeline-runs' | 'triggers'`), not tenant ids or run ids.

### Operator side — pause / drain

```ts
import { InMemoryPauseControl, drain, InMemoryInflightTracker } from 'distributed-core';

const pausable = new InMemoryPauseControl();

// In an admin endpoint — kill-switch for bad pipeline runs:
app.post('/admin/queue/pause', async (req, res) => {
  pausable.pause({
    reason: req.body.reason ?? 'manual',
    untilMs: req.body.untilMs, // optional auto-resume
  });
  res.json({ paused: true });
});

// Inside the lease command, refuse new leases when paused:
if (pausable.isPaused({ nowMs: cmd.nowMs })) {
  return { kind: 'paused', reason: pausable.getPauseState()?.reason };
}
```

For graceful shutdown on `SIGTERM`, `subscriber.stop({ drain: true, timeoutMs })` and the free `drain(opts)` helper are documented in detail at [`k8s-prestop-drain.md`](./k8s-prestop-drain.md).

### Time / scheduled delivery

```ts
import { InMemoryDelayedStore, DelayedSweeper, wrap } from 'distributed-core';

const delayed = new InMemoryDelayedStore<JobBody>();
delayed.add(wrap(payload, { delayUntilMs: Date.now() + 60 * 60 * 1_000 })); // 1 hour

// Sweeper drains due entries on an interval and hands them to your queue:
const sweeper = new DelayedSweeper({
  store: delayed,
  onPromote: async (env) => {
    await proposeCommand(cluster, { kind: 'enqueue', job: envToJob(env) });
  },
  intervalMs: 1_000,
  batchSize: 100,
});
await sweeper.start();
```

Delayed delivery composes with the retry pattern: instead of `pending.push(failedJob)` immediately, schedule it via `delayed.add(env)` with an exponential-backoff `delayUntilMs`.

### Optional: T7 OffsetStore for resumable consumers

When workers may restart and need to resume from where they left off (Kafka-shaped):

```ts
import { InMemoryOffsetStore } from 'distributed-core';

const offsetStore = new InMemoryOffsetStore();
await offsetStore.commit('worker-pool-1', 'partition-0', 12345, JSON.stringify({ runId }));

// On worker restart:
const last = await offsetStore.fetch('worker-pool-1', 'partition-0');
const startFrom = last?.offset ?? 0;
```

The reference impl is non-monotonic — repeat commits overwrite. Decorate if you want monotonic-only semantics.

### Optional: T6 ConsumerGroup (v0.12.0) — Kafka-shaped fan-out with rebalance + offset resume

When you need many workers, each owning a stable subset of partitions, with automatic rebalancing on join/leave/timeout AND resume-from-last-committed-offset on a member restart:

```ts
import {
  InMemoryConsumerGroup,
  InMemoryOffsetStore,
  RangeAssignor,
  ConsumerGroupMetrics,
} from 'distributed-core';
import { MetricsRegistry } from 'distributed-core'; // or your shared registry

// Shared dependencies — outlive any single member.
const offsetStore = new InMemoryOffsetStore();
const registry   = new MetricsRegistry('node-a');
const metrics    = new ConsumerGroupMetrics({ registry, groupId: 'orders' });

// One ConsumerGroup per logical group (Kafka group.id equivalent).
const group = new InMemoryConsumerGroup({
  groupId:   'orders',
  assignor:  new RangeAssignor(),                  // or RoundRobinAssignor
  partitions: ['p0', 'p1', 'p2', 'p3'],
  sessionTimeoutMs: 30_000,                        // evict members silent >30s
  offsetStore,                                     // T7 — resume on rejoin
  metrics,                                         // T12 — dc_consumer_group_*
});

// Each worker calls group.join() with a stable id (host:pid, UUID, etc.).
const join = await group.join({ memberId: 'worker-7' });
// join.partitions       → partitions assigned to this worker
// join.committedOffsets → ReadonlyMap<partitionId, CommittedOffset | null>
//                         seek your consumer cursor to each offset before
//                         starting to read.

// React to rebalance: re-bind subscriptions when membership changes.
group.on('rebalance', (e) => {
  console.log(`generation ${e.generation}: now own`,
    e.assignment.find(([m]) => m === 'worker-7')?.[1] ?? []);
});

// Periodic liveness — call inside your worker's main loop. Pass-through
// returns the eviction set if any peers timed out.
setInterval(() => group.heartbeat('worker-7'), 10_000);

// On commit-after-process, write to the same offsetStore. Future joiners
// resume from these values automatically.
await offsetStore.commit('orders', 'p0', lastProcessedOffset);

// Voluntary departure during graceful shutdown.
await group.leave('worker-7');
```

**What you get from the composition:**

- `Assignor` decides who gets which partitions. Pure function, deterministic across replicas — pick `RangeAssignor` (Kafka default; contiguous ranges, partition-locality) or `RoundRobinAssignor` (more even, lower locality).
- `OffsetStore` lets a recovering / new member resume from where the last owner committed — `JoinResult.committedOffsets` carries the map. Pass `undefined` to keep the group offset-agnostic.
- `ConsumerGroupMetrics` emits `dc_consumer_group_members{groupId}`, `dc_consumer_group_rebalance_count_total{groupId}`, and `dc_consumer_group_committed_offset{groupId, partitionId}` for dashboards. Pass `undefined` to skip metrics emission.

**Replicated (multi-node) deployments:** swap `InMemoryConsumerGroup` for your own `ConsumerGroup` impl over a real `RaftNode` — submit the four `ConsumerGroupCommand` shapes (`cg-join`, `cg-leave`, `cg-heartbeat`, `cg-rebalance`) into your log; reuse the `ConsumerGroupStateMachine` for apply. The async `ConsumerGroup` interface (`join` / `leave` / `heartbeat` / `current` / `getAssignment` / `on('rebalance')`) is the contract consumers code against either way.

**Fencing token:** `JoinResult.generation` (and `current().generation`) is strictly monotonic — derived from the Raft log index of the rebalance command. Use it to fence stale workers (a worker whose generation is stale in a CAS or a downstream commit MUST be rejected to avoid double-processing).

**Enforcing fencing on offset commits (v0.12.1+):** wrap the `OffsetStore` in a `FencedOffsetStore` and use `commitFenced` instead of `commit`. The decorator tracks the highest-seen generation per `(groupId, partitionId)` and throws `StaleGenerationError` on any stale write — stops an evicted-but-not-yet-aware member from overwriting a newer member's commit. The plain `commit` method remains unfenced for operator-driven offset resets.

```ts
import {
  FencedOffsetStore,
  InMemoryOffsetStore,
  StaleGenerationError,
} from 'distributed-core';

const offsetStore = new FencedOffsetStore(new InMemoryOffsetStore());

// In your worker's commit path, thread the current generation in:
const { generation } = group.current();
try {
  await offsetStore.commitFenced('orders', partitionId, processedOffset, generation);
} catch (e) {
  if (e instanceof StaleGenerationError) {
    // Lost ownership — stop processing this partition; wait for next rebalance.
    return;
  }
  throw e;
}
```

Pass the same `FencedOffsetStore` instance into `InMemoryConsumerGroup`'s `offsetStore?` option so joiners still see resume offsets. The fencing-token tracking is independent of the resume-offset lookup.

**Live `committed_offset` dashboards (v0.12.1+):** wrap the `OffsetStore` in a `MeteredOffsetStore` so every commit updates the `dc_consumer_group_committed_offset{groupId, partitionId}` gauge live. Without this decorator the gauge populates only at member-join time (per `JoinResult.committedOffsets` lookup) and stays stale between joins — operators see "we're at offset 100" while the consumer is actually at 5000. Compose with `FencedOffsetStore` if you want both:

```ts
import {
  FencedOffsetStore,
  MeteredOffsetStore,
  InMemoryOffsetStore,
  ConsumerGroupMetrics,
} from 'distributed-core';

const metrics = new ConsumerGroupMetrics({ registry, groupId: 'orders' });
const offsetStore = new MeteredOffsetStore(
  new FencedOffsetStore(new InMemoryOffsetStore()),
  metrics,
);
```

`MeteredOffsetStore` also fires the gauge after `reset(...)` so operator-driven offset resets show up live on dashboards.

**`dc_consumer_group_lag` is caller-driven (not auto-populated):** lag = `endOfLog - lastReadOffset`; `endOfLog` lives on your queue, not on the consumer group, so the library cannot compute lag without a hook. In your worker's main loop, after each successful read:

```ts
// Inside your consumer worker, after processing a batch:
const lag = (await queue.endOfLog(partitionId)) - lastReadOffset;
metrics.setLag(partitionId, lag);
```

Alternative: wire a periodic tick that reads `OffsetStore.fetch(groupId, partitionId).offset` and subtracts from a queue-side `endOfLog` accessor — same shape, different cadence. The library may ship a `LagComputer` helper in a future release if a consumer asks; for now, the recipe above is the canonical pattern.

### Optional: T17 Replayer for reprocess-after-bugfix

```ts
import { InMemoryReplayLog } from 'distributed-core';

// If your pipeline writes to an append-only event log:
const log = new InMemoryReplayLog<PipelineEvent>();
// (events appended on every state transition)

// Reprocess the last hour after a downstream consumer bug fix:
await log.replay({
  from: { atMs: Date.now() - 60 * 60 * 1_000 },
  concurrency: 4,
  handler: async (env, ctx) => {
    if (ctx.signal.aborted) return;
    await downstream.handle(env.body);
  },
});
```

**Idempotency contract:** the handler MUST be idempotent — replay produces duplicates by design. Caller tracks completion via T7 OffsetStore (or their own bookmark).

### Optional: T14 QuotaManager for multi-tenant

```ts
import { InMemoryQuotaManager } from 'distributed-core';

const quotas = new InMemoryQuotaManager();
await quotas.setQuota('tenant-acme', { produceMsgsPerSec: 100, storageBytes: 10_000_000 });

// On every produce:
const check = await quotas.checkProduce('tenant-acme', 1);
if (!check.allowed) {
  return { error: 'quota-exceeded', retryAfterMs: check.retryAfterMs };
}
// Proceed with enqueue.
```

Per-identity buckets — over-quota on `tenant-acme` does NOT block other tenants. No shared-pool semantics.

### T1 Envelope adoption story (additive)

`Envelope<T>` is an opt-in shape. Existing job/pipeline types keep working; wrap only at the boundary of primitives that consume `Envelope<T>` (T9 DLQ, T13 Inspector, T8 Subscriber via `SubscriberLease<T>`):

```ts
import { wrap, type Envelope } from 'distributed-core';

// Existing internal Job shape — unchanged.
function jobToEnvelope(job: Job): Envelope<Job> {
  return wrap(job, {
    id: job.id,
    now: () => job.enqueuedAtMs,
    attemptCount: job.attempts,
  });
}

// Pass envelopes only to library primitives:
const inspector = new InMemoryQueueInspector<Job>({
  pending: () => sm.getPending().map(jobToEnvelope),
  ...
});
```

Cost: ~15 LOC of adapter per primitive. No state-machine command changes, no schema migration, no rippling effect on the registry surface.

## What this gives you

- **Strong-consistent queue state across the cluster** — no split-brain, no double-leasing
- **Crash-safe** — Raft log persists; restart replays
- **Workers compete safely** — the `'lease'` command is atomic at the Raft layer
- **Visibility timeout** — expired leases are auto-requeued
- **Retry + DLQ** — failures track attempt count; max-attempts route to `failed` map
- **Cluster-coordinated worker pool** — composes with `ResourceRouter` if you want geo-affinity / least-loaded routing
- **Audit log** — `ChangeFeed` if you want it
- **Hinted handoff for failed cross-node sends** — `ClusterConfig.hintedHandoff`
- **Operator visibility** (T9 + T12 + T13) — what's stuck, what's failing, throughput counters
- **Push-style consumers** (T8 + T5) — worker pool, auto-ack, visibility heartbeat
- **Graceful shutdown** (T10 + T11) — k8s preStop integration without lost work
- **Idempotent producers** (T2) — SQS-FIFO-style dedup window
- **Scheduled delivery** (T4) — cron-shaped fanout, time-bucketed work
- **Operator admin** (T15) — declarative queue create / list / alter / delete with lifecycle hooks
- **Multi-tenant quotas** (T14) — per-identity produce / consume / storage caps
- **Replay** (T17) — reprocess-after-bugfix, CQRS read-model rebuilds

## What you DON'T get for free

- **Process isolation** — all workers share the Node process. CPU-heavy or memory-leaking jobs can starve other workers. Run workers as separate processes (each `Cluster.create()` is one node) and let your deployment scheduler handle process lifecycle.
- **Schedule / cron** — top-level cron is out of scope. T4 `DelayedStore` covers per-message scheduled delivery (deliver-at-time semantics); for time-of-day cron-shaped triggers, add an outer ring (cron, Temporal, EventBridge) that POSTs jobs to your trigger endpoint.
- **Job-result store** (T16, parked) — the SM tracks `failed` but not successful job results. Library does NOT yet ship a `KVStore<JobId, Result>` — see [Deferred items](#deferred-items) below for the pull triggers.
- **Multi-region** — for cross-DC, layer `CrossDCReplicator` (v0.8.0 C3) on top.

> Consumer groups + rebalance protocol (T6) shipped in v0.12.0 — see [Optional: T6 ConsumerGroup](#optional-t6-consumergroup-v0120--kafka-shaped-fan-out-with-rebalance--offset-resume) above. The `StickyAssignor` (preserve-prior-assignment) variant is still deferred until a consumer surfaces a partition-affinity ask.

## Deferred items

One lib-expansion-3 task is intentionally NOT shipped — documented here so consumers know what's missing and what triggers its unparking. (T6, originally deferred, shipped in v0.12.0 — see [Optional: T6 ConsumerGroup](#optional-t6-consumergroup-v0120--kafka-shaped-fan-out-with-rebalance--offset-resume).)

### T16 — Job result store (`KVStore<JobId, Result>`)

**Status:** parked (hub#28 closed; gateway team confirmed parking 2026-04-30).

**What it would ship:** `JobResultStore<R>` with `put(jobId, result, { ttlMs })` / `get(jobId, opts)` / `delete(jobId)`. Composes KVStore + U1 TTL.

**Why it's not built yet:** the four design questions need consumer input — lookup latency budget (synchronous Raft read vs eventually-consistent local read), result size envelope (KB / MB / streaming?), TTL semantics (fixed window vs until-claimed-and-acked), schema strictness (typed via U12 schema registry vs opaque blob). All hand-wavable in isolation, all material when a real consumer's request shape is on the table.

**Re-prioritize → P1 immediately when ANY of these fires:**
- (a) Pipeline registry moves to Raft / cluster size ≥ 2 (gateway Phase 4 leaves scoping → active execution).
- (b) Any API consumer adopts a request/response pipeline shape that blocks on run completion.
- (c) Hard crash-isolation lands (pipeline workers move to a separate process that can crash independently of the API process).
- (d) Result-fetch-via-API surfaces as a planned item in any milestone roadmap (v1.5+ / v5.x for the websocket-gateway team).

## Code budget

| Component | Approx. LOC |
|---|---|
| `JobQueueStateMachine` | 200 |
| Worker loop + heartbeat | 80 |
| Expiry sweeper | 50 |
| Trigger / API endpoint | 100 |
| ChangeFeed wiring (optional) | 50 |
| Tests | 400 |
| **Total** | **~900 LOC** |

Compared to bolting on BullMQ/Sidekiq/Temporal: similar code volume, but the queue lives in your cluster's consensus layer. Crash-safe, replicated, no external Redis dependency.

## When to use this vs. external queue (BullMQ/SQS)

**Use this pattern when:**
- You already run a distributed-core cluster
- Your ops team wants fewer moving parts (no external Redis/SQS)
- Strong consistency on queue state matters (no double-leasing under network partition)
- Your job volume fits comfortably in Raft commit throughput (~10–50k commits/sec)

**Use external queue (BullMQ/SQS) when:**
- You need throughput beyond a single Raft group
- You want priorities, delayed jobs, scheduled jobs out of the box
- Your ops team already runs Redis/SQS and the marginal cost is zero
- Your job volume is one-off / low (the Raft setup is overkill)

## Worked example: composing the toolkit end-to-end

`InMemoryBatchedQueue.asSubscribableQueue()` is the canonical adapter — it makes a fully-working in-memory queue (per-item batched enqueue / lease / complete / nack) consumable by a `T8 Subscriber` with no glue code. The integration test at `test/unit/messaging/queue/BatchedQueue.unit.test.ts` exercises the full Subscriber-over-BatchedQueue flow:

```ts
import {
  InMemoryBatchedQueue,
  InMemorySubscriber,
  wrap,
} from 'distributed-core';

const queue = new InMemoryBatchedQueue<JobBody>();
await queue.enqueueBatch([
  wrap({ jobId: 'a' }, { id: 'a' }),
  wrap({ jobId: 'b' }, { id: 'b' }),
  wrap({ jobId: 'c' }, { id: 'c' }),
]);

const seen: string[] = [];
const subscriber = new InMemorySubscriber({
  queue: queue.asSubscribableQueue(),
  handler: async (env) => { seen.push(env.id); },
  concurrency: 2,
  visibilityTimeoutMs: 1_000,
  receiveTimeoutMs: 30,
});
await subscriber.start();
// … wait for queue to drain …
await subscriber.stop({ timeoutMs: 200 });
// seen.sort() === ['a', 'b', 'c']
```

Use this as your starter template; swap `InMemoryBatchedQueue` for your Raft-backed queue once your state machine ships.

## Related

- [`docs/patterns/k8s-prestop-drain.md`](./k8s-prestop-drain.md) — the focused recipe for k8s preStop integration with T8 / T11.
- `examples/cluster-collab-raft/` — minimal Raft cluster bring-up, similar wiring
- `src/cluster/raft/state/RaftStateMachineBase.ts` — base class your SM extends
- `src/persistence/ttl/` — TTL primitive (alternative to in-SM lease tracking)
- `src/messaging/handoff/RetryBackoffQueue.ts` — retry/backoff routing layer (composes with T9 DLQ)
- `src/cluster/changefeed/ChangeFeed.ts` — audit-log composition
- `src/messaging/envelope/Envelope.ts` — T1 standard envelope shape
- `src/messaging/queue/` — all 14 lib-expansion-3 toolkit modules (PauseControl / InflightTracker / drain / Inspector / Notifier / blockingReceive / DeadLetterQueue / Subscriber / DedupStore / IdempotentProducer / BatchedQueue / DelayedStore / DelayedSweeper / QueueAdmin / QuotaManager / Replayer / OffsetStore / QueueMetrics)
