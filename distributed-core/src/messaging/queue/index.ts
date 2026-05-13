/**
 * Queue-shaped messaging primitives (library-expansion-3 / T-series).
 *
 * Small, composable primitives that consumers wire into their queue
 * state machines. The library does NOT ship a job queue; see
 * `docs/patterns/job-queue.md` for how the v0.8 / v0.9 / v0.10 / and
 * expansion-3 primitives compose into one.
 *
 * Currently shipped here:
 *   - T2  — Idempotent producer + DedupStore (SQS-FIFO-style window dedup).
 *   - T3  — Batched send/receive (BatchedQueue contract + reference impl).
 *   - T4  — Delayed delivery (DelayedStore + DelayedSweeper).
 *   - T5  — Notifier + blockingReceive helper (long-polling).
 *   - T7  — Offset commit log (OffsetStore + reference impl).
 *   - T8  — Streaming subscribe (push-style consumer + worker pool).
 *   - T9  — DLQ inspection + redrive (DeadLetterQueue + reference impl).
 *   - T10 — pause/resume per queue (operational kill switch).
 *   - T11 — in-flight tracker + drain helper (graceful shutdown).
 *   - T12 — Standard queue + consumer-group metrics (dc_queue_*, dc_consumer_group_*).
 *   - T13 — queue introspection (paginate / peek / stuck-leases /
 *           summary / failure rollup) + reference QueueInspector.
 *   - T14 — Per-identity quotas / throttling (QuotaManager).
 *   - T15 — declarative queue admin (create/list/describe/alter/delete).
 *   - T17 — replay-from-offset / time-travel reads (Replayer + ReplayLog).
 *   - T6a — Assignor primitives (RangeAssignor + RoundRobinAssignor).
 */

export type {
  MemberId,
  AssignmentPartitionId,
  Assignor,
} from './Assignor';
export { RangeAssignor, RoundRobinAssignor } from './Assignor';

export type {
  CgJoinCommand,
  CgLeaveCommand,
  CgHeartbeatCommand,
  CgRebalanceCommand,
  CgDropGroupCommand,
  ConsumerGroupCommand,
  ConsumerGroupApplyResult,
  ConsumerGroupMemberSnapshot,
  ConsumerGroupSnapshot,
} from './ConsumerGroupStateMachine';
export { ConsumerGroupStateMachine } from './ConsumerGroupStateMachine';

export type {
  MemberJoinSpec,
  JoinResult,
  HeartbeatResult,
  CurrentMembership,
  ConsumerGroupRebalanceEvent,
  ConsumerGroup,
  InMemoryConsumerGroupOptions,
} from './ConsumerGroup';
export { InMemoryConsumerGroup } from './ConsumerGroup';

export type {
  RaftConsumerGroupNode,
  RaftConsumerGroupOptions,
} from './RaftConsumerGroup';
export { RaftConsumerGroup } from './RaftConsumerGroup';

export type {
  Pausable,
  PauseState,
  PauseOptions,
  PauseQueryOptions,
  InMemoryPauseControlOptions,
} from './PauseControl';
export { InMemoryPauseControl } from './PauseControl';

export type {
  InflightTracker,
  InMemoryInflightTrackerOptions,
  WaitForEmptyOptions,
  WaitForEmptyResult,
} from './InflightTracker';
export { InMemoryInflightTracker } from './InflightTracker';

export type {
  Drainable,
  DrainKind,
  DrainOptions,
  DrainResult,
} from './drain';
export { drain } from './drain';

export type {
  LeaseLike,
  DLQEntryLike,
  Redactor,
  Page,
  FailureSummaryEntry,
  FailureSummary,
  QueueSummary,
  PaginatePendingOptions,
  FindStuckLeasesOptions,
  SummarizeQueueArgs,
  AggregateFailuresOptions,
  ListPendingOptions,
  ListInflightOptions,
  StuckLeasesOptions,
  FailureSummaryOptions,
  QueueInspector,
  QueueStateProviders,
} from './Inspector';
export {
  paginatePending,
  peekPending,
  findStuckLeases,
  summarizeQueue,
  aggregateFailures,
  redactPage,
  InMemoryQueueInspector,
} from './Inspector';

