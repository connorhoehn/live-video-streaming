// src/applications/pipeline/PipelineModule.ts
//
// ApplicationModule implementation for pipeline execution.
// Extends ApplicationModule; declares resource type 'pipeline-run'; owns runs
// via the cluster's identity (ownerNodeId from ClusterManager.localNodeId).
//
// Phase 3 integration: this module is meant to be instantiated per-node inside
// a createCluster() call, then wired to the gateway's WebSocket bridge for
// real-time event forwarding to the frontend.
//
// NEW EXPORTS REQUIRED IN `src/index.ts` (intentionally NOT edited here):
//   - `PipelineRunResult` from `./applications/pipeline/types` (DC-5)
//   - `EntityNotFoundError` from `./common/errors` (already re-exported)
// `awaitRun`'s return type and its rejection error are part of the package's
// public surface; until the index re-exports `PipelineRunResult` directly,
// consumers can import it from `distributed-core/src/applications/pipeline/types`.
//
// DC-3: `PipelineModule.createResource()` forwards
// `this.pipelineConfig.checkpointEveryN` to
// `PipelineExecutorOptions.checkpointEveryN` so the module-level config
// knob drives executor behaviour. The executor defaults to `1` (every step)
// when the value is not supplied.

import { ApplicationModule } from '../ApplicationModule';
import {
  ApplicationModuleConfig,
  ApplicationModuleContext,
  ApplicationModuleMetrics,
  ApplicationModuleDashboardData,
  ScalingStrategy,
} from '../types';
import {
  ResourceMetadata,
  ResourceTypeDefinition,
  ResourceState,
  ResourceHealth,
  DistributionStrategy,
} from '../../cluster/resources/types';
import { EventBus, BusEvent } from '../../messaging/EventBus';
import type { EventBusCompactionOptions } from '../../messaging/EventBus';
import { PubSubManager } from '../../gateway/pubsub/PubSubManager';
import { EntityNotFoundError } from '../../common/errors';
import { MetricsRegistry } from '../../monitoring/metrics/MetricsRegistry';
import { PipelineExecutor, PipelineExecutorOptions, ApprovalAuthorizer } from './PipelineExecutor';
import { LLMClient } from './LLMClient';
import type {
  ApprovalNodeData,
  BreakpointAction,
  ContextPatch,
  PatchResult,
  PipelineDefinition,
  PipelineEventMap,
  PipelineRun,
  PipelineRunResult,
} from './types';

export type { BusEvent };

// ---------------------------------------------------------------------------
// Pipeline-run resource metadata
// ---------------------------------------------------------------------------

export interface PipelineRunResource extends ResourceMetadata {
  resourceType: 'pipeline-run';
  applicationData: {
    runId: string;
    pipelineId: string;
    pipelineVersion: number;
    status: PipelineRun['status'];
    startedAt: string;
    completedAt?: string;
    durationMs?: number;
    ownerNodeId: string;
  };
}

// ---------------------------------------------------------------------------
// Pending approval row — structured view of approvals awaiting decision
// ---------------------------------------------------------------------------

export interface PendingApprovalRow {
  runId: string;
  stepId: string;
  pipelineId: string;
  approvers: ApprovalNodeData['approvers'];
  message?: string;
  /** ISO 8601 — drives frontend sort and "waiting Xm" label. */
  requestedAt: string;
}

// ---------------------------------------------------------------------------
// Module configuration
// ---------------------------------------------------------------------------

export interface PipelineModuleConfig extends ApplicationModuleConfig {
  /**
   * LLM client used by every executor for pipeline "llm" node execution.
   * distributed-core ships only the LLMClient interface; concrete vendor
   * implementations (Anthropic, Bedrock, OpenAI, fixture/replay, …) live
   * in the consuming project. Pass a FixtureLLMClient for tests.
   */
  llmClient: LLMClient;
  /** Number of runs kept in the active map before eviction. Default: 1000. */
  maxActiveRuns?: number;
  /**
   * H2 fix: maximum number of completed-run snapshots to keep in memory.
   * Once exceeded, the oldest entry (FIFO, Map insertion order) is evicted.
   * `getRun()` returns null cleanly for evicted runs.
   * Default: 1000.
   */
  maxCompletedRuns?: number;
  /** Checkpoint every N events emitted per run. Default: 10. */
  checkpointEveryN?: number;
  /**
   * PubSub topic for the pipeline EventBus. When unset, defaults to
   * `pipeline.events.${context.clusterManager.localNodeId}` so that two
   * PipelineModule instances in the same process don't observe each
   * other's events. Pass an explicit value to share a topic intentionally.
   */
  eventBusTopic?: string;
  /**
   * WAL file path for the pipeline EventBus. Set to enable durability and replay.
   * Default: undefined (in-memory only, suitable for tests and single-node demos).
   */
  walFilePath?: string;
  /**
   * DC-11: Optional authorization hook forwarded to every executor's
   * `resolveApproval`. Returning `false` (or a `Promise<false>`) causes
   * the call to throw `UnauthorizedApprovalError`. When unset, the
   * executor performs no authorization and preserves historical behaviour.
   *
   * The hook is the right place to plug in role/team/membership checks;
   * the executor remains intentionally policy-free.
   */
  authorizeApproval?: ApprovalAuthorizer;
  /**
   * Base URL for the social-api. When set, action nodes make real HTTP calls
   * to post comments, update documents, and send notifications.
   * Example: `http://localhost:3001`
   */
  actionApiBaseUrl?: string;

  /**
   * DC-8: maximum time (ms) `onStop()` will wait for in-flight runs to reach
   * a terminal state after they have been signalled to cancel, before tearing
   * down the EventBus. Without this grace window the EventBus is stopped
   * immediately after `executor.cancel()` returns, which can drop the
   * `pipeline:run:cancelled` event for runs whose terminal emission lands on
   * a later microtask.
   *
   * If any runs are still in-flight after the grace window, their runIds are
   * logged at `warn` and the EventBus is torn down anyway — `stop()` must
   * never block forever on a stuck run.
   *
   * Default: 5000 (5 seconds).
   */
  onStopGraceMs?: number;

  /**
   * Optional metrics registry. When provided, run-level counters
   * (`pipeline.run.started`, `pipeline.run.completed`, `pipeline.run.failed`,
   * `pipeline.run.cancelled`) are forwarded to it in addition to the internal
   * tracker. See FR-1 in the integration roadmap.
   */
  metrics?: MetricsRegistry;

  // -------------------------------------------------------------------------
  // EventBus configuration passthrough
  //
  // Until these fields existed, the only way to configure the pipeline
  // EventBus from outside this module was `eventBusTopic` + `walFilePath`.
  // Anything else accepted by `EventBusConfig` (deadLetterHandler, metrics,
  // walSyncIntervalMs, autoCompactIntervalMs, autoCompactOptions) had to be
  // achieved by overriding EventBus construction — which is private. These
  // four fields close that gap by threading the underlying knobs through to
  // `new EventBus<PipelineEventMap>(...)` in `onInitialize()`. They have no
  // effect when their corresponding EventBus precondition isn't met (e.g.
  // auto-compaction is a no-op without `walFilePath`).
  // -------------------------------------------------------------------------

