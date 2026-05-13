// src/applications/pipeline/PipelineExecutor.ts
//
// Server-side pipeline executor. A faithful port of the browser-side
// MockExecutor (websocket-gateway/frontend/src/components/pipelines/mock/MockExecutor.ts).
//
// Identical method names, same control flow, same event ordering invariants
// (§17.9), same Fork/Join semantics (§17.1-17.2), same approval blocking
// (§17.3), same cancel semantics (§17.4), same context accumulation (§17.8).
//
// Differences from the mock:
//   - Real LLM calls via `LLMClient` instead of simulated tokens.
//   - Real timing instead of Box-Muller normal sampling (but same floor: 50ms).
//   - `EventBus<PipelineEventMap>` for WAL-backed event emission.
//   - No dependency on `getChaosState()` (chaos is injected externally if needed).
//   - `AbortSignal` wired through to LLM streams on cancel.
//   - `ownerNodeId` is set to the real cluster node that owns the run.

import { randomUUID } from 'crypto';
import type { EventBus } from '../../messaging/EventBus';
import { InvalidRunStateError, PatchValidationError, UnauthorizedApprovalError } from '../../common/errors';
import { InMemoryDedupStore } from '../../messaging/queue/DedupStore';
import type { LLMClient } from './LLMClient';
import { classifyRetryability } from './retryability';
import type {
  ActionNodeData,
  ApprovalNodeData,
  ApprovalRecord,
  Approver,
  BreakpointAction,
  ConditionNodeData,
  ContextPatch,
  ContextValidator,
  ForkNodeData,
  JoinNodeData,
  LLMNodeData,
  NodeType,
  PatchEntry,
  PatchResult,
  PipelineDefinition,
  PipelineEdge,
  PipelineEventMap,
  PipelineNode,
  PipelineRun,
  PipelineRunResult,
  StepExecution,
  StepStatus,
  TransformNodeData,
  TriggerNodeData,
} from './types';

// ---------------------------------------------------------------------------
// DC-5: per-runId awaiter wiring.
//
// `PipelineModule.awaitRun(runId)` needs a way to be notified when a run
// reaches a terminal state. Each executor owns exactly one run, but we keep
// the map keyed by runId per the DC-5 spec so the resolution call sites
// remain a single line and the wiring is grep-friendly. The map is read by
// the terminal-state sites in `run()` (completed / failed) and in `cancel()`
// (cancelled), via the `resolveAwaiter` helper.
// ---------------------------------------------------------------------------

interface RunAwaiter {
  resolve: (result: PipelineRunResult) => void;
  reject: (err: unknown) => void;
}

/**
 * Hook signature for `PipelineExecutorOptions.authorizeApproval`. When set,
 * `resolveApproval` calls this before recording. A `false` return (or
 * resolved-`false` Promise) causes the call to throw an
 * `UnauthorizedApprovalError`.
 */
export type ApprovalAuthorizer = (
  runId: string,
  stepId: string,
  userId: string,
) => boolean | Promise<boolean>;

// ---------------------------------------------------------------------------
// Deprecation bridge — maps each canonical colon-form event to its legacy
// dot-form equivalent. The executor dual-emits both names during the
// transition window. Remove this map when dot-form events are dropped.
// ---------------------------------------------------------------------------