export type {
  Notifier,
  NotifyWaitOptions,
  NotifyWaitResult,
  InMemoryNotifierOptions,
} from './Notifier';
export { InMemoryNotifier } from './Notifier';

export type { BlockingReceiveOptions } from './blockingReceive';
export { blockingReceive } from './blockingReceive';

export type {
  AttemptRecord,
  DLQEntry,
  PutOptions,
  DLQFilter,
  DLQListOptions,
  RedriveOptions,
  RedriveResult,
  RedriveAllOptions,
  PurgeAllOptions,
  PurgeResult,
  RedriveSink,
  DeadLetterQueue,
  InMemoryDeadLetterQueueOptions,
} from './DeadLetterQueue';
export { InMemoryDeadLetterQueue } from './DeadLetterQueue';

export type {
  SubscriberLease,
  SubscribableQueue,
  HandlerResult,
  HandlerContext,
  Handler,
  ErrorPhase,
  ErrorContext,
  SubscribeOptions,
  StopOptions,
  StopResult,
  Subscriber,
} from './Subscriber';
export { InMemorySubscriber } from './Subscriber';

export type {
  PutIfAbsentResult,
  DedupStore,
  InMemoryDedupStoreOptions,
} from './DedupStore';
export { InMemoryDedupStore } from './DedupStore';

export type {
  SendAccepted,
  SendDeduped,
  SendResult,
  ProducerSink,
  IdempotentProducer,
  InMemoryIdempotentProducerOptions,
} from './IdempotentProducer';
export { InMemoryIdempotentProducer } from './IdempotentProducer';

export type {
  BatchEnqueueResult,
  BatchCompleteResult,
  BatchLeaseOptions,
  BatchNackOptions,
  BatchLease,
  BatchedQueue,
  InMemoryBatchedQueueOptions,
} from './BatchedQueue';
export { batchEnqueueViaSink, InMemoryBatchedQueue } from './BatchedQueue';

export type { DelayedStore } from './DelayedStore';
export { InMemoryDelayedStore } from './DelayedStore';
export type {
  DelayedSweepResult,
  DelayedSweeperOptions,
} from './DelayedSweeper';
export { DelayedSweeper } from './DelayedSweeper';

export type {
  QueueConfig,
  QueueDescriptor,
  DeleteOptions,
  AdminResult,
  DeleteResult,
  QueueLifecycle,
  QueueAdmin,
  InMemoryQueueAdminOptions,
} from './QueueAdmin';
export { InMemoryQueueAdmin } from './QueueAdmin';

export type {
  QuotaLimits,
  QuotaUsage,
  QuotaRow,
  QuotaCheckResult,
  StorageCheckResult,
  QuotaManager,
  InMemoryQuotaManagerOptions,
} from './QuotaManager';
export { InMemoryQuotaManager } from './QuotaManager';

export type {
  OffsetSpec,
  ReplayContext,
  ReplayOptions,
  ReplayResult,
  Replayer,
  ReplayLog,
  InMemoryReplayLogOptions,
} from './Replayer';
export { InMemoryReplayLog } from './Replayer';

export type {
  OffsetPartitionId,
  CommittedOffset,
  OffsetResetTarget,
  LatestOffsetResolver,
  OffsetStore,
  InMemoryOffsetStoreOptions,
} from './OffsetStore';
export {
  InMemoryOffsetStore,
  FencedOffsetStore,
  StaleGenerationError,
  MeteredOffsetStore,
} from './OffsetStore';

export type {
  QueueMetricsOptions,
  ConsumerGroupMetricsOptions,
} from './QueueMetrics';
export {
  QueueMetrics,
  ConsumerGroupMetrics,
  QUEUE_METRIC_NAMES,
  CONSUMER_GROUP_METRIC_NAMES,
  OLDEST_PENDING_AGE_NONE,
} from './QueueMetrics';