  /**
   * Optional dead-letter handler invoked when a subscriber throws or a
   * publish path fails. Receives the offending event and the underlying
   * error. Default: errors are swallowed silently.
   */
  eventBusDeadLetterHandler?: (event: BusEvent, error: Error) => void;

  /**
   * Optional metrics registry forwarded into the underlying EventBus for
   * bus-level counters (publish/subscribe/replay/compaction). Distinct from
   * the run-level `metrics` field above; both can be set independently.
   * Default: no bus-level metrics emitted.
   */
  eventBusMetrics?: MetricsRegistry;

  /**
   * Optional WAL fsync cadence (ms). Lower values = stronger durability,
   * higher values = lower I/O. Set to 0 for manual sync. Forwarded as
   * `EventBusConfig.walSyncIntervalMs`. Default: 1000.
   */
  eventBusWalSyncIntervalMs?: number;

  /**
   * Optional auto-compaction interval (ms). When set AND `walFilePath` is
   * also configured, the bus runs `compact()` on this interval to bound
   * WAL growth. Default: undefined (manual compaction only).
   */
  eventBusAutoCompactIntervalMs?: number;

  /**
   * Optional compaction options applied at each auto-compaction tick.
   * Default: `{ keepLastNPerType: 100 }` (EventBus default).
   */
  eventBusAutoCompactOptions?: EventBusCompactionOptions;
}

// ---------------------------------------------------------------------------
// Internal metrics state
// ---------------------------------------------------------------------------

interface PipelineMetricsState {
  runsStarted: number;
  runsCompleted: number;
  runsFailed: number;
  runsCancelled: number;
  llmTokensIn: number;
  llmTokensOut: number;
  totalDurationMs: number;
  completedCount: number;
  startedAt: number;
  /** DC-14: aggregate first-token-latency tracker. */
  firstTokenLatencyMsTotal: number;
  firstTokenLatencyMsCount: number;
}

// ---------------------------------------------------------------------------
// PipelineModule
// ---------------------------------------------------------------------------

export class PipelineModule extends ApplicationModule {
  /** Map of runId → executor for in-flight runs owned by this node. */
  private readonly activeExecutors = new Map<string, PipelineExecutor>();

  /** Completed run snapshots kept for dashboard queries. */
  private readonly completedRuns = new Map<string, PipelineRun>();

  /**
   * DC-5: cached terminal-state results, keyed by runId. Populated when a run
   * reaches a terminal state so `awaitRun(terminalId)` resolves / rejects
   * immediately based on the cached status without needing to register on
   * the executor (which has been disposed by then). Entries are evicted in
   * lock-step with `completedRuns` to keep both maps bounded.
   */
  private readonly terminalRunResults = new Map<
    string,
    { status: 'completed' | 'failed' | 'cancelled'; result: PipelineRunResult; error?: Error }
  >();

  /**
   * DC-8: tracker of in-flight `executor.run()` promises so `onStop()` can
   * await them under a grace window before tearing down the EventBus. The
   * promise resolves with the terminal `PipelineRunResult` for both
   * happy-path and cancellation; failures resolve too (we just want to
   * observe completion, not propagate).
   */
  private readonly inFlightRunPromises = new Map<string, Promise<void>>();

  /**
   * hub#2222: executors retained after a `failed` terminal state so
   * `resumeFromStep(runId, ...)` can rewind and replay them. Populated by
   * `finaliseRun` when the terminal status is `failed`; drained on the
   * next terminal transition (the resumed run either completes / is
   * cancelled / re-fails). Distinct from `activeExecutors` so dashboards,
   * `listActiveRuns`, and `runsActive` metrics keep treating the run as
   * terminal — only `resumeFromStep` reaches into this map.
   */
  private readonly resumableExecutors = new Map<string, PipelineExecutor>();

  /** EventBus for WAL-backed, cluster-visible pipeline events. */
  private eventBus!: EventBus<PipelineEventMap>;

  /** LLM client injected into every executor. */
  private readonly llmClient: LLMClient;

  private readonly pipelineConfig: PipelineModuleConfig;

  /** H2 fix: cap on completedRuns entries; oldest entry evicted when exceeded. */
  private readonly maxCompletedRuns: number;

  /** DC-8: maximum wait for in-flight runs during onStop. Default: 5000 ms. */
  private readonly onStopGraceMs: number;

  /** Optional consumer-supplied metrics registry. */
  private readonly metricsRegistry?: MetricsRegistry;

  private metrics: PipelineMetricsState = {
    runsStarted: 0,
    runsCompleted: 0,
    runsFailed: 0,
    runsCancelled: 0,
    llmTokensIn: 0,
    llmTokensOut: 0,
    totalDurationMs: 0,
    completedCount: 0,
    startedAt: Date.now(),
    firstTokenLatencyMsTotal: 0,
    firstTokenLatencyMsCount: 0,
  };

  constructor(config: PipelineModuleConfig) {
    super({
      ...config,
      resourceTypes: ['pipeline-run'],
    });
    this.pipelineConfig = config;
    this.llmClient = config.llmClient;
    this.maxCompletedRuns = config.maxCompletedRuns ?? 1000;
    this.onStopGraceMs = config.onStopGraceMs ?? 5000;
    this.metricsRegistry = config.metrics;
  }

  // -------------------------------------------------------------------------
  // ApplicationModule lifecycle
  // -------------------------------------------------------------------------