const CANONICAL_TO_DEPRECATED: Record<string, string> = {
  'pipeline:run:started':          'pipeline.run.started',
  'pipeline:run:completed':        'pipeline.run.completed',
  'pipeline:run:failed':           'pipeline.run.failed',
  'pipeline:run:cancelled':        'pipeline.run.cancelled',
  'pipeline:run:orphaned':         'pipeline.run.orphaned',
  'pipeline:run:reassigned':       'pipeline.run.reassigned',
  'pipeline:run:checkpoint':       'pipeline.run.checkpoint',
  'pipeline:step:started':         'pipeline.step.started',
  'pipeline:step:completed':       'pipeline.step.completed',
  'pipeline:step:failed':          'pipeline.step.failed',
  'pipeline:step:skipped':         'pipeline.step.skipped',
  'pipeline:step:cancelled':       'pipeline.step.cancelled',
  'pipeline:llm:prompt':           'pipeline.llm.prompt',
  'pipeline:llm:token':            'pipeline.llm.token',
  'pipeline:llm:response':         'pipeline.llm.response',
  'pipeline:llm:stream:opened':    'pipeline.llm.stream.opened',
  'pipeline:approval:requested':   'pipeline.approval.requested',
  'pipeline:approval:recorded':    'pipeline.approval.recorded',
  'pipeline:run:paused':           'pipeline.run.paused',
  'pipeline:run:resumed':          'pipeline.run.resumed',
  'pipeline:run:resume-from-step': 'pipeline.run.resumeFromStep',
  'pipeline:run:retry':            'pipeline.run.retry',
  'pipeline:join:waiting':         'pipeline.join.waiting',
  'pipeline:join:fired':           'pipeline.join.fired',
  // pipeline:step:heartbeat and pipeline:run:stuck have no dot-form aliases —
  // they are new in v0.14.3 and were never published under the old naming.
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface PipelineExecutorOptions {
  definition: PipelineDefinition;
  ownerNodeId: string;
  llmClient: LLMClient;
  eventBus: EventBus<PipelineEventMap>;
  triggerPayload?: Record<string, unknown>;
  /** Simulated failure rate for LLM steps (0-1). Default: 0. */
  failureRateLLM?: number;
  /** Simulated failure rate for non-LLM steps (0-1). Default: 0. */
  failureRateOther?: number;
  /**
   * Speed multiplier applied to simulated step delays.
   * 1.0 = realistic, 0.02 = ~50x faster for tests. Default: 1.0.
   */
  speedMultiplier?: number;
  /**
   * Optional authorization hook (DC-11). When set, `resolveApproval` calls
   * this before recording the decision. A falsy return throws
   * `UnauthorizedApprovalError`. When unset, no authorization is performed
   * (preserving the historical executor-is-policy-free contract).
   */
  authorizeApproval?: ApprovalAuthorizer;
  /**
   * DC-3: emit a `pipeline:run:checkpoint` event after every N successful
   * step completions. Default: 1 (checkpoint after every step) — matches
   * the historical intent of the unused `checkpointEveryN` config on
   * `PipelineModuleConfig`. Set higher in production to bound WAL volume.
   * Setting `<= 0` disables checkpoint emission entirely.
   */
  checkpointEveryN?: number;
  /**
   * Node IDs to treat as breakpoints in this run. When the executor reaches
   * a listed node it emits `pipeline:step:breakpoint`, sets run status to
   * `paused_at_breakpoint`, and suspends until `resolveBreakpoint()` is
   * called. Ignored when not supplied (normal run, no pausing).
   */
  breakpoints?: string[];
  /**
   * Base URL for the social-api (e.g. `http://localhost:3001`). When set,
   * action nodes (`post-comment`, `update-document`, `notify`) make real
   * HTTP calls. When unset, they return simulated results.
   */
  actionApiBaseUrl?: string;
  /**
   * hub#2226: per-NodeType context validators applied by
   * `patchPausedContext` before mutating the run. When the paused step's
   * node type has an entry, the validator is invoked with the *post-patch*
   * context; a `{ ok: false }` return aborts the patch (no mutation, no
   * `pipeline:step:context.patched` event). Steps whose node type is not
   * present in this map are patched without validation and emit
   * `pipeline:step:context.patched-unvalidated` so consumers can flag them.
   *
   * Built-in step types (`llm`, `action`, `approval`, …) ship without
   * validators in this release — consuming projects opt in by passing
   * their own map.
   */
  contextValidators?: Partial<Record<NodeType, ContextValidator>>;
}

interface PendingApproval {
  runId: string;
  stepId: string;
  approvers: Approver[];
  requiredCount: number;
  recorded: ApprovalRecord[];
  resolve: (decision: 'approve' | 'reject') => void;
  timer?: ReturnType<typeof setTimeout>;
  message?: string;
  requestedAt: string;
}

// Result of executing a single step. `sourceHandle` chooses the outgoing edge
// for the traversal — 'out' is the default, 'true'/'false' for Condition,
// 'approved'/'rejected' for Approval, 'error' for failed steps that have an
// error handle wired up.
interface StepOutcome {
  status: 'completed' | 'failed' | 'cancelled';
  output?: unknown;
  sourceHandle?: string;
  error?: string;
}

interface JoinArrival {
  edgeId: string;
  status: 'completed' | 'failed' | 'cancelled';
  context: Record<string, unknown> | undefined;
  sourceStepId: string;
}

interface JoinState {
  arrivals: JoinArrival[];
}

// ---------------------------------------------------------------------------
// PipelineExecutor
// ---------------------------------------------------------------------------

export class PipelineExecutor {
  readonly runId: string;

  private readonly definition: PipelineDefinition;
  private readonly ownerNodeId: string;
  private readonly llmClient: LLMClient;
  private readonly eventBus: EventBus<PipelineEventMap>;
  private readonly triggerPayload: Record<string, unknown>;
  private readonly failureRateLLM: number;
  private readonly failureRateOther: number;
  private readonly speedMultiplier: number;
  private readonly authorizeApproval?: ApprovalAuthorizer;
  private readonly actionApiBaseUrl?: string;
  /** DC-3: cadence for `pipeline:run:checkpoint` emission. */
  private readonly checkpointEveryN: number;
  /** DC-3: monotonic count of successful step completions. */
  private completedStepCount = 0;
  /** DC-3: monotonic checkpoint sequence number. */
  private checkpointSequence = 0;

  private readonly nodesById: Map<string, PipelineNode>;
  private readonly outgoingBySource: Map<string, PipelineEdge[]>;
  private readonly incomingByTarget: Map<string, PipelineEdge[]>;

  private pipelineRun: PipelineRun;
  private readonly currentStepIds = new Set<string>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  /**
   * Per-step async lock for `resolveApproval` (DC-7). Each invocation chains
   * onto the previous Promise for the same `stepId`, ensuring the
   * dedup-then-mutate region runs serially even when callers schedule
   * concurrent `Promise.all([approve, approve])` work.
   */
  private readonly approvalLocks = new Map<string, Promise<void>>();
  private readonly joinStates = new Map<string, JoinState>();
  /** Joins that have already fired — late arrivals are dropped silently. */
  private readonly firedJoins = new Set<string>();
  private readonly activeTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly cancelHooks = new Set<() => void>();

  /** AbortController wired to LLM streams so they stop on cancel(). */
  private readonly abortController = new AbortController();

  /** Dedup store for idempotent action dispatch (hub#1286). Keyed by the derived dedupKey. */
  private readonly actionDedupStore = new InMemoryDedupStore();

  /** Node IDs that pause execution until resolved. Mutable to support step_over / resume_all. */
  private readonly activeBreakpoints: Set<string>;
  /** Per-nodeId promise resolvers that unblock the breakpoint gate. */
  private readonly breakpointResolvers = new Map<string, () => void>();

  /**
   * hub#2226: per-NodeType validator registry consulted by
   * `patchPausedContext`. Empty when the consumer didn't pass
   * `contextValidators`; in that case every patch is treated as
   * unvalidated (warning event emitted) but still applied.
   */
  private readonly contextValidators: Partial<Record<NodeType, ContextValidator>>;

  private running = false;
  private cancelled = false;
  private runPromiseResolve?: (run: PipelineRun) => void;

  /**
   * DC-5: in-flight awaiters keyed by runId. Populated by
   * `registerAwaiter(runId)` (called from `PipelineModule.awaitRun`) and
   * drained at every terminal-state transition via `resolveAwaiter`. Each
   * executor owns one runId so the map will hold at most one entry, but the
   * runId-keyed shape mirrors the DC-5 spec and keeps the wiring uniform.
   */
  private readonly awaiters = new Map<string, RunAwaiter[]>();

  constructor(opts: PipelineExecutorOptions) {
    this.definition = opts.definition;
    this.ownerNodeId = opts.ownerNodeId;
    this.llmClient = opts.llmClient;
    this.eventBus = opts.eventBus;
    this.triggerPayload = opts.triggerPayload ?? {};
    this.failureRateLLM = opts.failureRateLLM ?? 0;
    this.failureRateOther = opts.failureRateOther ?? 0;
    this.speedMultiplier = opts.speedMultiplier ?? 1.0;
    this.authorizeApproval = opts.authorizeApproval;
    this.actionApiBaseUrl = opts.actionApiBaseUrl;
    this.checkpointEveryN = opts.checkpointEveryN ?? 1;
    this.activeBreakpoints = new Set(opts.breakpoints ?? []);
    this.contextValidators = { ...(opts.contextValidators ?? {}) };

    this.nodesById = new Map(opts.definition.nodes.map((n) => [n.id, n]));
    this.outgoingBySource = new Map();
    this.incomingByTarget = new Map();
    for (const edge of opts.definition.edges) {
      pushTo(this.outgoingBySource, edge.source, edge);
      pushTo(this.incomingByTarget, edge.target, edge);
    }

    this.runId = randomUUID();
    this.pipelineRun = this.initRun();
  }

  // -------------------------------------------------------------------------
  // Public methods
  // -------------------------------------------------------------------------

  async run(): Promise<PipelineRun> {
    if (this.running) return this.pipelineRun;
    this.running = true;

    const trigger = this.findTrigger();
    if (!trigger) {
      const at = nowISO();
      this.pipelineRun.status = 'failed';
      this.pipelineRun.error = { nodeId: '(none)', message: 'No trigger node in definition' };
      this.pipelineRun.completedAt = at;
      this.pipelineRun.durationMs = 0;
      await this.emit('pipeline:run:failed', {
        runId: this.runId,
        error: this.pipelineRun.error,
        at,
      });
      return this.pipelineRun;
    }

    await this.emit('pipeline:run:started', {
      runId: this.runId,
      pipelineId: this.definition.id,
      triggeredBy: this.pipelineRun.triggeredBy,
      at: this.pipelineRun.startedAt,
    });

    // Seed context with the trigger payload and the step-keyed output slot
    // mandated by §17.8.
    this.pipelineRun.context = {
      ...this.triggerPayload,
      steps: {},
    };

    // DC-2: status was 'pending' until now (initRun). Promote to 'running'
    // before the first node dispatches. The terminal-state callbacks below
    // accept either 'running' or 'awaiting_approval' so that an approval
    // step that hasn't yet been resolved-back-to-running doesn't block the
    // terminal write (e.g. fork branches with one approval and one error).
    this.pipelineRun.status = 'running';

    const runComplete = new Promise<PipelineRun>((resolve) => {
      this.runPromiseResolve = resolve;
    });

    this.executeFromNode(trigger.id, this.pipelineRun.context)
      .then(async () => {
        if (this.cancelled) return;
        if (
          this.pipelineRun.status !== 'running' &&
          this.pipelineRun.status !== 'awaiting_approval'
        ) {
          return;
        }
        const at = nowISO();
        this.pipelineRun.status = 'completed';
        this.pipelineRun.completedAt = at;
        this.pipelineRun.durationMs =
          Date.parse(at) - Date.parse(this.pipelineRun.startedAt);
        await this.emit('pipeline:run:completed', {
          runId: this.runId,
          durationMs: this.pipelineRun.durationMs,
          at,
        });
        this.resolveAwaiter('completed'); // DC-5
      })
      .catch(async (err: unknown) => {
        if (this.cancelled) return;
        if (
          this.pipelineRun.status !== 'running' &&
          this.pipelineRun.status !== 'awaiting_approval'
        ) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        const nodeId = err instanceof BranchFailure ? err.nodeId : '(unknown)';
        const at = nowISO();
        this.pipelineRun.status = 'failed';
        this.pipelineRun.error = { nodeId, message };
        this.pipelineRun.completedAt = at;
        this.pipelineRun.durationMs =
          Date.parse(at) - Date.parse(this.pipelineRun.startedAt);
        await this.emit('pipeline:run:failed', {
          runId: this.runId,
          error: this.pipelineRun.error,
          at,
        });
        this.resolveAwaiter('failed'); // DC-5
      })
      .finally(() => {
        this.runPromiseResolve?.(this.pipelineRun);
      });

    return runComplete;
  }

  cancel(): void {
    if (this.cancelled || !this.running) return;
    this.cancelled = true;

    // Signal LLM streams to stop.
    this.abortController.abort();

    // Snapshot frontier before status mutations so the step.cancelled events
    // carry the set of actually-in-flight stepIds.
    const inFlight = Array.from(this.currentStepIds);

    for (const t of this.activeTimers) clearTimeout(t);
    this.activeTimers.clear();

    // Cancel hooks unblock: sleeps resolve early, token streams break, and
    // approval waits reject. Each dispatch site is responsible for returning
    // a 'cancelled' outcome once it's unblocked.
    for (const hook of this.cancelHooks) hook();
    this.cancelHooks.clear();

    const at = nowISO();
    for (const stepId of inFlight) {
      const step = this.pipelineRun.steps[stepId];
      if (step && (step.status === 'running' || step.status === 'awaiting')) {
        step.status = 'cancelled' satisfies StepStatus;
        step.completedAt = at;
        if (step.startedAt) step.durationMs = Date.parse(at) - Date.parse(step.startedAt);
      }
      // Emit synchronously — we can't await inside cancel() but we fire-and-forget here.
      this.emit('pipeline:step:cancelled', { runId: this.runId, stepId, at }).catch((_err: unknown) => {
        // Best-effort: step cancellation event emission
      });
    }

    // Every node we never reached is reported as skipped per §17.4.
    for (const node of this.definition.nodes) {
      if (!this.pipelineRun.steps[node.id]) {
        this.pipelineRun.steps[node.id] = {
          nodeId: node.id,
          status: 'skipped',
          startedAt: at,
          completedAt: at,
          durationMs: 0,
        };
        this.emit('pipeline:step:skipped', {
          runId: this.runId,
          stepId: node.id,
          reason: 'run_cancelled',
          at,
        }).catch((_err: unknown) => {
          // Best-effort: step skipped event emission during cancellation
        });
      }
    }

    this.pipelineRun.status = 'cancelled';
    this.pipelineRun.completedAt = at;
    this.pipelineRun.durationMs =
      Date.parse(at) - Date.parse(this.pipelineRun.startedAt);
    this.emit('pipeline:run:cancelled', { runId: this.runId, at }).catch((_err: unknown) => {
      // Best-effort: run cancellation event emission
    });
    this.runPromiseResolve?.(this.pipelineRun);
    this.resolveAwaiter('cancelled'); // DC-5
  }

  /**
   * Record an approval decision against a pending Approval node.
   *
   * Behavioural contracts (DC-1, DC-6, DC-7, DC-11):
   *   - DC-1: per-(userId, decision) dedup. A second `approve` from the same
   *     userId for the same stepId is a no-op for the threshold counter, and
   *     emits a `pipeline:approval:recorded` event with `reason: 'duplicate'`
   *     instead of pushing a duplicate `ApprovalRecord`. Same for `reject`.
   *   - DC-6: the `comment` argument is propagated into the
   *     `pipeline:approval:recorded` event payload.
   *   - DC-7: the dedup-then-mutate region is guarded by a per-step async
   *     lock (`approvalLocks`) so concurrent calls cannot both pass the
   *     dedup check before either has appended its record.
   *   - DC-11: when `authorizeApproval` is configured, it is called before
   *     recording. A falsy return throws `UnauthorizedApprovalError`.
   *
   * The method is `async` so the per-step lock can `await` the previous
   * holder. All historical synchronous call sites continue to work — they
   * just receive a `Promise<void>` they can ignore (or `await` for ordering).
   */
  async resolveApproval(
    runId: string,
    stepId: string,
    userId: string,
    decision: 'approve' | 'reject',
    comment?: string,
  ): Promise<void> {
    if (runId !== this.runId) return;

    // DC-11: authorize before any state mutation. Awaited so async hooks
    // are supported. Throws UnauthorizedApprovalError on rejection — the
    // caller's promise rejects synchronously-ish via microtask. We do NOT
    // hold the per-step lock during authorization; failed auth must not
    // serialize against legitimate concurrent approves.
    if (this.authorizeApproval) {
      const allowed = await this.authorizeApproval(runId, stepId, userId);
      if (!allowed) {
        throw new UnauthorizedApprovalError(runId, stepId, userId);
      }
    }

    // DC-7: chain onto any previous resolveApproval for this stepId so the
    // dedup-then-mutate body runs serially. We capture & return the new
    // tail Promise so the lock map is always advancing.
    const previous = this.approvalLocks.get(stepId) ?? Promise.resolve();
    const next = previous.then(() => this.recordApproval(runId, stepId, userId, decision, comment));
    // Swallow rejections from the chained tail — we don't want one bad
    // record to poison the lock for subsequent callers.
    this.approvalLocks.set(
      stepId,
      next.catch((_err: unknown) => { /* swallow — preserve lock chain */ }),
    );
    await next;
  }

  /**
   * Internal: the critical section of resolveApproval. Runs under the
   * per-step lock so the early-return-then-mutate region is serialized.
   */
  private async recordApproval(
    runId: string,
    stepId: string,
    userId: string,
    decision: 'approve' | 'reject',
    comment: string | undefined,
  ): Promise<void> {
    const pending = this.pendingApprovals.get(stepId);
    if (!pending) return;

    // DC-1: per-(userId, decision) dedup. Don't double-count the same user.
    const alreadyRecorded = pending.recorded.some(
      (r) => r.userId === userId && r.decision === decision,
    );
    if (alreadyRecorded) {
      // Emit a duplicate-tagged event so consumers can distinguish "already
      // approved" from a fresh record, but do NOT push another
      // ApprovalRecord and do NOT touch the threshold counter.
      this.emit('pipeline:approval:recorded', {
        runId,
        stepId,
        userId,
        decision,
        comment,
        reason: 'duplicate',
        at: nowISO(),
      }).catch((_err: unknown) => {
        // Best-effort: duplicate approval event emission
      });
      return;
    }

    const record: ApprovalRecord = { userId, decision, comment, at: nowISO() };
    pending.recorded.push(record);

    const step = this.pipelineRun.steps[stepId];
    if (step) step.approvals = [...(step.approvals ?? []), record];

    // DC-6: propagate `comment` into the event payload (was previously
    // dropped). Omitted from the payload entirely when undefined to keep
    // the wire shape minimal.
    this.emit('pipeline:approval:recorded', {
      runId,
      stepId,
      userId,
      decision,
      ...(comment !== undefined ? { comment } : {}),
      at: record.at,
    }).catch((_err: unknown) => {
      // Best-effort: approval recorded event emission
    });

    if (decision === 'reject') {
      if (pending.timer) clearTimeout(pending.timer);
      this.pendingApprovals.delete(stepId);
      pending.resolve('reject');
      return;
    }

    const approveCount = pending.recorded.filter((r) => r.decision === 'approve').length;
    if (approveCount >= pending.requiredCount) {
      if (pending.timer) clearTimeout(pending.timer);
      this.pendingApprovals.delete(stepId);
      pending.resolve('approve');
    }
  }

  getPendingApprovals(): Array<{
    stepId: string;
    approvers: ApprovalNodeData['approvers'];
    message?: string;
    requestedAt: string;
  }> {
    return Array.from(this.pendingApprovals.values()).map((p) => ({
      stepId: p.stepId,
      approvers: p.approvers,
      message: p.message,
      requestedAt: p.requestedAt,
    }));
  }

  /** Returns the number of steps currently awaiting an approval decision. */
  getPendingApprovalCount(): number {
    return this.pendingApprovals.size;
  }

  /**
   * Unblock a run that is paused at a breakpoint node.
   *
   * - `continue`: resume execution; the next breakpoint (if any) will pause again.
   * - `step_over`: resume, then pause at every immediate successor node.
   * - `resume_all`: clear all remaining breakpoints and run to completion.
   *
   * No-ops when: `runId` doesn't match this executor, the run isn't paused at
   * `stepId`, or the run has been cancelled.
   */
  resolveBreakpoint(runId: string, stepId: string, action: BreakpointAction): void {
    if (runId !== this.runId) return;

    if (action === 'resume_all') {
      this.activeBreakpoints.clear();
    } else if (action === 'step_over') {
      const successors = (this.outgoingBySource.get(stepId) ?? []).map((e) => e.target);
      for (const t of successors) this.activeBreakpoints.add(t);
    }
    // 'continue': no change to the breakpoint set.

    const resolve = this.breakpointResolvers.get(stepId);
    if (resolve) {
      this.breakpointResolvers.delete(stepId);
      resolve();
    }
  }

  // -------------------------------------------------------------------------
  // hub#2226: edit-and-continue (paused-context patching)
  //
  // While a run is `paused_at_breakpoint` at `pausedAtNodeId === stepId` the
  // operator can mutate the run's context before resuming. The pre-patch
  // context is preserved on `steps[stepId].patches[]` so a subsequent
  // `revertContextPatch` (still while paused) can roll it back.
  //
  // Implementation choice (v1): merge-mode only. JSON-Patch (RFC 6902) is
  // declared on the type union for forward compatibility but rejected at
  // runtime — keeps the inline impl small and side-steps the move/copy/test
  // semantics until a real consumer lands. The validation message is the
  // sentinel value 'unsupported-mode-jsonPatch' so callers can distinguish
  // it from validator-driven rejections.
  // -------------------------------------------------------------------------

  /**
   * Apply `contextPatch` to the run's context while it is paused at
   * `stepId`'s breakpoint. Returns a `PatchResult` carrying the pre/post
   * context snapshots and the validator outcome.
   *
   * Validation happens *before* mutation:
   *   1. Run must be `paused_at_breakpoint` with `pausedAtNodeId === stepId`.
   *   2. `contextPatch.mode` must be `'merge'` (v1).
   *   3. If a `ContextValidator` is registered for the paused step's node
   *      type, it is invoked with the *post-patch* context. A falsy return
   *      aborts the patch and `validation.ok === false` is returned with the
   *      validator's `reason`.
   *
   * On success, mutates `this.pipelineRun.context` in place (so the resumed
   * dispatch loop's local context reference picks up the changes, since
   * both reference the same object). Appends a `PatchEntry` to
   * `steps[stepId].patches`. Emits `pipeline:step:context.patched` for the
   * validated case, or `pipeline:step:context.patched-unvalidated` when no
   * validator was registered.
   *
   * Throws `InvalidRunStateError` for state-mismatch failures and
   * `PatchValidationError` for malformed patch payloads (unknown mode,
   * missing fields).
   */
  async patchPausedContext(
    stepId: string,
    contextPatch: ContextPatch,
    appliedBy = 'executor',
  ): Promise<PatchResult> {
    // Run-state guard: must be paused, and paused at this exact stepId.
    if (
      this.pipelineRun.status !== 'paused_at_breakpoint' ||
      this.pipelineRun.pausedAtNodeId !== stepId
    ) {
      throw new InvalidRunStateError(
        this.runId,
        this.pipelineRun.status,
        ['paused_at_breakpoint'],
        `patchPausedContext(${stepId}) on`,
      );
    }

    // Patch-payload guard. Merge is the only mode supported in v1.
    if (contextPatch.mode === 'jsonPatch') {
      throw new PatchValidationError(
        this.runId,
        stepId,
        'jsonPatch mode not supported in v1 (merge only)',
      );
    }
    if (contextPatch.mode !== 'merge') {
      // Defensive — exhaustive check on the discriminated union.
      throw new PatchValidationError(
        this.runId,
        stepId,
        `unknown patch mode: ${(contextPatch as { mode?: string }).mode ?? '(none)'}`,
      );
    }
    if (!contextPatch.values || typeof contextPatch.values !== 'object' || Array.isArray(contextPatch.values)) {
      throw new PatchValidationError(
        this.runId,
        stepId,
        'merge patch requires an object `values` field',
      );
    }

    const before = JSON.parse(JSON.stringify(this.pipelineRun.context)) as Record<string, unknown>;
    const candidate = deepMerge(before, contextPatch.values);

    // Validator hook: lookup by paused step's node type.
    const node = this.nodesById.get(stepId);
    const nodeType = node?.type;
    const validator = nodeType ? this.contextValidators[nodeType] : undefined;
    let validation: { ok: true } | { ok: false; reason: string } = { ok: true };
    if (validator) {
      try {
        validation = validator(candidate);
      } catch (err) {
        validation = { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
      if (!validation.ok) {
        // Patch NOT applied. No event emitted. Return the rejection.
        return {
          patchId: randomUUID(),
          before,
          after: before,
          validation,
        };
      }
    }

    const patchId = randomUUID();
    const appliedAt = nowISO();

    // Apply: mutate the run's context in place so the dispatch loop's
    // captured `context` reference (passed as a parameter through
    // executeFromNode) sees the change when it resumes.
    for (const key of Object.keys(this.pipelineRun.context)) {
      delete this.pipelineRun.context[key];
    }
    Object.assign(this.pipelineRun.context, candidate);

    const entry: PatchEntry = {
      patchId,
      appliedAt,
      beforeContext: before,
      patch: contextPatch,
      appliedBy,
      ...(validator ? {} : { unvalidated: true }),
    };

    const step = this.pipelineRun.steps[stepId] ?? {
      nodeId: stepId,
      status: 'running' satisfies StepStatus,
    };
    step.patches = [...(step.patches ?? []), entry];
    this.pipelineRun.steps[stepId] = step;

    const eventName = validator
      ? 'pipeline:step:context.patched'
      : 'pipeline:step:context.patched-unvalidated';
    await this.emit(eventName, {
      runId: this.runId,
      stepId,
      patchId,
      mode: contextPatch.mode,
      at: appliedAt,
    });

    return {
      patchId,
      before,
      after: candidate,
      validation: { ok: true },
    };
  }

  /**
   * Revert a previously-applied patch on the paused step. Only legal while
   * the run is still `paused_at_breakpoint` at the patched step — once
   * execution resumes past `pausedAtNodeId`, patches become permanent.
   *
   * Throws `InvalidRunStateError` when the run has progressed past the
   * paused step. Throws `PatchValidationError` when the patch id is unknown
   * or has already been reverted.
   *
   * On success, restores `this.pipelineRun.context` to the entry's
   * `beforeContext`, sets `revertedAt` on the patch entry, and emits
   * `pipeline:step:context.patch-reverted`.
   */
  async revertContextPatch(stepId: string, patchId: string): Promise<void> {
    if (
      this.pipelineRun.status !== 'paused_at_breakpoint' ||
      this.pipelineRun.pausedAtNodeId !== stepId
    ) {
      throw new InvalidRunStateError(
        this.runId,
        this.pipelineRun.status,
        ['paused_at_breakpoint'],
        `revertContextPatch(${stepId}, ${patchId}) on`,
      );
    }

    const step = this.pipelineRun.steps[stepId];
    const entry = step?.patches?.find((p) => p.patchId === patchId);
    if (!entry) {
      throw new PatchValidationError(this.runId, stepId, `unknown patchId "${patchId}"`);
    }
    if (entry.revertedAt) {
      throw new PatchValidationError(this.runId, stepId, `patch "${patchId}" already reverted`);
    }

    // Restore the context in place so the dispatch loop's captured
    // reference sees the rollback.
    for (const key of Object.keys(this.pipelineRun.context)) {
      delete this.pipelineRun.context[key];
    }
    Object.assign(this.pipelineRun.context, entry.beforeContext);

    const at = nowISO();
    entry.revertedAt = at;

    await this.emit('pipeline:step:context.patch-reverted', {
      runId: this.runId,
      stepId,
      patchId,
      at,
    });
  }

  /**
   * hub#2222: restart a previously-failed (or, when explicitly opted-in,
   * completed) run from `fromNodeId`. Restoration order for the dispatch
   * context:
   *
   *   1. If a single predecessor of `fromNodeId` has `output` recorded on
   *      its step execution, that output is merged into the run's stored
   *      `context` (matching the executor's normal `accumulateContext`
   *      behaviour) and used as the dispatch context.
   *   2. Otherwise the most recent `pipeline:run:checkpoint` snapshot
   *      at-or-before `fromNodeId` (loaded by the caller and passed in via
   *      `ctx`) is used.
   *   3. If neither is available, the run's existing `context` is used as-is.
   *
   * Downstream steps (every node reachable from `fromNodeId` via the
   * outgoing edge graph, including `fromNodeId` itself) are reset to
   * `pending` with their input/output/error cleared so the dispatch loop
   * sees a clean slate. The run's status returns to `running`, the
   * `error` field is cleared, `replayAttempts` increments, and a
   * `pipeline:run:resumed-from-step` event fires.
   *
   * Optional `breakpoints` honour the same semantics as the executor's
   * constructor option (handy for debugging the resumption path itself).
   *
   * Returns a Promise that resolves with the terminal `PipelineRun`
   * snapshot once the resumed dispatch loop reaches a terminal state.
   * Throws `InvalidRunStateError` synchronously when the run is not in a
   * resumable state.
   */
  async resumeFromStep(
    fromNodeId: string,
    options?: {
      /** When true, allow resuming from a completed run too. Default: false. */
      allowCompleted?: boolean;
      /** Override the dispatch-context restoration with an explicit checkpoint payload. */
      restoredContext?: Record<string, unknown>;
      /** Optional breakpoints honoured by the resumed dispatch loop. */
      breakpoints?: string[];
    },
  ): Promise<PipelineRun> {
    const allowedTerminal: Array<PipelineRun['status']> = options?.allowCompleted
      ? ['failed', 'completed']
      : ['failed'];

    if (!allowedTerminal.includes(this.pipelineRun.status)) {
      throw new InvalidRunStateError(
        this.runId,
        this.pipelineRun.status,
        allowedTerminal,
        'resumeFromStep on',
      );
    }

    const fromNode = this.nodesById.get(fromNodeId);
    if (!fromNode) {
      throw new Error(`resumeFromStep: node "${fromNodeId}" not found in pipeline definition`);
    }

    const originalFailedStepId = this.pipelineRun.error?.nodeId;

    // Restore dispatch context — predecessor output > caller-supplied
    // checkpoint > existing run context.
    const predecessorContext = this.contextFromPredecessor(fromNodeId);
    const restoredContext = predecessorContext
      ?? options?.restoredContext
      ?? this.pipelineRun.context;

    // Reset every step downstream of (and including) `fromNodeId` to a
    // clean pending state so the dispatch loop's bookkeeping starts fresh.
    const downstream = this.collectDownstream(fromNodeId);
    for (const nodeId of downstream) {
      const existing = this.pipelineRun.steps[nodeId];
      this.pipelineRun.steps[nodeId] = {
        nodeId,
        status: 'pending',
        // Preserve approvals collected on a prior attempt — they are tied
        // to the user's decision history, not to a specific attempt.
        ...(existing?.approvals ? { approvals: existing.approvals } : {}),
      };
    }
    // Drop any join state that referenced the rewound branch so re-execution
    // starts from a clean accumulation.
    for (const nodeId of downstream) {
      this.joinStates.delete(nodeId);
      this.firedJoins.delete(nodeId);
    }

    // Apply optional breakpoints requested for this resumption only.
    if (options?.breakpoints) {
      for (const bp of options.breakpoints) this.activeBreakpoints.add(bp);
    }

    // Increment the replay-attempt counter and re-prime run-level fields.
    this.pipelineRun.replayAttempts = (this.pipelineRun.replayAttempts ?? 0) + 1;
    this.pipelineRun.status = 'running';
    this.pipelineRun.error = undefined;
    this.pipelineRun.completedAt = undefined;
    this.pipelineRun.durationMs = undefined;
    this.pipelineRun.context = restoredContext;
    this.cancelled = false;
    this.currentStepIds.clear();
    this.pipelineRun.currentStepIds = [];

    const at = nowISO();
    await this.emit('pipeline:run:resumed-from-step', {
      runId: this.runId,
      fromNodeId,
      ...(originalFailedStepId !== undefined ? { originalFailedStepId } : {}),
      at,
    });

    // Re-enter the dispatch loop. Mirror the terminal-state handling that
    // `run()` wires up around its initial `executeFromNode` call so the
    // resumed run still emits `pipeline:run:completed` / `pipeline:run:failed`
    // and drains awaiters via `resolveAwaiter`.
    const resumeStartedAt = this.pipelineRun.startedAt;
    const resumePromise = new Promise<PipelineRun>((resolve) => {
      this.runPromiseResolve = resolve;
    });

    this.executeFromNode(fromNodeId, this.pipelineRun.context)
      .then(async () => {
        if (this.cancelled) return;
        if (
          this.pipelineRun.status !== 'running' &&
          this.pipelineRun.status !== 'awaiting_approval'
        ) {
          return;
        }
        const terminalAt = nowISO();
        this.pipelineRun.status = 'completed';
        this.pipelineRun.completedAt = terminalAt;
        this.pipelineRun.durationMs =
          Date.parse(terminalAt) - Date.parse(resumeStartedAt);
        await this.emit('pipeline:run:completed', {
          runId: this.runId,
          durationMs: this.pipelineRun.durationMs,
          at: terminalAt,
        });
        this.resolveAwaiter('completed');
      })
      .catch(async (err: unknown) => {
        if (this.cancelled) return;
        if (
          this.pipelineRun.status !== 'running' &&
          this.pipelineRun.status !== 'awaiting_approval'
        ) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        const nodeId = err instanceof BranchFailure ? err.nodeId : '(unknown)';
        const terminalAt = nowISO();
        this.pipelineRun.status = 'failed';
        this.pipelineRun.error = { nodeId, message };
        this.pipelineRun.completedAt = terminalAt;
        this.pipelineRun.durationMs =
          Date.parse(terminalAt) - Date.parse(resumeStartedAt);
        await this.emit('pipeline:run:failed', {
          runId: this.runId,
          error: this.pipelineRun.error,
          at: terminalAt,
        });
        this.resolveAwaiter('failed');
      })
      .finally(() => {
        this.runPromiseResolve?.(this.pipelineRun);
      });

    return resumePromise;
  }

  /**
   * Build a dispatch context from the recorded outputs of `fromNodeId`'s
   * predecessor steps when those outputs are still present on the run.
   * Mirrors the executor's normal `accumulateContext` semantics — top-level
   * object outputs merge into the context, and the `steps` slot is rebuilt
   * from every completed step's recorded output. Returns `undefined` when
   * no predecessor has a usable recorded output, signalling the caller
   * should fall back to the checkpoint (or the existing context).
   */
  private contextFromPredecessor(fromNodeId: string): Record<string, unknown> | undefined {
    const incoming = this.incomingByTarget.get(fromNodeId) ?? [];
    if (incoming.length === 0) return undefined;

    let anyPredecessorHasOutput = false;
    for (const edge of incoming) {
      const predStep = this.pipelineRun.steps[edge.source];
      if (predStep && predStep.status === 'completed' && predStep.output !== undefined) {
        anyPredecessorHasOutput = true;
        break;
      }
    }
    if (!anyPredecessorHasOutput) return undefined;

    // Start from the run's current context (which already accumulated all
    // upstream effects up to and including the failure) and re-overlay the
    // step-keyed slot from every recorded completed step. Doing the merge
    // this way preserves keys deposited by earlier branches that aren't
    // direct predecessors of `fromNodeId` (e.g. a fork peer that completed
    // before the failure landed on a different branch).
    const ctx: Record<string, unknown> = { ...this.pipelineRun.context };
    const stepsSlot: Record<string, unknown> = { ...((ctx.steps as Record<string, unknown> | undefined) ?? {}) };
    for (const [stepId, exec] of Object.entries(this.pipelineRun.steps)) {
      if (exec.status === 'completed' && exec.output !== undefined) {
        stepsSlot[stepId] = exec.output;
      }
    }
    ctx.steps = stepsSlot;
    return ctx;
  }

  /**
   * BFS from `fromNodeId` over the outgoing-edge graph; returns every node
   * reachable (including `fromNodeId` itself) so callers can reset their
   * step state.
   */
  private collectDownstream(fromNodeId: string): string[] {
    const visited = new Set<string>();
    const queue: string[] = [fromNodeId];
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (visited.has(next)) continue;
      visited.add(next);
      const outgoing = this.outgoingBySource.get(next) ?? [];
      for (const edge of outgoing) {
        if (!visited.has(edge.target)) queue.push(edge.target);
      }
    }
    return Array.from(visited);
  }

  getCurrentRun(): PipelineRun {
    return this.pipelineRun;
  }

  // -------------------------------------------------------------------------
  // DC-5: awaiter registration and resolution
  //
  // Helpers used by `PipelineModule.awaitRun(runId)` and by `onStop()`. Kept
  // here (rather than on the module) because the terminal-state transitions
  // live in this file and the resolution must happen synchronously with the
  // status mutation. Public so the module can plug in without the executor
  // exposing its private map.
  // -------------------------------------------------------------------------

  /**
   * Register a one-shot awaiter for the run owned by this executor. The
   * returned promise resolves with the terminal `PipelineRunResult` (i.e.,
   * the `PipelineRun` snapshot at the moment of completion / cancellation),
   * or rejects with the run's error when the run reaches `failed`. If the
   * run is already terminal at registration time, the promise settles on
   * the next microtask.
   *
   * The `runId` argument is validated against this executor's runId to keep
   * the call site at the module symmetric with the awaiter map shape.
   */
  registerAwaiter(runId: string): Promise<PipelineRunResult> {
    if (runId !== this.runId) {
      // The module is responsible for picking the right executor — if it
      // ever calls us with a foreign runId, that's a programming error.
      return Promise.reject(new Error(`registerAwaiter: runId ${runId} does not match executor ${this.runId}`));
    }
    return new Promise<PipelineRunResult>((resolve, reject) => {
      // Already terminal — settle on next microtask without touching the map.
      const status = this.pipelineRun.status;
      if (status === 'completed' || status === 'cancelled') {
        Promise.resolve().then(() => resolve(this.pipelineRun));
        return;
      }
      if (status === 'failed') {
        Promise.resolve().then(() => reject(this.failureFor(this.pipelineRun)));
        return;
      }
      const list = this.awaiters.get(runId) ?? [];
      list.push({ resolve, reject });
      this.awaiters.set(runId, list);
    });
  }

  /**
   * Drain all registered awaiters with the supplied terminal status. Called
   * from each terminal site (run-completed, run-failed, run-cancelled).
   * Rejection is reserved for `failed`; `cancelled` resolves with the run
   * snapshot so callers can inspect the terminal state without a try/catch.
   */
  private resolveAwaiter(status: 'completed' | 'failed' | 'cancelled'): void {
    const list = this.awaiters.get(this.runId);
    if (!list || list.length === 0) {
      this.awaiters.delete(this.runId);
      return;
    }
    this.awaiters.delete(this.runId);
    if (status === 'failed') {
      const err = this.failureFor(this.pipelineRun);
      for (const a of list) a.reject(err);
      return;
    }
    for (const a of list) a.resolve(this.pipelineRun);
  }

  /** Build an Error carrying the run's failure message and nodeId, if any. */
  private failureFor(run: PipelineRun): Error {
    const message = run.error?.message ?? 'pipeline run failed';
    const err = new Error(message);
    (err as Error & { runId?: string; nodeId?: string }).runId = run.id;
    if (run.error?.nodeId) (err as Error & { runId?: string; nodeId?: string }).nodeId = run.error.nodeId;
    return err;
  }

  // -------------------------------------------------------------------------
  // Traversal — one coroutine per active branch. Fork spawns, Join awaits.
  // -------------------------------------------------------------------------

  private async executeFromNode(
    nodeId: string,
    context: Record<string, unknown>,
  ): Promise<void> {
    if (this.cancelled) return;

    const node = this.nodesById.get(nodeId);
    if (!node) return;

    // Breakpoint gate: pause before dispatching this node if it is in the
    // active breakpoint set. Emits `pipeline:step:breakpoint`, suspends until
    // `resolveBreakpoint()` is called (or cancel() fires), then restores
    // `running` status and continues normal execution.
    if (this.activeBreakpoints.has(nodeId) && !this.cancelled) {
      const at = nowISO();
      this.pipelineRun.status = 'paused_at_breakpoint';
      this.pipelineRun.pausedAtNodeId = nodeId;
      await this.emit('pipeline:step:breakpoint', { runId: this.runId, stepId: nodeId, at });

      await new Promise<void>((resolve) => {
        this.breakpointResolvers.set(nodeId, resolve);
        const onCancel = () => {
          this.breakpointResolvers.delete(nodeId);
          this.cancelHooks.delete(onCancel);
          resolve();
        };
        this.cancelHooks.add(onCancel);
      });

      if (this.cancelled) return;
      this.pipelineRun.status = 'running';
      this.pipelineRun.pausedAtNodeId = undefined;
    }

    const outcome = await this.executeNode(node, context);

    if (this.cancelled || outcome.status === 'cancelled') return;

    if (outcome.status === 'failed') {
      const errorEdges = (this.outgoingBySource.get(nodeId) ?? []).filter(
        (e) => e.sourceHandle === 'error',
      );
      if (errorEdges.length === 0) {
        throw new BranchFailure(nodeId, outcome.error ?? 'step failed');
      }
      await Promise.all(errorEdges.map((e) => this.routeInto(e, context)));
      return;
    }

    const outgoing = this.outgoingBySource.get(nodeId) ?? [];

    // Fork fans out to every non-error edge simultaneously. All other nodes
    // follow only the edges whose sourceHandle matches the chosen output.
    if (node.data.type === 'fork') {
      const branchEdges = outgoing.filter((e) => e.sourceHandle !== 'error');
      if (branchEdges.length === 0) return;

      // §17.1–17.2: a failed fork branch should NOT kill the whole run. It
      // should deliver a `failed` JoinArrival to the nearest downstream Join
      // and let the Join's mode decide. If no Join is on the branch path,
      // the branch silently dies (we already emitted step.failed on the
      // failing node itself).
      const branchResults = await Promise.all(
        branchEdges.map((edge) =>
          this.routeInto(edge, context).then(
            () => ({ edge, failure: null as BranchFailure | null }),
            (err: unknown) => ({
              edge,
              failure: err instanceof BranchFailure ? err : null,
              rethrow: err instanceof BranchFailure ? null : err,
            }),
          ),
        ),
      );

      const unhandled: unknown[] = [];
      for (const result of branchResults) {
        const withRethrow = result as { edge: PipelineEdge; failure: BranchFailure | null; rethrow?: unknown };
        if (withRethrow.rethrow) {
          unhandled.push(withRethrow.rethrow);
          continue;
        }
        if (!result.failure) continue;
        // Walk downstream from the branch edge's target to find a Join.
        const joinHit = this.findDownstreamJoin(result.edge.target, result.edge);
        if (joinHit) {
          await this.deliverFailedJoinArrival(joinHit.joinNode, joinHit.incomingEdge, context, result.failure);
        }
        // else: branch dies silently.
      }
      if (unhandled.length > 0) throw unhandled[0];
      return;
    }

    const handle = outcome.sourceHandle ?? 'out';
    const nextEdges = outgoing.filter((e) => e.sourceHandle === handle);

    if (nextEdges.length === 0) return;

    await Promise.all(nextEdges.map((e) => this.routeInto(e, context)));
  }

  /**
   * Simple BFS from `startNodeId` following any outgoing edge until the first
   * Join is encountered. Returns the Join node and the incoming edge that
   * reaches it so the caller can key a `JoinArrival` by that edge. Returns
   * null if no Join is reachable.
   */
  private findDownstreamJoin(
    startNodeId: string,
    initialVia: PipelineEdge | null = null,
  ): { joinNode: PipelineNode; incomingEdge: PipelineEdge } | null {
    const visited = new Set<string>();
    const queue: Array<{ nodeId: string; via: PipelineEdge | null }> = [
      { nodeId: startNodeId, via: initialVia },
    ];

    while (queue.length > 0) {
      const { nodeId, via } = queue.shift()!;
      if (visited.has(nodeId)) continue;
      visited.add(nodeId);

      const node = this.nodesById.get(nodeId);
      if (!node) continue;

      if (node.data.type === 'join') {
        if (via) return { joinNode: node, incomingEdge: via };
        return null;
      }

      const outgoing = this.outgoingBySource.get(nodeId) ?? [];
      for (const edge of outgoing) {
        if (!visited.has(edge.target)) {
          queue.push({ nodeId: edge.target, via: edge });
        }
      }
    }
    return null;
  }

  private async deliverFailedJoinArrival(
    joinNode: PipelineNode,
    incomingEdge: PipelineEdge,
    context: Record<string, unknown>,
    failure: BranchFailure,
  ): Promise<void> {
    if (joinNode.data.type !== 'join') return;
    await this.handleJoinArrival(joinNode, incomingEdge, context, {
      status: 'failed',
      sourceStepId: failure.nodeId,
    });
  }

  private async routeInto(edge: PipelineEdge, context: Record<string, unknown>): Promise<void> {
    const target = this.nodesById.get(edge.target);
    if (!target) return;

    if (target.data.type === 'join') {
      await this.handleJoinArrival(target, edge, context);
      return;
    }

    await this.executeFromNode(edge.target, context);
  }

  // -------------------------------------------------------------------------
  // Single-node dispatch
  // -------------------------------------------------------------------------

  private async executeNode(
    node: PipelineNode,
    context: Record<string, unknown>,
  ): Promise<StepOutcome> {
    if (this.cancelled) return { status: 'cancelled' };

    const stepId = node.id;
    const startedAt = nowISO();
    const step: StepExecution = {
      nodeId: node.id,
      status: 'running',
      startedAt,
      input: this.snapshotContext(context),
    };
    this.pipelineRun.steps[stepId] = step;
    this.currentStepIds.add(stepId);
    this.pipelineRun.currentStepIds = Array.from(this.currentStepIds);
    await this.emit('pipeline:step:started', {
      runId: this.runId,
      stepId,
      nodeType: node.type satisfies NodeType,
      at: startedAt,
    });

    // Heartbeat scheduler (hub#1285): emit pipeline:step:heartbeat every 10s
    // for non-LLM steps while the step is in progress. LLM token events serve
    // as implicit heartbeats for the StuckRunDetector, so LLM steps are exempt.
    const cancelHeartbeat = node.data.type === 'llm'
      ? undefined
      : this.scheduleStepHeartbeat(stepId);

    let outcome: StepOutcome;
    try {
      outcome = await this.dispatch(node, context);
    } catch (err: unknown) {
      outcome = { status: 'failed', error: err instanceof Error ? err.message : String(err) };
    } finally {
      cancelHeartbeat?.();
    }

    if (this.cancelled) {
      // cancel() has already emitted step.cancelled for this step — don't
      // double-emit a terminal.
      this.currentStepIds.delete(stepId);
      this.pipelineRun.currentStepIds = Array.from(this.currentStepIds);
      return { status: 'cancelled' };
    }

    const completedAt = nowISO();
    step.completedAt = completedAt;
    step.durationMs = Date.parse(completedAt) - Date.parse(startedAt);

    if (outcome.status === 'completed') {
      step.status = 'completed';
      step.output = outcome.output;
      this.accumulateContext(node, context, outcome.output);
      await this.emit('pipeline:step:completed', {
        runId: this.runId,
        stepId,
        durationMs: step.durationMs,
        output: outcome.output,
        at: completedAt,
      });
      // DC-3: cadenced checkpoint after each successful completion. Joins
      // emit their own completion via fireJoin and have a parallel hook there.
      await this.maybeEmitCheckpoint();
    } else {
      step.status = 'failed';
      step.error = outcome.error;
      await this.emit('pipeline:step:failed', {
        runId: this.runId,
        stepId,
        error: outcome.error ?? 'unknown error',
        at: completedAt,
      });
    }

    this.currentStepIds.delete(stepId);
    this.pipelineRun.currentStepIds = Array.from(this.currentStepIds);
    return outcome;
  }

  private async dispatch(
    node: PipelineNode,
    context: Record<string, unknown>,
  ): Promise<StepOutcome> {
    switch (node.data.type) {
      case 'trigger':
        return this.execTrigger(node.data);
      case 'llm':
        return this.execLLM(node.id, node.data, context);
      case 'transform':
        return this.execTransform(node.id, node.data);
      case 'condition':
        return this.execCondition(node.data, context);
      case 'action':
        return this.execAction(node.data, node.id);
      case 'fork':
        return this.execFork(node.data);
      case 'join':
        // Join gating runs in `handleJoinArrival`; direct dispatch is a no-op.
        return { status: 'completed', output: {} };
      case 'approval':
        return this.execApproval(node.id, node.data);
      default: {
        const _exhaustive: never = node.data;
        throw new Error(`unreachable pipeline node type: ${(_exhaustive as { type: string }).type}`);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Per-node implementations
  // -------------------------------------------------------------------------

  private async execTrigger(_data: TriggerNodeData): Promise<StepOutcome> {
    await this.sleep(sampleNormal(10, 5));
    return { status: 'completed', output: this.triggerPayload, sourceHandle: 'out' };
  }

  private async execLLM(
    stepId: string,
    data: LLMNodeData,
    context: Record<string, unknown>,
  ): Promise<StepOutcome> {
    const retryPolicy = data.retryPolicy ?? { maxAttempts: 1, backoffMs: 1000, backoffMultiplier: 2 };
    let lastOutcome: StepOutcome | undefined;

    for (let attempt = 1; attempt <= retryPolicy.maxAttempts; attempt++) {
      void this.eventBus.publish('pipeline:step:attempt:started', {
        runId: this.runId,
        stepId,
        attemptNumber: attempt,
        startedAt: new Date().toISOString(),
      });

      const outcome = await this.execLLMOnce(stepId, data, context);

      if (outcome.status !== 'failed') return outcome;
      lastOutcome = outcome;

      const classification = classifyRetryability(new Error(outcome.error ?? 'LLM failed'));
      const canRetry = classification === 'transient' || retryPolicy.retryUnknown !== false;
      const willRetry = canRetry && attempt < retryPolicy.maxAttempts;

      if (willRetry) {
        const backoff = retryPolicy.backoffMs * Math.pow(retryPolicy.backoffMultiplier, attempt - 1);
        void this.eventBus.publish('pipeline:step:attempt:failed', {
          runId: this.runId,
          stepId,
          attemptNumber: attempt,
          error: outcome.error ?? 'LLM failed',
          nextBackoffMs: backoff,
          willRetry: true,
        });
        await this.sleep(backoff);
      } else {
        return outcome;
      }
    }

    return lastOutcome ?? { status: 'failed', error: 'LLM failed', sourceHandle: 'error' };
  }

  private async execLLMOnce(
    stepId: string,
    data: LLMNodeData,
    context: Record<string, unknown>,
  ): Promise<StepOutcome> {
    // Fail-fast roll — matches the mock's behaviour (§8.3): don't start
    // streaming into a response that we'll never land.
    if (Math.random() < this.failureRateLLM) {
      await this.sleep(sampleNormal(200, 100));
      return {
        status: 'failed',
        error: 'LLM provider error (injected failure rate)',
        sourceHandle: 'error',
      };
    }

    // H3 fix: interpolate {{context.X}} and {{context.X.Y}} paths against the
    // current run context before sending to the LLM provider. Unresolved paths
    // collapse to empty string — see `interpolate()` below.
    const prompt = interpolate(data.userPromptTemplate, context);
    const systemPrompt = data.systemPrompt !== undefined
      ? interpolate(data.systemPrompt, context)
      : data.systemPrompt;

    await this.emit('pipeline:llm:prompt', {
      runId: this.runId,
      stepId,
      model: data.model,
      prompt,
      at: nowISO(),
    });

    let fullResponse = '';
    let tokensIn = 0;
    let tokensOut = 0;

    const signal = this.abortController.signal;
    let streamCancelled = false;
    const cancelStream = () => { streamCancelled = true; };
    this.cancelHooks.add(cancelStream);

    // DC-14: emit `stream:opened` at `for await` entry and timestamp the
    // window between open and the first received token. The latency is
    // exposed both on the per-step `llm.firstTokenLatencyMs` field and as
    // an aggregate average via `PipelineModule.getMetrics()`.
    const streamOpenedAt = nowISO();
    const streamOpenedAtMs = Date.now();
    let firstTokenLatencyMs: number | undefined;
    await this.emit('pipeline:llm:stream:opened', {
      runId: this.runId,
      stepId,
      model: data.model,
      openedAt: streamOpenedAt,
    });

    try {
      for await (const chunk of this.llmClient.stream(data.model, systemPrompt, prompt, {
        temperature: data.temperature,
        maxTokens: data.maxTokens,
        signal,
      })) {
        if (streamCancelled || this.cancelled) break;

        if (!chunk.done) {
          if (firstTokenLatencyMs === undefined) {
            firstTokenLatencyMs = Date.now() - streamOpenedAtMs;
          }
          await this.emit('pipeline:llm:token', {
            runId: this.runId,
            stepId,
            token: chunk.token,
            at: nowISO(),
          });
        } else {
          fullResponse = chunk.response;
          tokensIn = chunk.tokensIn;
          tokensOut = chunk.tokensOut;
        }
      }
    } catch (err: unknown) {
      // AbortError or provider error
      this.cancelHooks.delete(cancelStream);
      if (this.cancelled) return { status: 'cancelled' };
      const message = err instanceof Error ? err.message : String(err);
      return { status: 'failed', error: message, sourceHandle: 'error' };
    }

    this.cancelHooks.delete(cancelStream);
    if (this.cancelled) return { status: 'cancelled' };

    await this.emit('pipeline:llm:response', {
      runId: this.runId,
      stepId,
      response: fullResponse,
      tokensIn,
      tokensOut,
      at: nowISO(),
    });

    const step = this.pipelineRun.steps[stepId];
    if (step) {
      step.llm = {
        prompt,
        response: fullResponse,
        tokensIn,
        tokensOut,
        ...(firstTokenLatencyMs !== undefined ? { firstTokenLatencyMs } : {}),
      };
    }

    return {
      status: 'completed',
      output: { response: fullResponse, tokensIn, tokensOut },
      sourceHandle: 'out',
    };
  }

  private async execTransform(stepId: string, data: TransformNodeData): Promise<StepOutcome> {
    const retryPolicy = data.retryPolicy ?? { maxAttempts: 1, backoffMs: 1000, backoffMultiplier: 2 };
    let lastOutcome: StepOutcome | undefined;

    for (let attempt = 1; attempt <= retryPolicy.maxAttempts; attempt++) {
      void this.eventBus.publish('pipeline:step:attempt:started', {
        runId: this.runId,
        stepId,
        attemptNumber: attempt,
        startedAt: new Date().toISOString(),
      });

      const outcome = await this.execTransformOnce();

      if (outcome.status !== 'failed') return outcome;
      lastOutcome = outcome;

      const classification = classifyRetryability(new Error(outcome.error ?? 'Transform failed'));
      const canRetry = classification === 'transient' || retryPolicy.retryUnknown !== false;
      const willRetry = canRetry && attempt < retryPolicy.maxAttempts;

      if (willRetry) {
        const backoff = retryPolicy.backoffMs * Math.pow(retryPolicy.backoffMultiplier, attempt - 1);
        void this.eventBus.publish('pipeline:step:attempt:failed', {
          runId: this.runId,
          stepId,
          attemptNumber: attempt,
          error: outcome.error ?? 'Transform failed',
          nextBackoffMs: backoff,
          willRetry: true,
        });
        await this.sleep(backoff);
      } else {
        return outcome;
      }
    }

    return lastOutcome ?? { status: 'failed', error: 'Transform failed', sourceHandle: 'error' };
  }

  private async execTransformOnce(): Promise<StepOutcome> {
    await this.sleep(sampleNormal(120, 60));
    if (Math.random() < this.failureRateOther) {
      return {
        status: 'failed',
        error: 'Transform error (injected failure rate)',
        sourceHandle: 'error',
      };
    }
    return { status: 'completed', output: { transformed: true }, sourceHandle: 'out' };
  }

  private async execCondition(
    data: ConditionNodeData,
    context: Record<string, unknown>,
  ): Promise<StepOutcome> {
    await this.sleep(sampleNormal(30, 15));
    const result = evaluateCondition(data.expression, context);
    return {
      status: 'completed',
      output: { result },
      sourceHandle: result ? 'true' : 'false',
    };
  }

  private async execAction(data: ActionNodeData, nodeId: string): Promise<StepOutcome> {
    const retryPolicy = data.retryPolicy ?? { maxAttempts: 1, backoffMs: 1000, backoffMultiplier: 2 };
    let lastError: string | undefined;

    for (let attempt = 1; attempt <= retryPolicy.maxAttempts; attempt++) {
      // Derive dedup key when idempotencyMode is set (hub#1286).
      const dedupKey = data.idempotencyMode === 'per-attempt'
        ? `${this.runId}:${nodeId}:${attempt}`
        : data.idempotencyMode === 'per-step'
          ? `${this.runId}:${nodeId}`
          : undefined;

      void this.eventBus.publish('pipeline:step:attempt:started', {
        runId: this.runId,
        stepId: nodeId,
        attemptNumber: attempt,
        startedAt: new Date().toISOString(),
      });

      try {
        const result = await this.dispatchAction(data, dedupKey);
        return {
          status: 'completed',
          output: result,
          sourceHandle: 'out',
        };
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        lastError = errorMsg;

        // Classify error as transient or permanent
        const classification = classifyRetryability(new Error(errorMsg));
        const canRetry = classification === 'transient' || retryPolicy.retryUnknown === true;
        const willRetry = canRetry && attempt < retryPolicy.maxAttempts;
        const backoff = retryPolicy.backoffMs * Math.pow(retryPolicy.backoffMultiplier, attempt - 1);

        if (willRetry) {
          void this.eventBus.publish('pipeline:step:attempt:failed', {
            runId: this.runId,
            stepId: nodeId,
            attemptNumber: attempt,
            error: errorMsg,
            nextBackoffMs: backoff,
            willRetry: true,
          });
        }

        if (!canRetry || attempt >= retryPolicy.maxAttempts) {
          // Permanent error or exhausted retries
          const handle = data.onError === 'fail-run' ? undefined : 'error';
          return {
            status: 'failed',
            error: lastError,
            sourceHandle: handle,
          };
        }

        // Wait before retry with exponential backoff
        await this.sleep(backoff);
      }
    }

    // Fallback (should not reach here)
    const handle = data.onError === 'fail-run' ? undefined : 'error';
    return {
      status: 'failed',
      error: lastError ?? 'Action failed',
      sourceHandle: handle,
    };
  }

  private async dispatchAction(
    data: ActionNodeData,
    dedupKey?: string,
  ): Promise<Record<string, unknown>> {
    // Idempotent dedup gate (hub#1286): if a dedupKey is present, check the
    // dedup window before dispatching. A hit means the action already ran in
    // this run/step window — return a marker result instead of re-firing.
    if (dedupKey !== undefined) {
      const DEDUP_WINDOW_MS = 5 * 60 * 1_000; // 5 min, matches SQS FIFO
      const reservation = this.actionDedupStore.putIfAbsent(
        dedupKey,
        this.runId,
        DEDUP_WINDOW_MS,
      );
      if (!reservation.reserved) {
        return { deduped: true, originalRunId: reservation.existingId, dedupKey };
      }
      // Reserved — run the action; on failure, roll back so retries can succeed.
      try {
        return await this.runDispatch(data, dedupKey);
      } catch (err: unknown) {
        this.actionDedupStore.invalidate(dedupKey);
        throw err;
      }
    }

    return this.runDispatch(data, undefined);
  }

  private async runDispatch(
    data: ActionNodeData,
    dedupKey: string | undefined,
  ): Promise<Record<string, unknown>> {
    // Only inject artificial delay and chaos when not making real API calls
    if (!this.actionApiBaseUrl) {
      await this.sleep(sampleNormal(900, 400));
      if (Math.random() < this.failureRateOther) {
        throw new Error(`Action ${data.actionType} failed (simulated)`);
      }
    }

    try {
      switch (data.actionType) {
        case 'webhook':
          return await this.execWebhook(data.config, dedupKey);
        case 'notify':
          return await this.execNotify(data.config);
        case 'update-document':
          return await this.execUpdateDocument(data.config);
        case 'post-comment':
          return await this.execPostComment(data.config);
        case 'mcp-tool':
          return await this.execMcpTool(data.config);
        default:
          throw new Error(`Unknown action type: ${data.actionType}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`${data.actionType}: ${msg}`);
    }
  }

  private async execWebhook(
    config: Record<string, unknown>,
    dedupKey?: string,
  ): Promise<Record<string, unknown>> {
    const url = config.url as string | undefined;
    const method = (config.method as string | undefined) ?? 'POST';
    const headers = (config.headers as Record<string, string> | undefined) ?? {};
    const body = config.body as unknown;
    const hmacSecret = config.hmacSecret as string | undefined;

    if (!url) {
      throw new Error('webhook: url is required');
    }

    const requestHeaders: Record<string, string> = { ...headers };
    // Pass idempotency key so the receiver can deduplicate on their side.
    if (dedupKey !== undefined) {
      requestHeaders['Idempotency-Key'] = dedupKey;
    }
    let requestBody: string | undefined;

    if (body != null) {
      requestBody = typeof body === 'string' ? body : JSON.stringify(body);
      if (!requestHeaders['Content-Type']) {
        requestHeaders['Content-Type'] = 'application/json';
      }

      // HMAC signing if secret provided (Node.js crypto)
      if (hmacSecret) {
        const crypto = await import('crypto');
        const hmac = crypto.createHmac('sha256', hmacSecret);
        hmac.update(requestBody);
        const hexSignature = hmac.digest('hex');
        requestHeaders['X-Signature-SHA256'] = hexSignature;
      }
    }

    const response = await fetch(url, {
      method,
      headers: requestHeaders,
      body: requestBody,
      signal: AbortSignal.timeout(30000),
    });

    if (!response.ok) {
      throw new Error(`webhook: HTTP ${response.status} ${response.statusText}`);
    }

    const responseText = await response.text();
    let responseData: unknown;
    try {
      responseData = JSON.parse(responseText);
    } catch {
      responseData = responseText;
    }

    return {
      actionType: 'webhook',
      ok: true,
      status: response.status,
      response: responseData,
    };
  }

  private async execNotify(config: Record<string, unknown>): Promise<Record<string, unknown>> {
    const channel = (config.channel as string | undefined) ?? 'general';
    const message = (config.message as string | undefined) ?? '';

    if (!this.actionApiBaseUrl) {
      return { actionType: 'notify', ok: true, simulated: true, config: { channel, message } };
    }

    const response = await fetch(`${this.actionApiBaseUrl}/api/rooms/${channel}/posts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: message }),
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      throw new Error(`notify: HTTP ${response.status} ${response.statusText}`);
    }

    const data = await response.json() as Record<string, unknown>;
    return { actionType: 'notify', ok: true, postId: (data as Record<string, unknown>).postId, channel };
  }

  private async execUpdateDocument(config: Record<string, unknown>): Promise<Record<string, unknown>> {
    const documentId = (config.documentId as string | undefined) ?? 'test-doc';
    const field = config.field as string | undefined;
    const value = config.value as unknown;

    if (!this.actionApiBaseUrl) {
      return { actionType: 'update-document', ok: true, simulated: true, document: { id: documentId } };
    }

    const response = await fetch(`${this.actionApiBaseUrl}/api/typed-documents/${documentId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ field, value }),
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      throw new Error(`update-document: HTTP ${response.status} ${response.statusText}`);
    }

    const data = await response.json() as Record<string, unknown>;
    return { actionType: 'update-document', ok: true, documentId, field, ...data };
  }

  private async execPostComment(config: Record<string, unknown>): Promise<Record<string, unknown>> {
    const documentId = (config.documentId as string | undefined) ?? 'test-doc';
    const body = (config.body as string | undefined) ?? (config.text as string | undefined) ?? '';
    const authorId = (config.authorId as string | undefined) ?? `pipeline:${this.runId}`;
    const sectionId = (config.sectionId as string | undefined) ?? 'general';

    if (!this.actionApiBaseUrl) {
      return { actionType: 'post-comment', ok: true, simulated: true, comment: { documentId, text: body } };
    }

    const response = await fetch(`${this.actionApiBaseUrl}/api/documents/${documentId}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sectionId, text: body, userId: authorId }),
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      throw new Error(`post-comment: HTTP ${response.status} ${response.statusText}`);
    }

    const data = await response.json() as Record<string, unknown>;
    return { actionType: 'post-comment', ok: true, commentId: (data.comment as Record<string, unknown>)?.commentId, documentId };
  }

  private async execMcpTool(_config: Record<string, unknown>): Promise<Record<string, unknown>> {
    // MCP tool execution deferred to Phase 4
    throw new Error('mcp-tool: not yet implemented (Phase 4)');
  }

  private async execFork(_data: ForkNodeData): Promise<StepOutcome> {
    await this.sleep(sampleNormal(10, 5));
    return { status: 'completed', output: {}, sourceHandle: 'out' };
  }

  private async execApproval(stepId: string, data: ApprovalNodeData): Promise<StepOutcome> {
    await this.sleep(sampleNormal(10, 5));
    const at = nowISO();
    await this.emit('pipeline:approval:requested', {
      runId: this.runId,
      stepId,
      approvers: data.approvers,
      at,
    });
    const step = this.pipelineRun.steps[stepId];
    if (step) step.status = 'awaiting';

    // DC-2: transition the run-level status while we block on a human.
    // `getRun()` consumers can now distinguish "actively executing" from
    // "blocked waiting for approval". We restore 'running' below as soon
    // as the approval resolves (decision, timeout, or cancel) — but not
    // if the run has since transitioned to a terminal state.
    if (this.pipelineRun.status === 'running') {
      this.pipelineRun.status = 'awaiting_approval';
    }

    const decision = await new Promise<'approve' | 'reject'>((resolve) => {
      const pending: PendingApproval = {
        runId: this.runId,
        stepId,
        approvers: data.approvers,
        requiredCount: Math.max(1, data.requiredCount),
        recorded: [],
        resolve,
        message: data.message,
        requestedAt: at,
      };

      // §17.3: `escalate` is deferred to Phase 5 — treat as reject so runs
      // still progress during demos.
      if (data.timeoutMs != null) {
        const timeoutAction = data.timeoutAction ?? 'reject';
        pending.timer = this.createTimer(data.timeoutMs, () => {
          if (!this.pendingApprovals.has(stepId)) return;
          const auto: ApprovalRecord = {
            userId: 'system:timeout',
            decision: timeoutAction === 'approve' ? 'approve' : 'reject',
            at: nowISO(),
          };
          pending.recorded.push(auto);
          const persistedStep = this.pipelineRun.steps[stepId];
          if (persistedStep) {
            persistedStep.approvals = [...(persistedStep.approvals ?? []), auto];
          }
          this.emit('pipeline:approval:recorded', {
            runId: this.runId,
            stepId,
            userId: auto.userId,
            decision: auto.decision,
            at: auto.at,
          }).catch((_err: unknown) => {
            // Best-effort: auto-approval timeout event emission
          });
          this.pendingApprovals.delete(stepId);
          resolve(auto.decision);
        });
      }

      this.pendingApprovals.set(stepId, pending);

      // If cancel() fires while we're blocked, unblock with reject so the
      // branch unwinds. cancel() itself emits step.cancelled.
      const onCancel = () => {
        this.pendingApprovals.delete(stepId);
        if (pending.timer) clearTimeout(pending.timer);
        resolve('reject');
      };
      this.cancelHooks.add(onCancel);
    });

    // DC-2: revert to 'running' once every approval has been recorded.
    // With Fork branches the run may still have other approval steps in
    // flight — keep `awaiting_approval` until the last one resolves.
    if (
      this.pipelineRun.status === 'awaiting_approval' &&
      this.pendingApprovals.size === 0 &&
      !this.cancelled
    ) {
      this.pipelineRun.status = 'running';
    }

    return {
      status: 'completed',
      output: { decision },
      sourceHandle: decision === 'approve' ? 'approved' : 'rejected',
    };
  }

  // -------------------------------------------------------------------------
  // Join — arrival accumulation with mode-aware firing (§17.2)
  // -------------------------------------------------------------------------

  private async handleJoinArrival(
    joinNode: PipelineNode,
    edge: PipelineEdge,
    context: Record<string, unknown>,
    override?: { status: 'completed' | 'failed' | 'cancelled'; sourceStepId?: string },
  ): Promise<void> {
    if (joinNode.data.type !== 'join') return;
    const data = joinNode.data;
    const stepId = joinNode.id;

    // Late arrival at a Join that already fired — silently drop so `any` /
    // `n_of_m` modes emit exactly one join.fired event (per §17.2).
    if (this.firedJoins.has(stepId)) return;

    // Emit step.started on first arrival so the Join has exactly one lifecycle
    // regardless of how many incoming edges fire.
    let state = this.joinStates.get(stepId);
    let firstArrival = false;
    if (!state) {
      state = { arrivals: [] };
      this.joinStates.set(stepId, state);
      firstArrival = true;
      const startedAt = nowISO();
      this.pipelineRun.steps[stepId] = {
        nodeId: stepId,
        status: 'running',
        startedAt,
      };
      this.currentStepIds.add(stepId);
      this.pipelineRun.currentStepIds = Array.from(this.currentStepIds);
      await this.emit('pipeline:step:started', {
        runId: this.runId,
        stepId,
        nodeType: 'join',
        at: startedAt,
      });
    }

    const arrivalStatus = override?.status ?? 'completed';
    state.arrivals.push({
      edgeId: edge.id,
      status: arrivalStatus,
      // Failed arrivals shouldn't pollute the merged context.
      context: arrivalStatus === 'completed' ? this.snapshotContext(context) : undefined,
      sourceStepId: override?.sourceStepId ?? edge.source,
    });

    const connectedCount = this.incomingByTarget.get(joinNode.id)?.length ?? 0;
    const required = this.requiredInputsFor(joinNode, data);
    await this.emit('pipeline:join:waiting', {
      runId: this.runId,
      stepId,
      received: state.arrivals.length,
      required,
      at: nowISO(),
    });

    // Only the firing arrival proceeds past this point.
    if (!this.shouldJoinFire(data, state.arrivals, connectedCount)) return;
    if (!firstArrival && !this.joinStates.has(stepId)) return;

    // Mark fired *before* awaiting fireJoin so concurrent arrivals that reach
    // the dispatcher during fireJoin's internal await are early-returned at
    // the top of this method.
    this.firedJoins.add(stepId);

    await this.fireJoin(joinNode, state, context);
  }

  private requiredInputsFor(joinNode: PipelineNode, data: JoinNodeData): number {
    const incoming = this.incomingByTarget.get(joinNode.id)?.length ?? 0;
    if (data.mode === 'all') return incoming;
    if (data.mode === 'any') return 1;
    return Math.min(data.n ?? incoming, incoming);
  }

  /**
   * Firing predicate, §17.2-aware for failed arrivals:
   *  - `all`: fire once every connected incoming edge has reported (any status).
   *  - `any`: fire on the first `completed` arrival. If every connected branch
   *           has reported and all are `failed`, fire so the Join can surface
   *           the failure.
   *  - `n_of_m`: fire when `completed` count reaches N. Fail fast when it
   *             becomes arithmetically impossible.
   */
  private shouldJoinFire(
    data: JoinNodeData,
    arrivals: JoinArrival[],
    connectedCount: number,
  ): boolean {
    const completed = arrivals.filter((a) => a.status === 'completed').length;
    const failed = arrivals.filter((a) => a.status === 'failed').length;
    const seen = arrivals.length;

    if (data.mode === 'all') {
      return seen >= connectedCount;
    }
    if (data.mode === 'any') {
      if (completed >= 1) return true;
      if (connectedCount > 0 && failed >= connectedCount) return true;
      return false;
    }
    // n_of_m
    const n = Math.min(data.n ?? connectedCount, connectedCount);
    if (completed >= n) return true;
    const remaining = Math.max(0, connectedCount - seen);
    if (completed + remaining < n) return true; // fail-fast — N unreachable
    return false;
  }

  private async fireJoin(
    joinNode: PipelineNode,
    state: JoinState,
    lastContext: Record<string, unknown>,
  ): Promise<void> {
    const stepId = joinNode.id;
    if (joinNode.data.type !== 'join') return;
    const data = joinNode.data;

    await this.sleep(sampleNormal(10, 5));

    const inputs = state.arrivals.map((a) => a.sourceStepId);
    const completedCount = state.arrivals.filter((a) => a.status === 'completed').length;
    const hasFailed = state.arrivals.some((a) => a.status === 'failed');
    const connectedCount = this.incomingByTarget.get(stepId)?.length ?? 0;

    // Per-mode fail decision (§17.2):
    let joinFailed = false;
    let failReason = '';
    if (data.mode === 'all') {
      joinFailed = hasFailed;
      failReason = 'one or more upstream branches failed';
    } else if (data.mode === 'any') {
      joinFailed = completedCount === 0;
      failReason = 'all upstream branches failed';
    } else {
      // n_of_m
      const n = Math.min(data.n ?? connectedCount, connectedCount);
      joinFailed = completedCount < n;
      failReason = `only ${completedCount} of required ${n} upstream branches completed`;
    }

    const at = nowISO();
    const step = this.pipelineRun.steps[stepId];
    if (step) {
      step.completedAt = at;
      if (step.startedAt) step.durationMs = Date.parse(at) - Date.parse(step.startedAt);
    }

    await this.emit('pipeline:join:fired', { runId: this.runId, stepId, inputs, at });
    this.currentStepIds.delete(stepId);
    this.pipelineRun.currentStepIds = Array.from(this.currentStepIds);
    // Clear state so late arrivals are dropped.
    this.firedJoins.add(stepId);
    this.joinStates.delete(stepId);

    if (joinFailed) {
      if (step) {
        step.status = 'failed';
        step.error = failReason;
      }
      await this.emit('pipeline:step:failed', {
        runId: this.runId,
        stepId,
        error: failReason,
        at,
      });
      const errorEdges = (this.outgoingBySource.get(stepId) ?? []).filter(
        (e) => e.sourceHandle === 'error',
      );
      if (errorEdges.length === 0) {
        throw new BranchFailure(stepId, failReason);
      }
      await Promise.all(errorEdges.map((e) => this.routeInto(e, lastContext)));
      return;
    }

    // Merge only the successful arrivals' contexts.
    const merged = this.mergeJoinContexts(
      data,
      state.arrivals.filter((a) => a.status === 'completed'),
    );
    if (step) {
      step.status = 'completed';
      step.output = merged;
    }
    Object.assign(lastContext, merged);
    await this.emit('pipeline:step:completed', {
      runId: this.runId,
      stepId,
      durationMs: step?.durationMs ?? 0,
      output: merged,
      at,
    });
    // DC-3: a Join is a step too — checkpoint here as well.
    await this.maybeEmitCheckpoint();

    const outgoing = (this.outgoingBySource.get(stepId) ?? []).filter(
      (e) => e.sourceHandle === 'out' || e.sourceHandle === undefined,
    );
    await Promise.all(outgoing.map((e) => this.routeInto(e, lastContext)));
  }

  private mergeJoinContexts(
    data: JoinNodeData,
    arrivals: JoinArrival[],
  ): Record<string, unknown> {
    const ctxs = arrivals.map((a) => a.context ?? {});
    if (data.mergeStrategy === 'array-collect') {
      return { joined: ctxs };
    }
    if (data.mergeStrategy === 'last-writer-wins') {
      return ctxs.reduce<Record<string, unknown>>((acc, c) => ({ ...acc, ...c }), {});
    }
    return ctxs.reduce<Record<string, unknown>>((acc, c) => deepMerge(acc, c), {});
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private initRun(): PipelineRun {
    // DC-2: a freshly-created run is `'pending'` until the trigger node
    // resolves and the executor enters its first `_executeStep`. The
    // promotion to `'running'` happens at the top of `run()` immediately
    // after the trigger has been located and `pipeline:run:started` has
    // fired. The reverse transition (`'running'` ↔ `'awaiting_approval'`)
    // is driven from `execApproval` and `recordApproval`.
    return {
      id: this.runId,
      pipelineId: this.definition.id,
      pipelineVersion: this.definition.publishedVersion ?? this.definition.version,
      status: 'pending',
      triggeredBy: {
        triggerType: this.definition.triggerBinding?.event ?? 'manual',
        payload: this.triggerPayload,
      },
      ownerNodeId: this.ownerNodeId,
      startedAt: nowISO(),
      currentStepIds: [],
      steps: {},
      context: {},
      pipelineDefinitionSnapshot: JSON.parse(JSON.stringify(this.definition)),
    };
  }

  private findTrigger(): PipelineNode | undefined {
    return this.definition.nodes.find((n) => n.data.type === 'trigger');
  }

  private accumulateContext(
    node: PipelineNode,
    context: Record<string, unknown>,
    output: unknown,
  ): void {
    // §17.8: stable step-keyed slot plus either scoped merge (outputKey) or
    // a top-level merge for object outputs.
    const steps = (context.steps as Record<string, unknown>) ?? {};
    steps[node.id] = output;
    context.steps = steps;

    let outputKey: string | undefined;
    if (node.data.type === 'transform') outputKey = node.data.outputKey;

    if (outputKey) {
      context[outputKey] = output;
    } else if (output && typeof output === 'object' && !Array.isArray(output)) {
      Object.assign(context, output as Record<string, unknown>);
    }
  }

  private snapshotContext(context: Record<string, unknown>): Record<string, unknown> {
    return { ...context };
  }

  /**
   * DC-3: emit a `pipeline:run:checkpoint` event when the running
   * step-completion counter ticks across the configured cadence. The
   * payload carries a deep-copy snapshot of `context` and the current
   * frontier so a WAL replay can rehydrate the run. Dual-emits the
   * deprecated dot-form via the standard `emit()` bridge.
   *
   * Disabled (no-op) when `checkpointEveryN <= 0`.
   */
  private async maybeEmitCheckpoint(): Promise<void> {
    if (this.checkpointEveryN <= 0) return;
    this.completedStepCount++;
    if (this.completedStepCount % this.checkpointEveryN !== 0) return;
    this.checkpointSequence++;
    await this.emit('pipeline:run:checkpoint', {
      runId: this.runId,
      // Deep-copy via JSON round-trip — context payloads are required
      // to be JSON-serialisable to land in the WAL anyway, and a shallow
      // snapshot would alias mutable nested state into the event log.
      context: JSON.parse(JSON.stringify(this.pipelineRun.context)) as Record<string, unknown>,
      currentStepIds: Array.from(this.currentStepIds),
      sequenceNumber: this.checkpointSequence,
      at: nowISO(),
    });
  }

  /**
   * Dual-emit helper: publishes the canonical colon-form event and schedules
   * the deprecated dot-form event as a best-effort follow-up.
   *
   * The canonical publish is fully awaited. The deprecated alias publish is
   * fire-and-forget — it does not block the executor's critical path. This
   * avoids open-handle accumulation in tests and keeps emit latency predictable.
   *
   * Limitation: only the executor's own publish sites dual-emit. External code
   * that calls `eventBus.publish('pipeline.run.started', …)` directly will NOT
   * automatically receive the colon-form event — migration of external callers
   * must be done explicitly.
   */
  private async emit<K extends keyof PipelineEventMap>(type: K, payload: PipelineEventMap[K]): Promise<void> {
    await this.eventBus.publish(type, payload);
    // Best-effort deprecated alias publish — fire-and-forget, does not block caller.
    const deprecated = CANONICAL_TO_DEPRECATED[type as string];
    if (deprecated) {
      this.eventBus.publish(deprecated as keyof PipelineEventMap, payload as PipelineEventMap[keyof PipelineEventMap]).catch((_err: unknown) => {
        // Best-effort: deprecated event alias publish — failure does not
        // affect the canonical event that was already delivered above.
      });
    }
  }

  /**
   * Schedules recurring `pipeline:step:heartbeat` emissions for the duration
   * of a non-LLM step (hub#1285). Uses `createTimer` recursively so the beats
   * participate in the existing `activeTimers` set and are cleared on cancel().
   *
   * Returns a cancellation function. The caller MUST call it (in a finally
   * block) when the step completes or errors to stop the heartbeat loop.
   */
  private scheduleStepHeartbeat(stepId: string): () => void {
    const HEARTBEAT_INTERVAL_MS = 10_000;
    let cancelled = false;
    const schedule = () => {
      if (cancelled || this.cancelled) return;
      this.createTimer(HEARTBEAT_INTERVAL_MS, () => {
        if (cancelled || this.cancelled) return;
        this.emit('pipeline:step:heartbeat', { runId: this.runId, stepId, at: nowISO() }).catch((_err: unknown) => {
          // Best-effort: heartbeat emission failure does not affect step outcome
        });
        schedule();
      });
    };
    schedule();
    return () => { cancelled = true; };
  }

  private sleep(durationMs: number): Promise<void> {
    const scaled = Math.max(50, durationMs) * this.speedMultiplier;
    return new Promise((resolve) => {
      const timer = this.createTimer(scaled, () => {
        this.cancelHooks.delete(onCancel);
        resolve();
      });
      const onCancel = () => {
        clearTimeout(timer);
        this.activeTimers.delete(timer);
        resolve();
      };
      this.cancelHooks.add(onCancel);
    });
  }

  private createTimer(ms: number, fn: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.activeTimers.delete(timer);
      fn();
    }, ms);
    this.activeTimers.add(timer);
    return timer;
  }
}

// ---------------------------------------------------------------------------
// Error type — distinguishes a branch failure (run.catch handles it) from
// a genuine bug in dispatch code.
// ---------------------------------------------------------------------------

class BranchFailure extends Error {
  constructor(public readonly nodeId: string, message: string) {
    super(message);
    this.name = 'BranchFailure';
  }
}

// ---------------------------------------------------------------------------
// Free helpers
// ---------------------------------------------------------------------------

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

function nowISO(): string {
  return new Date().toISOString();
}

// Box-Muller normal sampling, clamped per §8.2 (≥ 50ms).
function sampleNormal(mean: number, stdev: number): number {
  const u1 = Math.random() || Number.EPSILON;
  const u2 = Math.random();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return Math.max(50, mean + z * stdev);
}

function evaluateCondition(expression: string, context: Record<string, unknown>): boolean {
  // §8.4 — narrow safe subset: `context.<path> === <literal>`.
  const match = expression.match(
    /^\s*context\.([a-zA-Z0-9_.]+)\s*===\s*(?:'([^']*)'|"([^"]*)"|(-?\d+(?:\.\d+)?)|(true|false))\s*$/,
  );
  if (match) {
    const path = match[1]!;
    let expected: unknown;
    if (match[2] !== undefined) expected = match[2];
    else if (match[3] !== undefined) expected = match[3];
    else if (match[4] !== undefined) expected = Number(match[4]);
    else expected = match[5] === 'true';
    return readPath(context, path) === expected;
  }
  // Fallback: 60/40 toward true per §8.4.
  return Math.random() < 0.6;
}

function readPath(obj: Record<string, unknown>, path: string): unknown {
  let cur: unknown = obj;
  for (const key of path.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/**
 * H3 fix: resolve `{{context.X}}` and `{{context.X.Y}}` placeholders against
 * the current run context. Unresolved paths (missing or null/undefined values)
 * collapse to empty string — converting "missing context" to a run failure
 * would be worse than sending an empty placeholder to the LLM.
 */
function interpolate(template: string, context: Record<string, unknown>): string {
  return template.replace(/\{\{\s*context\.([\w.]+)\s*\}\}/g, (_match, path: string) => {
    const segments = path.split('.');
    let value: unknown = context;
    for (const seg of segments) {
      if (value === null || typeof value !== 'object' || !(seg in (value as object))) {
        return '';
      }
      value = (value as Record<string, unknown>)[seg];
    }
    return value === undefined || value === null ? '' : String(value);
  });
}

function deepMerge(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const prev = out[k];
    if (
      prev &&
      typeof prev === 'object' &&
      !Array.isArray(prev) &&
      v &&
      typeof v === 'object' &&
      !Array.isArray(v)
    ) {
      out[k] = deepMerge(prev as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}
