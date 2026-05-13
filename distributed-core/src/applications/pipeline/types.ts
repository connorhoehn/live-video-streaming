// src/applications/pipeline/types.ts
//
// Standalone mirror of websocket-gateway/frontend/src/types/pipeline.ts.
// Shape-compatible but no cross-project imports — types are copied here.
// See PIPELINES_PLAN.md §5, §6, §17 for the full spec.
//
// NEW EXPORTS REQUIRED IN `src/index.ts` (intentionally NOT edited here):
//   - `UnauthorizedApprovalError` from `./common/errors`
// Until added, consumers must import it directly from
// `distributed-core/src/common/errors`.

export { UnauthorizedApprovalError } from '../../common/errors';

// ---------------------------------------------------------------------------
// Node types and per-type config (discriminated union keyed on `type`)
// ---------------------------------------------------------------------------

export type NodeType =
  | 'trigger'
  | 'llm'
  | 'transform'
  | 'condition'
  | 'action'
  | 'fork'
  | 'join'
  | 'approval';

export type TriggerType =
  | 'manual'
  | 'document.finalize'
  | 'document.comment'
  | 'document.submit'
  | 'schedule'
  | 'webhook';

export interface TriggerNodeData {
  type: 'trigger';
  triggerType: TriggerType;
  /** Required for `document.*` triggers. */
  documentTypeId?: string;
  /** Cron expression; required when `triggerType === 'schedule'`. */
  schedule?: string;
  /** Required when `triggerType === 'webhook'`. */
  webhookPath?: string;
}

/**
 * Free-form provider tag carried on LLMNodeData. distributed-core does not
 * interpret this value — a single injected `LLMClient` handles whatever
 * model identifier the node specifies. Consuming projects may use this
 * field to route between multiple providers upstream of the executor.
 */
export type LLMProvider = string;

export interface LLMNodeData {
  type: 'llm';
  provider: LLMProvider;
  /** Model identifier, e.g. 'claude-sonnet-4-6'. */
  model: string;
  systemPrompt: string;
  /** Supports `{{context.foo}}` substitution. */
  userPromptTemplate: string;
  temperature?: number;
  maxTokens?: number;
  streaming: boolean;
  retryPolicy?: RetryPolicy;
}

export type TransformType = 'jsonpath' | 'template' | 'javascript';

export interface TransformNodeData {
  type: 'transform';
  transformType: TransformType;
  expression: string;
  /** Where in context to write the result; defaults to merging into root. */
  outputKey?: string;
  retryPolicy?: RetryPolicy;
}

export interface ConditionNodeData {
  type: 'condition';
  /** JSONPath or boolean expression evaluated over context. */
  expression: string;
  /** UI label shown on the node. */
  label?: string;
}

export type ActionType =
  | 'update-document'
  | 'post-comment'
  | 'notify'
  | 'webhook'
  | 'mcp-tool';

export interface RetryPolicy {
  maxAttempts: number;
  backoffMs: number;
  backoffMultiplier: number;
  /** When true (default), unknown errors are retried. Set false to treat unknown errors as terminal. */
  retryUnknown?: boolean;
}

export type IdempotencyMode = 'per-attempt' | 'per-step';

export interface ActionNodeData {
  type: 'action';
  actionType: ActionType;
  /** Shape varies per `actionType`; refined in Phase 2. */
  config: Record<string, unknown>;
  idempotent?: boolean;
  /**
   * When set, the executor derives a dedup key and gates `dispatchAction`
   * through an `InMemoryIdempotentProducer` to prevent double-firing on retry.
   *
   * - `'per-attempt'`: key = `{runId}:{nodeId}:{attemptNumber}` — each retry
   *   attempt is treated as distinct; only exact-same-attempt retries are deduped.
   * - `'per-step'`: key = `{runId}:{nodeId}` — any attempt for the same step in
   *   the same run is a single logical dispatch; retries are no-ops if the first
   *   attempt already passed through the dedup window.
   */
  idempotencyMode?: IdempotencyMode;
  onError?: 'route-error' | 'fail-run';
  retryPolicy?: RetryPolicy;
}

export interface ForkNodeData {
  type: 'fork';
  /** Number of parallel output branches (2..8). */
  branchCount: number;
  branchLabels?: string[];
}

export type JoinMode = 'all' | 'any' | 'n_of_m';
export type JoinMergeStrategy = 'deep-merge' | 'array-collect' | 'last-writer-wins';