  protected async onInitialize(context: ApplicationModuleContext): Promise<void> {
    this.log('info', 'Initializing PipelineModule');

    // Create the EventBus backed by the node's PubSub.
    // The PubSubManager is accessible via the underlying node's pubsub — we
    // pull it off the ClusterManager here since the context doesn't surface it
    // directly. At module initialization time, the caller must have set
    // context.configuration.pubsub to the node's PubSubManager.
    const pubsub = context.configuration['pubsub'] as PubSubManager | undefined;
    if (!pubsub) {
      throw new Error(
        'PipelineModule requires context.configuration.pubsub (PubSubManager). ' +
        'Pass it when constructing the ApplicationModuleContext.',
      );
    }

    const localNodeId = context.clusterManager.localNodeId;

    this.eventBus = new EventBus<PipelineEventMap>(pubsub, localNodeId, {
      // techdebt 2.3 — node-scope the default topic. Two PipelineModule
      // instances in the same process (sequential bootstraps in one Jest
      // run, multi-node test harnesses) previously shared the global
      // `'pipeline.events'` topic and observed each other's events via the
      // in-memory pubsub. Scoping by localNodeId removes that hazard.
      // Existing callers passing an explicit `eventBusTopic` are
      // unaffected.
      topic: this.pipelineConfig.eventBusTopic ?? `pipeline.events.${localNodeId}`,
      walFilePath: this.pipelineConfig.walFilePath,
      // EventBus passthrough fields (added by U1). Each is `undefined` by
      // default — EventBus treats undefined as "use the built-in default,"
      // so omitting them produces no behavioral change for existing callers.
      walSyncIntervalMs: this.pipelineConfig.eventBusWalSyncIntervalMs,
      deadLetterHandler: this.pipelineConfig.eventBusDeadLetterHandler,
      metrics: this.pipelineConfig.eventBusMetrics,
      autoCompactIntervalMs: this.pipelineConfig.eventBusAutoCompactIntervalMs,
      autoCompactOptions: this.pipelineConfig.eventBusAutoCompactOptions,
    });
    await this.eventBus.start();
    this.log('info', 'Pipeline EventBus started');

    // Subscribe to resource:orphaned events on the ResourceRouter — emitted
    // when the owner node of a run has left the cluster. The surviving node
    // that processes this event should resume from the latest checkpoint.
    // Since the ResourceRouter is not directly exposed through context, we
    // listen via the ClusterManager's member-left event as a lightweight proxy.
    context.clusterManager.on('member-left', (nodeId: string) => {
      this.handleOrphanedNodeRuns(nodeId).catch((err: unknown) => {
        this.log('error', `Error handling orphaned runs from node ${nodeId}`, err);
      });
    });

    this.log('info', 'PipelineModule initialized');
  }

  protected async onStart(): Promise<void> {
    this.log('info', 'PipelineModule started');

    // v0.4.0: register the 'pipeline-run' resource type with the registry
    // so DC-4 orphan handling can locate runs via getResourcesByNode.
    // Guarded — consumers wiring a no-op stub registry get a silent skip
    // and the v0.3.9 fallback path still applies.
    const registry = this.context.resourceRegistry;
    if (typeof registry?.registerResourceType === 'function') {
      try {
        registry.registerResourceType({
          typeName: 'pipeline-run',
          version: '1.0.0',
          defaultCapacity: {},
          capacityCalculator: () => 1,
          healthChecker: () => 'HEALTHY' as never,
          performanceMetrics: ['runs_active', 'runs_completed'],
          defaultDistributionStrategy: 'LEAST_LOADED' as never,
          distributionConstraints: [],
          serialize: (r: { resourceId: string; resourceType: string; nodeId: string; timestamp: number }) =>
            ({ resourceId: r.resourceId, resourceType: r.resourceType, nodeId: r.nodeId, timestamp: r.timestamp }),
          deserialize: (d: unknown) => d as never,
        });
      } catch (err: unknown) {
        // Idempotency: the type may have been registered by an earlier
        // module instance against the same registry. Treat that as
        // success — keep the type definition stable.
        this.log('debug', `pipeline-run type registration: ${(err as Error)?.message ?? err}`);
      }
    }
  }

  protected async onStop(): Promise<void> {
    this.log('info', 'Stopping PipelineModule — cancelling active runs');

    // DC-8: snapshot the in-flight run promises before issuing cancels so we
    // can await terminal emission under a bounded grace window. Without this,
    // `executor.cancel()` returns synchronously but `pipeline:run:cancelled`
    // is emitted on a later microtask — stopping the EventBus immediately
    // can drop that event.
    const awaiters: Array<Promise<void>> = [];
    const runIds: string[] = [];
    for (const [runId, executor] of this.activeExecutors) {
      this.log('info', `Cancelling run ${runId} on shutdown`);
      const inFlight = this.inFlightRunPromises.get(runId);
      if (inFlight) {
        awaiters.push(inFlight);
        runIds.push(runId);
      }
      executor.cancel();
    }

    if (awaiters.length > 0) {
      // Race the run-promise barrier against the configured grace window so a
      // stuck run (e.g. an LLM provider that ignores the abort signal) cannot
      // wedge stop() forever.
      //
      // Per-awaiter `settled` flags let the warning below identify the
      // genuinely-stuck runIds, independent of whether the terminal-event
      // subscriber has had a chance to drain `activeExecutors`.
      const grace = this.onStopGraceMs;
      const settledFlags = runIds.map(() => false);
      const taggedAwaiters = awaiters.map((p, i) => p.then(
        () => { settledFlags[i] = true; },
        () => { settledFlags[i] = true; },
      ));

      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<'timeout'>((resolve) => {
        timeoutHandle = setTimeout(() => resolve('timeout'), grace);
      });
      const settled = Promise.all(taggedAwaiters).then(() => 'settled' as const);
      const winner = await Promise.race([settled, timeout]);
      if (timeoutHandle) clearTimeout(timeoutHandle);

      if (winner === 'timeout') {
        const stuck = runIds.filter((_id, i) => !settledFlags[i]);
        if (stuck.length > 0) {
          this.log(
            'warn',
            `onStop grace window of ${grace}ms elapsed with ${stuck.length} run(s) still in-flight — tearing down EventBus anyway. runIds: ${stuck.join(', ')}`,
          );
        }
      }
    }

    this.activeExecutors.clear();
    this.inFlightRunPromises.clear();

    if (this.eventBus?.isStarted()) {
      await this.eventBus.stop();
    }

    this.log('info', 'PipelineModule stopped');
  }

  protected async onConfigurationUpdate(_newConfig: ApplicationModuleConfig): Promise<void> {
    this.log('info', 'PipelineModule configuration updated');
  }

  protected getResourceTypeDefinitions(): ResourceTypeDefinition[] {
    return [
      {
        typeName: 'pipeline-run',
        version: '1.0.0',
        defaultCapacity: {
          totalCapacity: this.pipelineConfig.maxActiveRuns ?? 1000,
          availableCapacity: this.pipelineConfig.maxActiveRuns ?? 1000,
          reservedCapacity: 0,
        },
        capacityCalculator: (_metadata: ResourceMetadata) => 1,
        healthChecker: (_resource: ResourceMetadata) => ResourceHealth.HEALTHY,
        performanceMetrics: ['runsStarted', 'runsCompleted', 'runsFailed', 'avgDurationMs'],
        defaultDistributionStrategy: DistributionStrategy.LEAST_LOADED,
        distributionConstraints: [],
        serialize: (resource: ResourceMetadata) => JSON.stringify(resource),
        deserialize: (data: unknown) => JSON.parse(data as string) as ResourceMetadata,
      },
    ];
  }

  // -------------------------------------------------------------------------
  // Resource management
  // -------------------------------------------------------------------------

  /**
   * Start a new pipeline run.
   *
   * `metadata.applicationData` must contain:
   *   - `definition`: PipelineDefinition
   *   - `triggerPayload?`: Record<string, unknown>
   *   - `failureRateLLM?`: number (0–1, for testing)
   *   - `failureRateOther?`: number (0–1, for testing)
   *   - `speedMultiplier?`: number (for testing — 0.02 = 50x faster)
   */
  async createResource(metadata: Partial<ResourceMetadata>): Promise<ResourceMetadata> {
    const appData = (metadata.applicationData ?? {}) as Record<string, unknown>;
    const definition = appData['definition'] as PipelineDefinition | undefined;
    if (!definition) {
      throw new Error('createResource: metadata.applicationData.definition (PipelineDefinition) is required');
    }

    const triggerPayload = (appData['triggerPayload'] as Record<string, unknown> | undefined) ?? {};
    const failureRateLLM = (appData['failureRateLLM'] as number | undefined) ?? 0;
    const failureRateOther = (appData['failureRateOther'] as number | undefined) ?? 0;
    const speedMultiplier = (appData['speedMultiplier'] as number | undefined) ?? 1.0;
    const breakpoints = (appData['breakpoints'] as string[] | undefined) ?? [];

    const localNodeId = this.context.clusterManager.localNodeId;

    const executorOpts: PipelineExecutorOptions = {
      definition,
      ownerNodeId: localNodeId,
      llmClient: this.llmClient,
      eventBus: this.eventBus,
      triggerPayload,
      failureRateLLM,
      failureRateOther,
      speedMultiplier,
      breakpoints,
      // DC-11: forward the optional authorization hook from module config.
      authorizeApproval: this.pipelineConfig.authorizeApproval,
      // DC-3: forward the checkpoint cadence (default 1 = every step).
      checkpointEveryN: this.pipelineConfig.checkpointEveryN,
      actionApiBaseUrl: this.pipelineConfig.actionApiBaseUrl,
    };

    const executor = new PipelineExecutor(executorOpts);
    const runId = executor.runId;

    this.activeExecutors.set(runId, executor);
    this.metrics.runsStarted++;
    this.metricsRegistry?.counter('pipeline.run.started.count', { pipelineId: definition.id }).inc();

    const resource: PipelineRunResource = {
      resourceId: runId,
      resourceType: 'pipeline-run',
      nodeId: localNodeId,
      timestamp: Date.now(),
      capacity: { current: 1, maximum: 1, unit: 'run' },
      performance: { latency: 0, throughput: 0, errorRate: 0 },
      distribution: { shardCount: 1, replicationFactor: 1 },
      applicationData: {
        runId,
        pipelineId: definition.id,
        pipelineVersion: definition.publishedVersion ?? definition.version,
        status: 'running',
        startedAt: new Date().toISOString(),
        ownerNodeId: localNodeId,
      },
      state: ResourceState.ACTIVE,
      health: ResourceHealth.HEALTHY,
    };

    // v0.4.0: register the run with the resource registry so DC-4 orphan
    // handling and any consumer-side query (e.g. router.getOwnedByNode)
    // can locate it. Guarded — consumers without a real registry rely on
    // the v0.3.9 local-state fallback path in handleOrphanedNodeRuns.
    const registry = this.context.resourceRegistry;
    if (typeof registry?.createResource === 'function') {
      try {
        await registry.createResource(resource as never);
      } catch (err: unknown) {
        this.log('warn', `Failed to register pipeline-run ${runId} in resource registry: ${(err as Error)?.message ?? err}`);
        // Don't fail the run if registration fails — fallback path covers it.
      }
    }

    // hub#2222: subscription wiring extracted into `wireRunSubscriptions` so
    // `resumeFromStep` can re-attach a fresh set after a failed run terminates
    // (the original set is dropped via `cleanupSubs` on the failed event).
    this.wireRunSubscriptions(runId, definition.id);

    // Fire-and-forget: run() returns a Promise that resolves when the run
    // reaches a terminal state. We don't await it here so createResource()
    // returns immediately. Callers can observe progress via the EventBus,
    // or call `awaitRun(runId)` (DC-5) to await the terminal status
    // synchronously without going through the bus.
    //
    // DC-8: we record the run() promise on `inFlightRunPromises` so `onStop()`
    // can await terminal emission under a bounded grace window before
    // tearing the EventBus down.
    const runPromise = executor
      .run()
      .then(() => undefined)
      .catch((err: unknown) => {
        this.log('error', `Unhandled error in run ${runId}`, err);
      });
    this.inFlightRunPromises.set(runId, runPromise);

    this.log('info', `Pipeline run ${runId} started on node ${localNodeId}`);
    return resource;
  }

  /**
   * DC-5: await the terminal status of a run that was started via
   * `createResource()`. Resolves with the `PipelineRunResult` when the run
   * reaches `completed` or `cancelled`; rejects with the run's error when it
   * reaches `failed`.
   *
   * We chose to expose this as an additive method rather than widening
   * `createResource()` to return `{ resource, runResult }` because that
   * would force every existing consumer to update its destructure. Callers
   * who don't care about completion just continue ignoring the return —
   * the fire-and-forget call site is preserved unchanged.
   *
   * Behavioural contracts (DC-5 acceptance):
   *   - Unknown runId → throws `EntityNotFoundError`.
   *   - Already-terminal runId → resolves / rejects on the next microtask
   *     using the cached terminal status.
   *   - In-flight runId → resolves / rejects when the executor's terminal
   *     transition fires (one of `_completeRun` / `_failRun` / `_cancelRun`
   *     in `PipelineExecutor`).
   *
   * The method is intentionally per-runId (not a bulk wait) so callers can
   * compose with `Promise.all` over a set of runs they care about.
   */
  async awaitRun(runId: string): Promise<PipelineRunResult> {
    // Already-terminal: replay the cached status without touching the
    // executor (which has been removed from `activeExecutors`).
    const cached = this.terminalRunResults.get(runId);
    if (cached) {
      if (cached.status === 'failed') {
        throw cached.error ?? new Error('pipeline run failed');
      }
      return cached.result;
    }

    const executor = this.activeExecutors.get(runId);
    if (!executor) {
      // Not in-flight, not in the terminal-results cache, and not in the
      // legacy `completedRuns` snapshot map — genuinely unknown to this node.
      const completed = this.completedRuns.get(runId);
      if (completed) {
        // A run that completed before the terminal-results cache was wired —
        // synthesize the right shape from the snapshot status.
        return this.synthesizeTerminalFromSnapshot(completed);
      }
      throw new EntityNotFoundError(runId);
    }

    return executor.registerAwaiter(runId);
  }

  /**
   * Defensive fallback for `awaitRun` when a `completedRuns` snapshot exists
   * but no `terminalRunResults` cache entry was written (e.g. the run
   * finished before this method was introduced, or the cache was evicted
   * while the `completedRuns` snapshot was preserved). Re-derives the
   * resolution based on `run.status`.
   */
  private synthesizeTerminalFromSnapshot(run: PipelineRun): PipelineRunResult {
    if (run.status === 'failed') {
      const message = run.error?.message ?? 'pipeline run failed';
      const err = new Error(message);
      (err as Error & { runId?: string; nodeId?: string }).runId = run.id;
      if (run.error?.nodeId) (err as Error & { runId?: string; nodeId?: string }).nodeId = run.error.nodeId;
      throw err;
    }
    return run;
  }