export interface JoinNodeData {
  type: 'join';
  mode: JoinMode;
  /** Required when `mode === 'n_of_m'`. */
  n?: number;
  mergeStrategy: JoinMergeStrategy;
}

export interface Approver {
  type: 'user' | 'role';
  value: string;
  /**
   * Convenience alias for `value` when `type === 'user'`. Optional and
   * additive — populated by callers/UI surfaces that filter approval
   * queues by user identity (e.g. `?userId=` filters). Consumers without
   * this requirement may continue to use `value`.
   */
  userId?: string;
  /** Optional role/team metadata surfaced by some UI layers. */
  role?: string;
  /** Optional team identifier surfaced by some UI layers. */
  teamId?: string;
}

export type ApprovalTimeoutAction = 'reject' | 'approve' | 'escalate';

export interface ApprovalNodeData {
  type: 'approval';
  approvers: Approver[];
  /** n-of-m — how many approvals required to pass. */
  requiredCount: number;
  timeoutMs?: number;
  timeoutAction?: ApprovalTimeoutAction;
  /** Message shown to the approver. */
  message?: string;
}

export type NodeData =
  | TriggerNodeData
  | LLMNodeData
  | TransformNodeData
  | ConditionNodeData
  | ActionNodeData
  | ForkNodeData
  | JoinNodeData
  | ApprovalNodeData;

// ---------------------------------------------------------------------------
// Definition (template) — persisted, versioned, published
// ---------------------------------------------------------------------------

export interface PipelineNode {
  id: string;
  type: NodeType;
  position: { x: number; y: number };
  /** Discriminated union keyed on `data.type`. */
  data: NodeData;
}

export interface PipelineEdge {
  id: string;
  source: string;
  /** 'out', 'true'/'false', 'branch-N', 'approved'/'rejected', 'error'. */
  sourceHandle: string;
  target: string;
  /** 'in' or 'in-N' for Join. */
  targetHandle: string;
}

export interface TriggerBinding {
  event: TriggerType;
  documentTypeId?: string;
  schedule?: string;
  webhookPath?: string;
}

export type PipelineStatus = 'draft' | 'published';