  async scaleResource(_resourceId: string, _strategy: ScalingStrategy): Promise<void> {
    // Pipeline runs are not scalable in the traditional sense; this is a no-op.
    this.log('info', `scaleResource called (no-op for pipeline-run)`);
  }

  async deleteResource(resourceId: string): Promise<void> {
    const executor = this.activeExecutors.get(resourceId);
    if (executor) {
      executor.cancel();
    }
    this.activeExecutors.delete(resourceId);
    this.completedRuns.delete(resourceId);
    this.log('info', `Pipeline run ${resourceId} deleted`);
  }

  // -------------------------------------------------------------------------
  // Orphan handling
  // -------------------------------------------------------------------------

  /**
   * Called when a cluster member leaves. Queries the resource registry for
   * resources owned by the departed node, emits `pipeline:run:orphaned` for
   * each, and emits `pipeline:run:reassigned` with the deterministically
   * selected new owner among the surviving alive members. (DC-4.)
   *
   * Selection is deterministic: hash(`resourceId`) modulo the sorted alive
   * member list. Equivalent in spirit to `ResourceRouter.selectNode` —
   * stand-in until the module is wired with a real `ResourceRouter` reference.
   * Every surviving node runs the same selection, so exactly one node will
   * see itself as the new owner.
   *
   * The previous implementation scanned only the local `completedRuns` map
   * and always reported the departed node as both `from` and `to`. Both are
   * now fixed: we query the registry first (with a local-state fallback),
   * and `to` carries the real new-owner nodeId.
   */
  private async handleOrphanedNodeRuns(departedNodeId: string): Promise<void> {
    this.log('warn', `Node ${departedNodeId} left the cluster — scanning for orphaned runs`);

    const at = new Date().toISOString();

    // DC-4 (v0.3.8): preferred source — query the resource registry. Returns
    // every resource currently attributed to `departedNodeId`, regardless of
    // which node observed it. Production wiring with PipelineModule
    // populating the registry is a v0.4.0 task; until then, the registry is
    // typically empty for pipeline-run resources, and we need a fallback.
    const registryHits = (
      typeof this.context.resourceRegistry?.getResourcesByNode === 'function'
        ? this.context.resourceRegistry.getResourcesByNode(departedNodeId)
        : []
    ).filter((r: { resourceType: string }) => r.resourceType === 'pipeline-run');

    // DC-4 hotfix (v0.3.9): fall back to scanning local state when the
    // registry has no pipeline-run resources for the departed node. Covers:
    //   - tests with a no-op resourceRegistry mock (integration test scenario 10)
    //   - production deployments where PipelineModule.createResource() does
    //     not yet register runs in the resource registry (v0.4.0 wiring task)
    // The fallback walks activeExecutors (in-flight runs we know about) and
    // completedRuns (terminal runs we own that the cluster might still
    // attribute to the departed node).
    let orphanedRunIds: string[] = registryHits.map((r: { resourceId: string }) => r.resourceId);
    if (orphanedRunIds.length === 0) {
      const fromActive = Array.from(this.activeExecutors.entries())
        .filter(([_, exec]) =>
          (exec as unknown as { ownerNodeId?: string }).ownerNodeId === departedNodeId,
        )
        .map(([runId]) => runId);
      const fromCompleted = Array.from(this.completedRuns.entries())
        .filter(([_, run]) => run.ownerNodeId === departedNodeId)
        .map(([runId]) => runId);
      orphanedRunIds = [...fromActive, ...fromCompleted];
    }

    if (orphanedRunIds.length === 0) {
      this.log('info', `No pipeline-run resources found for departed node ${departedNodeId}`);
      return;
    }

    // Build the sorted alive-member list. Skip the departed node so we don't
    // re-elect them as owner if registry propagation lags. Sort gives all
    // surviving nodes the same deterministic view for selection.
    const aliveMembers =
      typeof this.context.clusterManager?.getAliveMembers === 'function'
        ? this.context.clusterManager.getAliveMembers()
        : [];
    const aliveNodeIds = aliveMembers
      .map((m: { id: string }) => m.id)
      .filter((id: string) => id !== departedNodeId)
      .sort();

    for (const runId of orphanedRunIds) {

      // DC-4: pick the new owner via deterministic hashing across alive
      // members. If no alive members remain (shouldn't normally happen
      // since the receiving module is itself a member), fall back to the
      // local node so the event still carries a usable target.
      const newOwner =
        aliveNodeIds.length > 0
          ? aliveNodeIds[stableHash(runId) % aliveNodeIds.length]
          : this.context.clusterManager.localNodeId;

      // Dual-emit: canonical colon form + deprecated dot form.
      await this.eventBus.publish('pipeline:run:orphaned', {
        runId,
        previousOwner: departedNodeId,
        at,
      });
      await this.eventBus.publish('pipeline.run.orphaned', {
        runId,
        previousOwner: departedNodeId,
        at,
      });
      await this.eventBus.publish('pipeline:run:reassigned', {
        runId,
        from: departedNodeId,
        to: newOwner,
        at,
      });
      await this.eventBus.publish('pipeline.run.reassigned', {
        runId,
        from: departedNodeId,
        to: newOwner,
        at,
      });
      this.log('warn', `Run ${runId} orphaned from node ${departedNodeId} -> ${newOwner}`);
    }
  }

  // -------------------------------------------------------------------------
  // Metrics and dashboard
  // -------------------------------------------------------------------------

  async getMetrics(): Promise<ApplicationModuleMetrics & {
    runsStarted: number;
    runsCompleted: number;
    runsFailed: number;
    runsActive: number;
    runsAwaitingApproval: number;
    avgDurationMs: number;
    llmTokensIn: number;
    llmTokensOut: number;
    /** DC-14: average wall-clock time from LLM `stream:opened` to first token. */
    avgFirstTokenLatencyMs: number;
    /** DC-15: ISO 8601 timestamp companion to the existing epoch `timestamp`. */
    asOf: string;
  }> {
    const avgDurationMs =
      this.metrics.completedCount > 0
        ? this.metrics.totalDurationMs / this.metrics.completedCount
        : 0;

    const uptimeMs = Date.now() - this.metrics.startedAt;
    const errorRate =
      this.metrics.runsStarted > 0
        ? this.metrics.runsFailed / this.metrics.runsStarted
        : 0;

    let runsAwaitingApproval = 0;
    for (const exec of this.activeExecutors.values()) {
      runsAwaitingApproval += exec.getPendingApprovalCount();
    }

    const avgFirstTokenLatencyMs =
      this.metrics.firstTokenLatencyMsCount > 0
        ? this.metrics.firstTokenLatencyMsTotal / this.metrics.firstTokenLatencyMsCount
        : 0;

    const nowMs = Date.now();
    return {
      moduleId: this.config.moduleId,
      timestamp: nowMs,
      asOf: new Date(nowMs).toISOString(),
      state: this.state,
      resourceCounts: {
        'pipeline-run': this.activeExecutors.size + this.completedRuns.size,
      },
      performance: {
        requestsPerSecond: this.metrics.runsStarted / Math.max(1, uptimeMs / 1000),
        averageLatency: avgDurationMs,
        errorRate,
        uptime: uptimeMs,
      },
      // Pipeline-specific
      runsStarted: this.metrics.runsStarted,
      runsCompleted: this.metrics.runsCompleted,
      runsFailed: this.metrics.runsFailed,
      runsActive: this.activeExecutors.size,
      runsAwaitingApproval,
      avgDurationMs,
      llmTokensIn: this.metrics.llmTokensIn,
      llmTokensOut: this.metrics.llmTokensOut,
      avgFirstTokenLatencyMs,
    };
  }

  async getDashboardData(): Promise<ApplicationModuleDashboardData> {
    const m = await this.getMetrics();

    return {
      moduleId: this.config.moduleId,
      moduleName: this.config.moduleName,
      state: this.state,
      summary: {
        totalResources: m.resourceCounts['pipeline-run'] ?? 0,
        healthyResources: m.runsCompleted,
        activeConnections: m.runsActive,
        throughput: m.performance.requestsPerSecond,
      },
      charts: [
        {
          title: 'Run Outcomes',
          type: 'bar',
          data: {
            completed: m.runsCompleted,
            failed: m.runsFailed,
            active: m.runsActive,
          },
        },
        {
          title: 'LLM Token Usage',
          type: 'line',
          data: {
            tokensIn: m.llmTokensIn,
            tokensOut: m.llmTokensOut,
          },
        },
        {
          title: 'Average Run Duration (ms)',
          type: 'gauge',
          data: { avgDurationMs: m.avgDurationMs },
        },
      ],
      alerts:
        m.performance.errorRate > 0.1
          ? [
              {
                level: 'warning',
                message: `High pipeline failure rate: ${(m.performance.errorRate * 100).toFixed(1)}%`,
                timestamp: Date.now(),
              },
            ]
          : [],
    };
  }

  // -------------------------------------------------------------------------
  // Public accessors (for gateway bridge / testing)
  // -------------------------------------------------------------------------

  /** The EventBus this module publishes all pipeline events to. */
  getEventBus(): EventBus<PipelineEventMap> {
    return this.eventBus;
  }

  /**
   * Synchronously returns the current snapshot of a run.
   * Active runs win over completed if both maps somehow have the same runId.
   * Returns null when the runId is unknown to this node.
   */
  getRun(runId: string): PipelineRun | null {
    const activeRun = this.activeExecutors.get(runId)?.getCurrentRun() ?? null;
    if (activeRun !== null) return activeRun;
    return this.completedRuns.get(runId) ?? null;
  }

  /**
   * Returns all WAL-persisted events for the given runId, optionally starting
   * at `fromVersion`. If the EventBus has no WAL configured, returns `[]`
   * and logs a warning.
   *
   * DC-12: An empty array can mean either "WAL configured but no events
   * matched" OR "WAL not configured on this module". Callers that need to
   * disambiguate should call {@link isHistoryAvailable} first — `false`
   * means a non-empty result is impossible.
   */
  async getHistory(runId: string, fromVersion = 0): Promise<BusEvent[]> {
    const matching: BusEvent[] = [];
    try {
      await this.eventBus.replay(fromVersion, async (event) => {
        if ((event.payload as Record<string, unknown> | null)?.['runId'] === runId) {
          matching.push(event);
        }
      });
    } catch (err: unknown) {
      // WalNotConfiguredError or similar — treat as "no history available".
      this.log('warn', `getHistory(${runId}): EventBus has no WAL; returning empty history. (${String(err)})`);
      return [];
    }
    return matching;
  }

  /**
   * Returns `true` when this module has a WAL wired up and `getHistory` can
   * therefore in principle return a non-empty result. Returns `false` when
   * `walFilePath` was not supplied at construction — `getHistory` will
   * always return `[]` in that case (see {@link getHistory}).
   *
   * DC-12: additive companion to `getHistory` so consumers can disambiguate
   * "WAL configured, run has no events" from "WAL not configured at all".
   */
  isHistoryAvailable(): boolean {
    return Boolean(this.pipelineConfig.walFilePath);
  }

  /**
   * DC-3: returns the most recent checkpoint payload for the given runId by
   * scanning the WAL for `pipeline:run:checkpoint` events. The returned
   * `{ context, currentStepIds }` is enough for a surviving node to rehydrate
   * the run after a crash.
   *
   * Returns `null` when:
   *   - the WAL is not configured (no durability layer to scan), or
   *   - no checkpoint event has yet been recorded for `runId`.
   *
   * Selection rule: the checkpoint with the highest `sequenceNumber` wins.
   * Ties (shouldn't happen — sequence is monotonic per-executor) are broken
   * by the natural append order of the WAL (later wins).
   */
  async getRunFromCheckpoint(
    runId: string,
  ): Promise<{ context: Record<string, unknown>; currentStepIds: string[] } | null> {
    if (!this.pipelineConfig.walFilePath) return null;

    let bestSequence = -1;
    let bestPayload: { context: Record<string, unknown>; currentStepIds: string[] } | null = null;

    try {
      await this.eventBus.replay(0, async (event) => {
        if (event.type !== 'pipeline:run:checkpoint') return;
        const payload = event.payload as PipelineEventMap['pipeline:run:checkpoint'] | null;
        if (!payload || payload.runId !== runId) return;
        if (payload.sequenceNumber > bestSequence) {
          bestSequence = payload.sequenceNumber;
          bestPayload = {
            context: payload.context,
            currentStepIds: payload.currentStepIds,
          };
        }
      });
    } catch (err: unknown) {
      this.log('warn', `getRunFromCheckpoint(${runId}): WAL replay failed; returning null. (${String(err)})`);
      return null;
    }

    return bestPayload;
  }

  /**
   * Returns a resource descriptor for every run currently in-flight on this node.
   */
  listActiveRuns(): PipelineRunResource[] {
    const localNodeId = this.context.clusterManager.localNodeId;
    const result: PipelineRunResource[] = [];
    for (const [runId, executor] of this.activeExecutors) {
      const run = executor.getCurrentRun();
      result.push({
        resourceId: runId,
        resourceType: 'pipeline-run',
        nodeId: localNodeId,
        timestamp: Date.now(),
        capacity: { current: 1, maximum: 1, unit: 'run' },
        performance: { latency: 0, throughput: 0, errorRate: 0 },
        distribution: { shardCount: 1, replicationFactor: 1 },
        applicationData: {
          runId,
          pipelineId: run.pipelineId,
          pipelineVersion: run.pipelineVersion,
          status: run.status,
          startedAt: run.startedAt,
          completedAt: run.completedAt,
          durationMs: run.durationMs,
          ownerNodeId: run.ownerNodeId,
        },
        state: ResourceState.ACTIVE,
        health: ResourceHealth.HEALTHY,
      });
    }
    return result;
  }