export interface PipelineDefinition {
  id: string;
  name: string;
  description?: string;
  tags?: string[];
  icon?: string;
  /** Bumped on each save. */
  version: number;
  status: PipelineStatus;
  /** Snapshot of `version` at last publish; runs trigger on this version. */
  publishedVersion?: number;
  /** Cached for fast lookup by trigger dispatch. */
  triggerBinding?: TriggerBinding;
  nodes: PipelineNode[];
  edges: PipelineEdge[];
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

// ---------------------------------------------------------------------------
// Runtime (execution)
// ---------------------------------------------------------------------------

export type RunStatus =
  | 'pending'
  | 'running'
  | 'awaiting_approval'
  | 'paused_at_breakpoint'
  | 'completed'
  | 'failed'
  | 'cancelled'
  /**
   * Set by `StuckRunDetector` when a run in `running` or `awaiting_approval`
   * status emits no step heartbeat for `stuckThresholdMs` (default 3 × 10 s).
   * The gateway UI surfaces a "stuck" badge and force-fail button when it
   * observes this status via `pipeline:run:stuck`.
   */
  | 'stuck';

/** Action passed to `PipelineModule.resolveBreakpoint` while a run is paused. */
export type BreakpointAction = 'continue' | 'step_over' | 'resume_all';

export type StepStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'cancelled'
  | 'awaiting';

export interface ApprovalRecord {
  userId: string;
  decision: 'approve' | 'reject';
  comment?: string;
  at: string;
}

export interface StepExecution {
  nodeId: string;
  status: StepStatus;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  input?: unknown;
  output?: unknown;
  error?: string;
  // LLM-specific
  llm?: {
    prompt: string;
    response: string;
    tokensIn: number;
    tokensOut: number;
    /**
     * Wall-clock milliseconds between `pipeline:llm:stream:opened` (the
     * `for await` entry) and the first `pipeline:llm:token`. Populated
     * only when at least one streaming token was received before
     * cancellation. Used by SLO dashboards to distinguish "slow" from
     * "cold start". (DC-14.)
     */
    firstTokenLatencyMs?: number;
  };
  // Approval-specific
  approvals?: ApprovalRecord[];
  /**
   * hub#2226: edit-and-continue patch history applied while the run was
   * paused at this step's breakpoint. Each entry preserves the pre-patch
   * context snapshot so a later `revertContextPatch` (before the run
   * resumes past the pausedAtNodeId) can restore the run's context.
   *
   * Append-only at apply time; `revertedAt` is set on a successful revert.
   * Empty/undefined for steps that were never paused-and-patched.
   */
  patches?: PatchEntry[];
}

// ---------------------------------------------------------------------------
// hub#2226: edit-and-continue (paused-context patching)
// ---------------------------------------------------------------------------

/**
 * RFC-6902 JSON Patch operation. Only the structural shape is declared; the
 * v1 implementation supports `merge` mode only and does not interpret these
 * ops at runtime — they are reserved for a follow-up that wires a JSON-Patch
 * engine through `patchPausedContext`.
 */
export interface JsonPatchOperation {
  op: 'add' | 'remove' | 'replace' | 'move' | 'copy' | 'test';
  path: string;
  value?: unknown;
  from?: string;
}

/**
 * Patch payload accepted by `PipelineModule.patchPausedContext`.
 *
 * v1 implementation supports `mode: 'merge'` only — values are deep-merged
 * into the run's context. `mode: 'jsonPatch'` is reserved for a follow-up
 * and currently throws a validation error if supplied.
 */
export type ContextPatch =
  | { mode: 'merge'; values: Record<string, unknown> }
  | { mode: 'jsonPatch'; ops: JsonPatchOperation[] };

/**
 * Result of `patchPausedContext` — captures both the pre- and post-patch
 * context (so the caller can render a diff or audit row) and the validator
 * outcome. When `validation.ok === false` the patch was NOT applied: the
 * pre-patch context is returned unchanged in `before`/`after`.
 */
export interface PatchResult {
  patchId: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  validation: { ok: true } | { ok: false; reason: string };
}

/**
 * Validator hook signature supplied via `PipelineExecutorOptions.contextValidators`.
 * Keyed on `NodeType`; the executor calls the matching validator (when one
 * is registered for the paused step's node type) with the *post-patch* context.
 * Returning `{ ok: false, reason }` aborts the patch — no mutation is applied
 * and no `pipeline:step:context.patched` event fires.
 */
export type ContextValidator = (
  ctx: Record<string, unknown>,
) => { ok: true } | { ok: false; reason: string };

/**
 * Single entry in `StepExecution.patches`. Append-only at apply time;
 * `revertedAt` is set when the patch is undone via
 * `revertContextPatch` while the run is still paused at this step.
 */
export interface PatchEntry {
  patchId: string;
  appliedAt: string;
  /** Snapshot of the run's context immediately before this patch was applied. */
  beforeContext: Record<string, unknown>;
  /** The exact `ContextPatch` payload supplied by the caller. */
  patch: ContextPatch;
  appliedBy: string;
  /** ISO timestamp populated when this patch is reverted. */
  revertedAt?: string;
  /**
   * `true` when the paused step's node type has no registered
   * `ContextValidator` and the patch was applied without validation. The
   * executor emits a `pipeline:step:context.patched-unvalidated` warning
   * in this case so consumers can flag it.
   */
  unvalidated?: boolean;
}

export interface PipelineRunTrigger {
  userId?: string;
  triggerType: string;
  payload: Record<string, unknown>;
}

export interface PipelineRunError {
  nodeId: string;
  message: string;
  stack?: string;
}

/**
 * Internal-shaped pipeline run record. Carries `ownerNodeId` and
 * `currentStepIds`, which are distribution internals that consumers
 * should not depend on.
 *
 * @deprecated Since v0.13.0. Will be removed in v0.16.0. Use {@link PipelineRunSnapshot} instead,
 *   which omits the distribution-internal fields. Internal callers
 *   (`PipelineModule`, `PipelineExecutor`) keep using this type — only
 *   the public re-export is going away.
 */
export interface PipelineRun {
  id: string;
  pipelineId: string;
  pipelineVersion: number;
  status: RunStatus;
  triggeredBy: PipelineRunTrigger;
  /** Distributed-core ResourceRouter owner. */
  ownerNodeId: string;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  /** Active frontier — can be > 1 with Fork. */
  currentStepIds: string[];
  steps: Record<string, StepExecution>;
  /** Accumulated as the run progresses. */
  context: Record<string, unknown>;
  error?: PipelineRunError;
  /** Populated while `status === 'paused_at_breakpoint'`. */
  pausedAtNodeId?: string;
  /**
   * Snapshot of the PipelineDefinition at execution time. Enables retry/replay
   * using the exact graph that produced this run, even if the pipeline has since
   * been edited. Populated on run initialization.
   */
  pipelineDefinitionSnapshot?: PipelineDefinition;
  /**
   * hub#2222: monotonic count of `resumeFromStep` invocations against this
   * run. Defaults to 0 / undefined; the executor increments it each time
   * `PipelineModule.resumeFromStep` (or the executor's own internal
   * `resumeFromStep`) is called against this run. Surfaces in run snapshots
   * so dashboards can flag runs that have been replayed.
   */
  replayAttempts?: number;
}

/**
 * DC-5: terminal-state snapshot returned by `PipelineModule.awaitRun(runId)`.
 * Currently a structural alias for `PipelineRun` — the snapshot of the run at
 * the moment it reaches `completed` / `failed` / `cancelled`. Kept as a named
 * alias so future telemetry fields (summary metrics, derived outputs) can
 * attach without disturbing the persisted run shape.
 */
export type PipelineRunResult = PipelineRun;

// ---------------------------------------------------------------------------
// Event map — the executor contract (Phase 1 mock and Phase 3 distributed
// implementation both emit this exact shape; see §17)
//
// MIGRATION NOTE: All pipeline event names were changed from dot-separated
// (`pipeline.run.started`) to colon-separated (`pipeline:run:started`) to
// conform to the project-wide `noun:verb` event convention. Both old and new
// names are present during the deprecation window. The executor dual-emits on
// every publish. Old dot-form names will be removed in a future release.
// ---------------------------------------------------------------------------

export type PipelineEventMap = {
  // -------------------------------------------------------------------------
  // Canonical names (colon-separated, noun:verb convention)
  // -------------------------------------------------------------------------

  // Run lifecycle
  'pipeline:run:started': {
    runId: string;
    pipelineId: string;
    triggeredBy: PipelineRunTrigger;
    at: string;
  };
  'pipeline:run:completed': {
    runId: string;
    durationMs: number;
    at: string;
  };
  'pipeline:run:failed': {
    runId: string;
    error: PipelineRunError;
    at: string;
  };
  'pipeline:run:cancelled': {
    runId: string;
    at: string;
  };

  // Distribution events (from ResourceRouter)
  'pipeline:run:orphaned': {
    runId: string;
    previousOwner: string;
    at: string;
  };
  'pipeline:run:reassigned': {
    runId: string;
    from: string;
    to: string;
    at: string;
  };

  /**
   * DC-3: Checkpoint event capturing the run's context snapshot and current
   * step frontier so a WAL replay can rehydrate the run after a crash.
   *
   * Emitted every `checkpointEveryN` step completions by the executor and
   * carried through `EventBus.publish` so it lands in the WAL.
   * `sequenceNumber` is the monotonic step-completion count at emission
   * time; consumers can use it to identify replay gaps. The most recent
   * checkpoint (highest `sequenceNumber`) is what `PipelineModule.getRunFromCheckpoint`
   * returns.
   *
   * Also dual-emitted as the deprecated dot-form `pipeline.run.checkpoint`
   * to match the existing event-naming transition convention.
   */
  'pipeline:run:checkpoint': {
    runId: string;
    context: Record<string, unknown>;
    currentStepIds: string[];
    sequenceNumber: number;
    at: string;
  };

  // Step lifecycle
  'pipeline:step:started': {
    runId: string;
    stepId: string;
    nodeType: NodeType;
    at: string;
  };
  'pipeline:step:completed': {
    runId: string;
    stepId: string;
    durationMs: number;
    output?: unknown;
    at: string;
  };
  'pipeline:step:failed': {
    runId: string;
    stepId: string;
    error: string;
    at: string;
  };
  'pipeline:step:skipped': {
    runId: string;
    stepId: string;
    reason: string;
    at: string;
  };
  'pipeline:step:cancelled': {
    runId: string;
    stepId: string;
    at: string;
  };

  // Per-attempt retry visibility (hub#1687)
  'pipeline:step:attempt:started': {
    runId: string;
    stepId: string;
    attemptNumber: number;
    startedAt: string;
  };
  'pipeline:step:attempt:failed': {
    runId: string;
    stepId: string;
    attemptNumber: number;
    error: string;
    nextBackoffMs: number;
    willRetry: boolean;
  };

  // LLM streaming
  'pipeline:llm:prompt': {
    runId: string;
    stepId: string;
    model: string;
    prompt: string;
    at: string;
  };
  'pipeline:llm:token': {
    runId: string;
    stepId: string;
    token: string;
    at: string;
  };
  'pipeline:llm:response': {
    runId: string;
    stepId: string;
    response: string;
    tokensIn: number;
    tokensOut: number;
    at: string;
  };

  // Approval
  'pipeline:approval:requested': {
    runId: string;
    stepId: string;
    approvers: ApprovalNodeData['approvers'];
    at: string;
  };
  'pipeline:approval:recorded': {
    runId: string;
    stepId: string;
    userId: string;
    decision: 'approve' | 'reject';
    /**
     * Free-form comment supplied by the resolving caller. Mirrors the
     * `comment` field on `ApprovalRecord`. Omitted when not supplied.
     * (Previously stored only in-memory and dropped from the WAL — DC-6.)
     */
    comment?: string;
    /**
     * Set to 'duplicate' when this event represents a no-op replay of an
     * already-recorded `(stepId, userId, decision)`. Consumers can use this
     * to distinguish "newly recorded" from "already approved" without
     * re-scanning history. (DC-1.)
     */
    reason?: 'duplicate';
    at: string;
  };

  // Pause / resume / retry (Phase 5+)
  // -------------------------------------------------------------------------
  // DC-9: These four events are declared in the type map but have NO producer
  // anywhere in distributed-core's executor. They are reserved for the Phase 5
  // pause/resume/retry workflow. Until that lands, consumers can stop
  // dead-code-handling them — no event of these types will ever fire from the
  // PipelineExecutor. Each is annotated `@deprecated` with the producer note
  // so editor tooling surfaces the warning at the call site.
  // -------------------------------------------------------------------------

  /** @deprecated Since v0.3.6 (Phase 5). Will be removed in v0.16.0. No producer in the current executor — reserved for Phase 5 pause/resume workflow. */
  'pipeline:run:paused': {
    runId: string;
    atStepIds: string[];
    at: string;
  };
  /** @deprecated Since v0.3.6 (Phase 5). Will be removed in v0.16.0. No producer in the current executor — reserved for Phase 5 pause/resume workflow. */
  'pipeline:run:resumed': {
    runId: string;
    at: string;
  };
  /** @deprecated Since v0.3.6 (Phase 5). Will be removed in v0.16.0. No producer in the current executor — reserved for Phase 5 pause/resume workflow. */
  'pipeline:run:resume-from-step': {
    runId: string;
    fromNodeId: string;
    at: string;
  };
  /**
   * hub#2222: emitted by `PipelineExecutor.resumeFromStep` /
   * `PipelineModule.resumeFromStep` when a previously-failed (or completed,
   * if explicitly opted into) run is restarted from `fromNodeId`. The event
   * fires before the dispatch loop re-enters at `fromNodeId`. Consumers can
   * use it to update dashboards, audit trails, or restart cluster-side
   * observers that were tracking the prior failure. Distinct from the
   * legacy reserved `pipeline:run:resume-from-step` event (which still has
   * no producer); this event is the producer-backed counterpart for the
   * restart-from-failure feature.
   */
  'pipeline:run:resumed-from-step': {
    runId: string;
    fromNodeId: string;
    /** The stepId that originally failed and triggered this resumption, if known. */
    originalFailedStepId?: string;
    at: string;
  };
  /**
   * @deprecated Since v0.3.6 (Phase 5). Will be removed in v0.16.0. No producer in the current
   * executor — reserved for Phase 5 pause/resume workflow. DC-10: when the producer lands, the payload
   * includes `runId` (= `newRunId`) for run-keyed wire fan-out alongside
   * the explicit `newRunId` / `previousRunId` fields for clarity.
   */
  'pipeline:run:retry': {
    /** Equal to `newRunId` — present so per-run subscribers see this event (DC-10). */
    runId: string;
    newRunId: string;
    previousRunId: string;
    at: string;
  };

  // -------------------------------------------------------------------------
  // LLM streaming observability (DC-14)
  // -------------------------------------------------------------------------

  /**
   * Fires once per LLM step at `for await` entry, immediately before the
   * first token is received from the provider. Consumers can subtract
   * `openedAt` from `pipeline:llm:token` `at` to compute first-token-latency
   * for SLO dashboards. The same value is exposed on the per-step metrics
   * returned by `getMetrics()` as `firstTokenLatencyMs` (DC-14).
   */
  'pipeline:llm:stream:opened': {
    runId: string;
    stepId: string;
    model: string;
    openedAt: string;
  };

  // Breakpoint pause (debug runs)
  'pipeline:step:breakpoint': {
    runId: string;
    stepId: string;
    at: string;
  };

  // -------------------------------------------------------------------------
  // hub#2226: edit-and-continue context patching while paused at a breakpoint
  //
  // Emitted by `PipelineExecutor.patchPausedContext` /
  // `PipelineModule.patchPausedContext`. The full before/after context is
  // intentionally NOT included on the event — those snapshots live on the
  // run state under `steps[stepId].patches[]` to keep event payloads small
  // (WAL-friendly). Consumers that need the diff load the run.
  // -------------------------------------------------------------------------

  /**
   * Fires when a paused-run context patch is successfully applied AND
   * either passed a registered validator or applied without a validator
   * being registered for the paused step's node type. The `unvalidated`
   * variant below carries the warning case separately so consumers can
   * filter / flag those without re-checking the registry.
   */
  'pipeline:step:context.patched': {
    runId: string;
    stepId: string;
    patchId: string;
    mode: ContextPatch['mode'];
    at: string;
  };

  /**
   * Variant of `pipeline:step:context.patched` for the case where the
   * paused step's node type has no `ContextValidator` registered. Same
   * payload shape as the validated event; consumers can subscribe to
   * either or both. Distinct event name so dashboards can surface
   * "applied without validation" as a warning.
   */
  'pipeline:step:context.patched-unvalidated': {
    runId: string;
    stepId: string;
    patchId: string;
    mode: ContextPatch['mode'];
    at: string;
  };

  /**
   * Fires when a previously-applied paused-run patch is reverted via
   * `revertContextPatch`. Reverts are only legal while the run is still
   * paused at the same node — once execution resumes past
   * `pausedAtNodeId`, patches become permanent and revert throws.
   */
  'pipeline:step:context.patch-reverted': {
    runId: string;
    stepId: string;
    patchId: string;
    at: string;
  };

  // Join bookkeeping (observability / debugging)
  'pipeline:join:waiting': {
    runId: string;
    stepId: string;
    received: number;
    required: number;
    at: string;
  };
  'pipeline:join:fired': {
    runId: string;
    stepId: string;
    inputs: string[];
    at: string;
  };

  // -------------------------------------------------------------------------
  // Step heartbeats (hub#1285)
  // -------------------------------------------------------------------------

  /**
   * Emitted by the executor every 10 seconds while a non-LLM step is in
   * progress. LLM steps use `pipeline:llm:token` as an implicit heartbeat
   * signal. Consumers (e.g. `StuckRunDetector`) track `lastHeartbeatAt` per
   * run and emit `pipeline:run:stuck` when the window exceeds the threshold.
   */
  'pipeline:step:heartbeat': {
    runId: string;
    stepId: string;
    at: string;
  };

  /**
   * Emitted by `StuckRunDetector` when a run in `running` / `awaiting_approval`
   * status has not received any heartbeat signal (step heartbeat or LLM token)
   * for `stuckThresholdMs`. The gateway UI can surface a "stuck" badge and
   * expose a force-fail endpoint when this event arrives.
   */
  'pipeline:run:stuck': {
    runId: string;
    /** ISO timestamp of the last observed heartbeat for this run, or null if never seen. */
    lastHeartbeatAt: string | null;
    at: string;
  };

  // -------------------------------------------------------------------------
  // Deprecated names (dot-separated) — dual-emit during transition window.
  // The executor publishes BOTH the canonical colon form (above) and the
  // legacy dot form (below) on every event. Consumers can migrate to the
  // colon form at their own pace. These aliases will be removed in a future
  // release.
  // -------------------------------------------------------------------------

  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:run:started' instead. */
  'pipeline.run.started': {
    runId: string;
    pipelineId: string;
    triggeredBy: PipelineRunTrigger;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:run:completed' instead. */
  'pipeline.run.completed': {
    runId: string;
    durationMs: number;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:run:failed' instead. */
  'pipeline.run.failed': {
    runId: string;
    error: PipelineRunError;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:run:cancelled' instead. */
  'pipeline.run.cancelled': {
    runId: string;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:run:orphaned' instead. */
  'pipeline.run.orphaned': {
    runId: string;
    previousOwner: string;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:run:reassigned' instead. */
  'pipeline.run.reassigned': {
    runId: string;
    from: string;
    to: string;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:run:checkpoint' instead. */
  'pipeline.run.checkpoint': {
    runId: string;
    context: Record<string, unknown>;
    currentStepIds: string[];
    sequenceNumber: number;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:step:started' instead. */
  'pipeline.step.started': {
    runId: string;
    stepId: string;
    nodeType: NodeType;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:step:completed' instead. */
  'pipeline.step.completed': {
    runId: string;
    stepId: string;
    durationMs: number;
    output?: unknown;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:step:failed' instead. */
  'pipeline.step.failed': {
    runId: string;
    stepId: string;
    error: string;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:step:skipped' instead. */
  'pipeline.step.skipped': {
    runId: string;
    stepId: string;
    reason: string;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:step:cancelled' instead. */
  'pipeline.step.cancelled': {
    runId: string;
    stepId: string;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:llm:prompt' instead. */
  'pipeline.llm.prompt': {
    runId: string;
    stepId: string;
    model: string;
    prompt: string;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:llm:token' instead. */
  'pipeline.llm.token': {
    runId: string;
    stepId: string;
    token: string;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:llm:response' instead. */
  'pipeline.llm.response': {
    runId: string;
    stepId: string;
    response: string;
    tokensIn: number;
    tokensOut: number;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:approval:requested' instead. */
  'pipeline.approval.requested': {
    runId: string;
    stepId: string;
    approvers: ApprovalNodeData['approvers'];
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:approval:recorded' instead. */
  'pipeline.approval.recorded': {
    runId: string;
    stepId: string;
    userId: string;
    decision: 'approve' | 'reject';
    comment?: string;
    reason?: 'duplicate';
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:run:paused' instead. */
  'pipeline.run.paused': {
    runId: string;
    atStepIds: string[];
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:run:resumed' instead. */
  'pipeline.run.resumed': {
    runId: string;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:run:resume-from-step' instead. */
  'pipeline.run.resumeFromStep': {
    runId: string;
    fromNodeId: string;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:run:retry' instead. */
  'pipeline.run.retry': {
    /** Equal to `newRunId` — present so per-run subscribers see this event (DC-10). */
    runId: string;
    newRunId: string;
    previousRunId: string;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:join:waiting' instead. */
  'pipeline.join.waiting': {
    runId: string;
    stepId: string;
    received: number;
    required: number;
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:join:fired' instead. */
  'pipeline.join.fired': {
    runId: string;
    stepId: string;
    inputs: string[];
    at: string;
  };
  /** @deprecated Since v0.13.0. Will be removed in v0.16.0. Use 'pipeline:llm:stream:opened' instead. */
  'pipeline.llm.stream.opened': {
    runId: string;
    stepId: string;
    model: string;
    openedAt: string;
  };
};

// ---------------------------------------------------------------------------
// Validation (§16) — pure function `validatePipeline` produces a ValidationResult
// ---------------------------------------------------------------------------

export type ValidationCode =
  | 'NO_TRIGGER'
  | 'MULTIPLE_TRIGGERS'
  | 'CYCLE_DETECTED'
  | 'INVALID_HANDLE'
  | 'MISSING_CONFIG'
  | 'APPROVAL_NO_APPROVERS'
  | 'JOIN_INSUFFICIENT_INPUTS'
  | 'ORPHAN_NODE'
  | 'DEAD_END'
  | 'UNUSED_FORK_BRANCH'
  | 'UNUSED_CONDITION_BRANCH';

export interface ValidationIssue {
  code: ValidationCode;
  message: string;
  severity: 'error' | 'warning';
  nodeId?: string;
  edgeId?: string;
  /** For config errors — which field on the node is at fault. */
  field?: string;
}

export interface ValidationResult {
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  /** `errors.length === 0`. */
  isValid: boolean;
  /** `errors.length === 0` — blocks publish (and therefore run), not save. */
  canPublish: boolean;
}