  /** Cancel a specific run by ID. No-op if the run is not active on this node. */
  cancelRun(runId: string): void {
    const executor = this.activeExecutors.get(runId);
    if (executor) executor.cancel();
  }

  /**
   * Forward an approval decision into the appropriate in-flight executor.
   *
   * Returns a Promise that resolves when the executor has recorded the
   * decision. Rejects with `UnauthorizedApprovalError` (DC-11) when the
   * configured `authorizeApproval` hook denies the caller.
   *
   * The return type widened from `void` to `Promise<void>` to accommodate
   * the executor's async dedup-and-lock path (DC-7) and the authorize
   * hook. Existing call sites that ignore the return value continue to
   * work unchanged.
   */
  async resolveApproval(
    runId: string,
    stepId: string,
    userId: string,
    decision: 'approve' | 'reject',
    comment?: string,
  ): Promise<void> {
    const executor = this.activeExecutors.get(runId);
    if (executor) await executor.resolveApproval(runId, stepId, userId, decision, comment);
  }

  /**
   * Unblock a run that is paused at a breakpoint node.
   *
   * - `continue`: resume until the next breakpoint.
   * - `step_over`: resume, then pause at each immediate successor node.
   * - `resume_all`: clear all remaining breakpoints and run to completion.
   *
   * No-ops when the run is unknown or is not currently paused at `stepId`.
   */
  resolveBreakpoint(runId: string, stepId: string, action: BreakpointAction): void {
    const executor = this.activeExecutors.get(runId);
    if (executor) executor.resolveBreakpoint(runId, stepId, action);
  }

  /**
   * hub#2226: edit-and-continue. While a run is `paused_at_breakpoint` at
   * `stepId`, mutate the run's context before resuming. Delegates to the
   * executor's `patchPausedContext`.
   *
   * Returns a `PatchResult` carrying the pre/post context snapshots and the
   * validator outcome. When `validation.ok === false`, the patch was NOT
   * applied — `before` and `after` are equal and no
   * `pipeline:step:context.patched` event fired.
   *
   * Throws:
   *   - `EntityNotFoundError` when `runId` is unknown to this node.
   *   - `InvalidRunStateError` when the run is not paused at `stepId`.
   *   - `PatchValidationError` when the patch payload is malformed or uses
   *     an unsupported mode (v1 supports `'merge'` only).
   *
   * The websocket-gateway's audit-repository (hub#2224) records a row per
   * call from the gateway-side adapter; the executor itself stays IO-free.
   */
  async patchPausedContext(
    runId: string,
    stepId: string,
    patch: ContextPatch,
    appliedBy?: string,
  ): Promise<PatchResult> {
    const executor = this.activeExecutors.get(runId);
    if (!executor) {
      throw new EntityNotFoundError(runId);
    }
    return executor.patchPausedContext(stepId, patch, appliedBy);
  }

  /**
   * hub#2226: revert a previously-applied paused-context patch. Only legal
   * while the run is still paused at the patched step — once execution
   * resumes past `pausedAtNodeId`, patches become permanent and this throws
   * `InvalidRunStateError`. Delegates to the executor's `revertContextPatch`.
   *
   * Throws:
   *   - `EntityNotFoundError` when `runId` is unknown.
   *   - `InvalidRunStateError` when the run is not paused at `stepId`.
   *   - `PatchValidationError` when `patchId` is unknown or already reverted.
   */
  async revertContextPatch(runId: string, stepId: string, patchId: string): Promise<void> {
    const executor = this.activeExecutors.get(runId);
    if (!executor) {
      throw new EntityNotFoundError(runId);
    }
    await executor.revertContextPatch(stepId, patchId);
  }

  /**
   * hub#2222: restart a previously-failed run from `fromNodeId` without
   * losing the context accumulated by upstream steps (LLM tokens, fetched
   * data, transform outputs). Delegates to the executor.
   *
   * Resolution order for the dispatch context (the executor's contract):
   *   1. Predecessor step output recorded on the run (when present).
   *   2. The most recent `pipeline:run:checkpoint` snapshot at-or-before
   *      `fromNodeId`, looked up via `getRunFromCheckpoint(runId)`. The
   *      module performs this lookup so the executor stays IO-free.
   *   3. The run's existing accumulated context, used as-is.
   *
   * Optional `breakpoints` are honoured by the resumed dispatch loop —
   * useful when stepping through the resumption itself for debugging.
   *
   * Throws `EntityNotFoundError` when `runId` is unknown to this node;
   * throws `InvalidRunStateError` (from `common/errors`) when the run is
   * not in a resumable state. Returns the terminal `PipelineRun` snapshot
   * after the resumed dispatch loop settles.
   */
  async resumeFromStep(
    runId: string,
    fromNodeId: string,
    options?: { breakpoints?: string[]; allowCompleted?: boolean },
  ): Promise<PipelineRun> {
    // hub#2222: failed runs live in `resumableExecutors` (populated by
    // `finaliseRun`); still-running / paused runs (when `allowCompleted`
    // includes a non-failed terminal) would live in `activeExecutors`.
    // Check both so callers don't need to know the lifecycle phase. The
    // executor itself enforces the resumable-state contract via
    // `InvalidRunStateError`.
    const executor = this.resumableExecutors.get(runId) ?? this.activeExecutors.get(runId);
    if (!executor) {
      throw new EntityNotFoundError(runId);
    }

    // Try a checkpoint lookup as an additional restoration source — the
    // executor will only consult it when no predecessor output is recorded.
    let restoredContext: Record<string, unknown> | undefined;
    try {
      const checkpoint = await this.getRunFromCheckpoint(runId);
      if (checkpoint) {
        restoredContext = checkpoint.context;
      }
    } catch {
      // Best-effort: a WAL-replay failure should not block resumption when
      // the executor can recover from predecessor outputs alone.
      restoredContext = undefined;
    }

    // Re-wire subscriptions so the resumed run's terminal events drive
    // metrics / `finaliseRun` again. The original subscription set was torn
    // down by its terminal handler (`cleanupSubs`).
    const pipelineId = executor.getCurrentRun().pipelineId;
    this.wireRunSubscriptions(runId, pipelineId);

    return executor.resumeFromStep(fromNodeId, {
      ...(options?.breakpoints !== undefined ? { breakpoints: options.breakpoints } : {}),
      ...(options?.allowCompleted !== undefined ? { allowCompleted: options.allowCompleted } : {}),
      ...(restoredContext !== undefined ? { restoredContext } : {}),
    });
  }

  /**
   * Returns all approval steps currently awaiting a decision across every
   * in-flight executor owned by this node. Each row includes the runId and
   * pipelineId so callers can display a structured queue without further
   * lookups. Cluster-wide aggregation is the bridge's responsibility — call
   * from each node and merge.
   */
  getPendingApprovals(): PendingApprovalRow[] {
    const rows: PendingApprovalRow[] = [];
    for (const executor of this.activeExecutors.values()) {
      const run = executor.getCurrentRun();
      const runId = run.id;
      const pipelineId = run.pipelineId;
      for (const item of executor.getPendingApprovals()) {
        rows.push({ runId, pipelineId, ...item });
      }
    }
    return rows;
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Wire the per-run EventBus subscriptions that drive metrics + finalise
   * lifecycle for the given runId. Returns nothing; the subscriptions
   * unsubscribe themselves on the first terminal event for the run.
   *
   * Extracted so `resumeFromStep` can re-wire a fresh set after a failed
   * run's original subscriptions have been torn down by their terminal
   * handler (hub#2222).
   */
  private wireRunSubscriptions(runId: string, pipelineId: string): void {
    // H1 fix: capture the llm:response subscription handle so it can be
    // unsubscribed alongside the three lifecycle subs when the run terminates.
    const llmResponseSub = this.eventBus.subscribe('pipeline:llm:response', async (event) => {
      if (event.payload.runId !== runId) return;
      this.metrics.llmTokensIn += event.payload.tokensIn;
      this.metrics.llmTokensOut += event.payload.tokensOut;
    });

    // DC-14: track first-token-latency at the module level. Record stream-open
    // time per stepId; on the next llm:token event for the same stepId,
    // compute and accumulate the latency, then drop the entry.
    const openedAtByStep = new Map<string, number>();
    const llmStreamOpenedSub = this.eventBus.subscribe('pipeline:llm:stream:opened', async (event) => {
      if (event.payload.runId !== runId) return;
      openedAtByStep.set(event.payload.stepId, Date.parse(event.payload.openedAt));
    });
    const llmTokenSub = this.eventBus.subscribe('pipeline:llm:token', async (event) => {
      if (event.payload.runId !== runId) return;
      const openedMs = openedAtByStep.get(event.payload.stepId);
      if (openedMs === undefined) return;
      const latency = Date.parse(event.payload.at) - openedMs;
      this.metrics.firstTokenLatencyMsTotal += Math.max(0, latency);
      this.metrics.firstTokenLatencyMsCount++;
      openedAtByStep.delete(event.payload.stepId);
    });

    const cleanupSubs = (): void => {
      this.eventBus.unsubscribe(completedSub);
      this.eventBus.unsubscribe(failedSub);
      this.eventBus.unsubscribe(cancelledSub);
      this.eventBus.unsubscribe(llmResponseSub);
      this.eventBus.unsubscribe(llmStreamOpenedSub);
      this.eventBus.unsubscribe(llmTokenSub);
    };

    const completedSub = this.eventBus.subscribe('pipeline:run:completed', async (event) => {
      if (event.payload.runId !== runId) return;
      this.metrics.runsCompleted++;
      this.metrics.completedCount++;
      this.metrics.totalDurationMs += event.payload.durationMs;
      this.metricsRegistry?.counter('pipeline.run.completed.count', { pipelineId }).inc();
      this.finaliseRun(runId);
      cleanupSubs();
    });

    const failedSub = this.eventBus.subscribe('pipeline:run:failed', async (event) => {
      if (event.payload.runId !== runId) return;
      this.metrics.runsFailed++;
      this.metricsRegistry?.counter('pipeline.run.failed.count', { pipelineId }).inc();
      this.finaliseRun(runId);
      cleanupSubs();
    });

    const cancelledSub = this.eventBus.subscribe('pipeline:run:cancelled', async (event) => {
      if (event.payload.runId !== runId) return;
      this.metrics.runsCancelled++;
      this.metricsRegistry?.counter('pipeline.run.cancelled.count', { pipelineId }).inc();
      this.finaliseRun(runId);
      cleanupSubs();
    });
  }

  private finaliseRun(runId: string): void {
    // hub#2222: a resumed run lives in `resumableExecutors` (not
    // `activeExecutors`) when its terminal event fires, so consult both maps.
    const executor = this.activeExecutors.get(runId) ?? this.resumableExecutors.get(runId);
    if (executor) {
      const run = executor.getCurrentRun();
      this.completedRuns.set(runId, run);
      this.activeExecutors.delete(runId);

      // v0.4.0: remove the run from the resource registry on terminal
      // state so the orphan handler doesn't try to migrate already-finished
      // runs on a node-leave. Guarded for no-op stub registries.
      const registry = this.context.resourceRegistry;
      if (typeof registry?.removeResource === 'function') {
        registry.removeResource(runId).catch((err: unknown) => {
          this.log('debug', `Failed to remove pipeline-run ${runId} from registry: ${(err as Error)?.message ?? err}`);
        });
      }

      // DC-5: cache the terminal-state result so `awaitRun(runId)` can
      // resolve / reject synchronously after the run has been moved out of
      // `activeExecutors`. Mirrors the eviction strategy of `completedRuns`
      // below — entries are FIFO-evicted under the same cap.
      const terminalStatus = run.status;
      if (terminalStatus === 'completed' || terminalStatus === 'cancelled') {
        this.terminalRunResults.set(runId, { status: terminalStatus, result: run });
        // hub#2222: a resumed run that completed (or was cancelled) is no
        // longer resumable — drop the retained executor handle so memory
        // tracks the terminal state.
        this.resumableExecutors.delete(runId);
      } else if (terminalStatus === 'failed') {
        const message = run.error?.message ?? 'pipeline run failed';
        const err = new Error(message);
        (err as Error & { runId?: string; nodeId?: string }).runId = run.id;
        if (run.error?.nodeId) (err as Error & { runId?: string; nodeId?: string }).nodeId = run.error.nodeId;
        this.terminalRunResults.set(runId, { status: 'failed', result: run, error: err });

        // hub#2222: retain the executor so `resumeFromStep(runId, ...)` can
        // rewind it. Eviction tracks `completedRuns` so the parallel maps
        // stay bounded together.
        this.resumableExecutors.set(runId, executor);
      }

      // DC-8: drop the in-flight run promise for this runId so the next
      // onStop() iteration doesn't await an already-settled promise.
      this.inFlightRunPromises.delete(runId);

      // H2 fix: FIFO eviction to prevent unbounded memory growth. Map iterates
      // in insertion order, so keys().next().value is always the oldest entry.
      while (this.completedRuns.size > this.maxCompletedRuns) {
        const oldest = this.completedRuns.keys().next().value;
        if (oldest === undefined) break;
        this.completedRuns.delete(oldest);
        this.terminalRunResults.delete(oldest);
        // hub#2222: keep `resumableExecutors` bounded alongside the snapshot
        // map. Once the snapshot is evicted there is no way to inspect the
        // run anyway, so dropping the executor handle is safe.
        this.resumableExecutors.delete(oldest);
      }
    }
  }
}

/**
 * DC-4 helper: deterministic FNV-1a 32-bit hash for resourceId-keyed
 * placement. Every surviving node feeding the same orphan list through
 * the same sorted alive-members slice will arrive at the same answer,
 * which gives us cluster-wide agreement on the new owner without needing
 * a real `ResourceRouter` reference.
 */
function stableHash(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}
