/**
 * Base class for all errors thrown by distributed-core primitives.
 * Consumers can do: `if (err instanceof CoreError) { ... }` for programmatic handling.
 *
 * The `code` field is a stable string identifier safe for use in conditionals.
 * The `name` always matches the subclass name for stack-trace readability.
 */
export class CoreError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class NotStartedError extends CoreError {
  constructor(primitive: string) {
    super('not-started', `${primitive} is not started — call start() first`);
  }
}

export class AlreadyStartedError extends CoreError {
  constructor(primitive: string) {
    super('already-started', `${primitive} is already started`);
  }
}

export class ConflictError extends CoreError {
  constructor(resource: string, detail?: string) {
    super('conflict', detail ? `Conflict on "${resource}": ${detail}` : `Conflict on "${resource}"`);
  }
}

export class TimeoutError extends CoreError {
  constructor(operation: string, ms: number) {
    super('timeout', `${operation} timed out after ${ms}ms`);
  }
}

/**
 * Thrown when a resource transfer is requested to a node that is not currently
 * in the alive membership set (e.g., it has left or failed).
 */
export class InvalidTransferTargetError extends CoreError {
  constructor(public readonly targetNodeId: string) {
    super(
      'invalid-transfer-target',
      `Cannot transfer to node "${targetNodeId}": not in alive membership`,
    );
  }
}

/**
 * Thrown when an operation (e.g., extend) is attempted on a lock that this
 * node does not currently hold.
 */
export class NotOwnedError extends CoreError {
  constructor(public readonly lockId: string) {
    super('not-owned', `Cannot extend lock "${lockId}": lock is not held`);
  }
}

/**
 * Thrown when an operation targets a session (or channel) that is not owned
 * by the local node. The caller must redirect the request to the owning node.
 */
export class SessionNotLocalError extends CoreError {
  constructor(public readonly sessionId: string) {
    super('session-not-local', `Session "${sessionId}" is not owned by this node`);
  }
}

/**
 * Thrown when a WAL-dependent operation (replay, compact) is called on an
 * EventBus that was not configured with a WAL file path.
 */
export class WalNotConfiguredError extends CoreError {
  constructor(operation: string) {
    super('wal-not-configured', `WAL not configured: cannot ${operation}`);
  }
}

/**
 * Thrown by `ClusterLeaderElection.guard()` (and equivalents) when the leader's
 * fencing token changes during a guarded operation — i.e., a new leader was
 * elected (or the original leader was deposed and re-elected) while the guarded
 * function was still running. The caller must abort any side-effects.
 */
export class StaleLeaderError extends CoreError {
  constructor(
    public readonly groupId: string,
    public readonly heldEpoch: bigint,
    public readonly observedEpoch: bigint | null,
  ) {
    super(
      'stale-leader',
      observedEpoch === null
        ? `Stale leader for group "${groupId}": held epoch ${heldEpoch.toString()} but lock is no longer held`
        : `Stale leader for group "${groupId}": held epoch ${heldEpoch.toString()} but observed epoch ${observedEpoch.toString()}`,
    );
  }
}

/**
 * Thrown by ConnectionRegistry when a reconnect is attempted for a connection
 * currently owned by a remote node rather than the local node.
 */
export class RemoteOwnerError extends CoreError {
  constructor(public readonly connectionId: string, public readonly remoteNodeId: string) {
    super(
      'remote-owner',
      `Cannot reconnect '${connectionId}': owned by remote node '${remoteNodeId}'.`,
    );
  }
}

/**
 * Thrown by ForwardingRouter when the target resource is owned by the local node.
 * Callers should handle the request directly instead of forwarding.
 * Kept for API compatibility; now extends CoreError.
 */
export class LocalResourceError extends CoreError {
  constructor(public readonly resourceId: string) {
    super(
      'local-resource',
      `Resource "${resourceId}" is owned by the local node — caller should handle it directly`,
    );
    this.name = 'LocalResourceError';
  }
}

/**
 * Thrown by ForwardingRouter when no route can be found for the given resource.
 * Kept for API compatibility; now extends CoreError.
 */
export class UnroutableResourceError extends CoreError {
  constructor(public readonly resourceId: string) {
    super('unroutable-resource', `No route found for resource "${resourceId}"`);
    this.name = 'UnroutableResourceError';
  }
}

/**
 * Thrown by EntityRegistry implementations when an operation references an
 * entity that does not exist (e.g., transferEntity / updateEntity on a
 * never-claimed entityId).
 */
export class EntityNotFoundError extends CoreError {
  constructor(public readonly entityId: string) {
    super('entity-not-found', `Entity "${entityId}" not found`);
  }
}

/**
 * Thrown by EntityRegistry.proposeEntity when the entityId is already owned.
 * Carries the current owner for caller diagnostics.
 */
export class EntityAlreadyExistsError extends CoreError {
  constructor(public readonly entityId: string, public readonly ownerNodeId?: string) {
    super(
      'entity-already-exists',
      ownerNodeId
        ? `Entity "${entityId}" already owned by node "${ownerNodeId}"`
        : `Entity "${entityId}" already exists`,
    );
  }
}

/**
 * Thrown by EntityRegistry implementations when an operation requires the
 * caller to be the entity's owner but it is not.
 */
export class NotOwnedByNodeError extends CoreError {
  constructor(public readonly entityId: string, public readonly nodeId: string) {
    super(
      'not-owned-by-node',
      `Entity "${entityId}" is not owned by node "${nodeId}"`,
    );
  }
}

/**
 * Thrown by KeyManager when a PEM-encoded key supplied to the constructor
 * cannot be parsed by Node's crypto module. Validation happens eagerly so
 * callers fail fast at construction rather than lazily on first sign().
 */
export class InvalidKeyError extends CoreError {
  constructor(public readonly keyKind: 'private' | 'public', cause?: unknown) {
    super(
      'invalid-key',
      cause instanceof Error
        ? `Invalid ${keyKind} key PEM: ${cause.message}`
        : `Invalid ${keyKind} key PEM`,
    );
  }
}

/**
 * Thrown by `KeyManager#decrypt` when an `EncryptedPayload` is missing the
 * required `salt` field. Pre-v0.3.4 payloads written without a per-encryption
 * salt are no longer decryptable since v0.4.0 — re-encrypt with the current
 * `encrypt()` to upgrade. See the v0.4.0 migration guide for the
 * data-migration script.
 */
export class MalformedEncryptedPayloadError extends CoreError {
  constructor(detail?: string) {
    super(
      'malformed-encrypted-payload',
      detail
        ? `Malformed encrypted payload: ${detail}`
        : 'Malformed encrypted payload: missing required `salt` field',
    );
  }
}

/**
 * Thrown by `PipelineExecutor.resolveApproval` when the configured
 * `authorizeApproval` hook (on `PipelineModuleConfig`) refuses the caller.
 *
 * Note: this error is part of the public API surface but is NOT yet
 * re-exported from `src/index.ts`. Consumers must import it directly from
 * `distributed-core/src/common/errors` until it is added to the package
 * boundary. (Exports to `src/index.ts` are intentionally NOT modified by
 * this change.)
 */
export class UnauthorizedApprovalError extends CoreError {
  constructor(
    public readonly runId: string,
    public readonly stepId: string,
    public readonly userId: string,
  ) {
    super(
      'unauthorized-approval',
      `User "${userId}" is not authorized to resolve approval for step "${stepId}" of run "${runId}"`,
    );
  }
}

/**
 * Thrown by `PipelineExecutor.resumeFromStep` / `PipelineModule.resumeFromStep`
 * when the run is not in a state that supports resumption. Restart-from-failure
 * (hub#2222) only allows resuming runs that have reached a terminal `failed`
 * (or, when explicitly opted into, `completed`) state — calling on a still-
 * running, paused, awaiting-approval, or cancelled run is a programming error.
 *
 * Note: this error is part of the public API surface but is NOT yet re-exported
 * from `src/index.ts`. Consumers must import it directly from
 * `distributed-core/src/common/errors` until it is added to the package
 * boundary.
 */
export class InvalidRunStateError extends CoreError {
  constructor(
    public readonly runId: string,
    public readonly currentStatus: string,
    public readonly expectedStatuses: string[],
    operation: string,
  ) {
    super(
      'invalid-run-state',
      `Cannot ${operation} run "${runId}" in status "${currentStatus}" — expected one of [${expectedStatuses.join(', ')}]`,
    );
  }
}

/**
 * Thrown by `PipelineExecutor.patchPausedContext` /
 * `PipelineModule.patchPausedContext` when the supplied `ContextPatch`
 * payload is malformed (e.g. unsupported `mode`, missing fields). Distinct
 * from validator rejection — validator failures return
 * `{ ok: false, reason }` on the `PatchResult` rather than throwing, so the
 * caller can surface the rejection without `try/catch` boilerplate.
 *
 * Also thrown by `revertContextPatch` when the patch id is unknown or has
 * already been reverted; in those cases the run is otherwise valid but the
 * specific patch operation cannot proceed.
 *
 * Note: this error is part of the public API surface but is NOT yet
 * re-exported from `src/index.ts`. Consumers must import it directly from
 * `distributed-core/src/common/errors` until it is added to the package
 * boundary.
 */
export class PatchValidationError extends CoreError {
  constructor(
    public readonly runId: string,
    public readonly stepId: string,
    detail: string,
  ) {
    super(
      'patch-validation',
      `Patch on run "${runId}" step "${stepId}" rejected: ${detail}`,
    );
  }
}

/**
 * Thrown by receiver paths (EntityRegistrySyncAdapter, EventBus, Transport
 * adapters, WAL replay) when an inbound wire envelope carries a wire-format
 * version that this binary does not support. See the v0.4.x wire-format
 * versioning RFC at `docs/specs/v0.4-wire-format-versioning.md` for the
 * full compatibility-window contract.
 *
 * `shape` identifies the envelope kind ('Message', 'EntityUpdate',
 * 'BusEvent', 'WALEntry'). `expected` is the set of versions this binary
 * accepts (the current `LIBRARY_WIRE_VERSION` and one minor back-compat).
 * `received` is the value seen on the wire.
 *
 * Note: this error is part of the public API surface but is NOT yet
 * re-exported from `src/index.ts`. Consumers must import it directly from
 * `distributed-core/src/common/errors` until it is added to the package
 * boundary. (Exports to `src/index.ts` are intentionally NOT modified by
 * this change.)
 */
export class WireFormatVersionError extends CoreError {
  constructor(
    public readonly shape: string,
    public readonly expected: number[],
    public readonly received: number,
  ) {
    super(
      'wire-format-version',
      `Unsupported wire-format version for "${shape}": received v=${received}, expected v in [${expected.join(', ')}]`,
    );
  }
}

/**
 * Thrown by MetricsRegistry when a name is registered as one metric type
 * (Counter / Gauge / Histogram) and then re-registered as a different type.
 */
export class MetricConflictError extends CoreError {
  constructor(
    public readonly metricKey: string,
    public readonly existingType: string,
    public readonly attemptedType: string,
  ) {
    super(
      'metric-conflict',
      `Metric "${metricKey}" already registered as ${existingType}, cannot re-register as ${attemptedType}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Peer-addressed delivery (v0.4.3) — see docs/specs/v0.4-peer-addressed-delivery.md
// ---------------------------------------------------------------------------

/**
 * Thrown when the requested peer is not present in the cluster's
 * `MembershipTable`. Distinct from {@link PeerNotAliveError}: not-found means
 * a stale or unknown peerId; not-alive means the peer is known but not in an
 * alive-enough state.
 */
export class PeerNotFoundError extends CoreError {
  constructor(public readonly peerId: string) {
    super('peer-not-found', `Peer "${peerId}" is not present in the membership table`);
  }
}

/**
 * Thrown when the requested peer is in a non-deliverable state — i.e.
 * `DEAD`, or `LEAVING` without `allowLeaving: true`.
 */
export class PeerNotAliveError extends CoreError {
  constructor(public readonly peerId: string, public readonly status: string) {
    super(
      'peer-not-alive',
      `Peer "${peerId}" is not alive (status: ${status})`,
    );
  }
}

/**
 * Thrown when an at-least-once `sendToPeer` exhausts its retry budget without
 * receiving an ack from the receiver.
 */
export class PeerSendTimeoutError extends CoreError {
  constructor(
    public readonly peerId: string,
    public readonly topic: string,
    public readonly timeoutMs: number,
  ) {
    super(
      'peer-send-timeout',
      `sendToPeer to "${peerId}" topic "${topic}" timed out after ${timeoutMs}ms`,
    );
  }
}

/**
 * Thrown when `requestPeer` reaches its deadline before a response envelope
 * (`kind: 'res'`) arrives.
 */
export class PeerRequestTimeoutError extends CoreError {
  constructor(
    public readonly peerId: string,
    public readonly topic: string,
    public readonly timeoutMs: number,
  ) {
    super(
      'peer-request-timeout',
      `requestPeer to "${peerId}" topic "${topic}" timed out after ${timeoutMs}ms`,
    );
  }
}

/**
 * Thrown when a per-peer outbound queue is full and the configured
 * backpressure mode is `'fail-fast'`.
 */
export class PeerBackpressureError extends CoreError {
  constructor(public readonly peerId: string, public readonly queueSize: number) {
    super(
      'peer-backpressure',
      `Outbound queue for peer "${peerId}" is full (size ${queueSize})`,
    );
  }
}

/**
 * Thrown on the caller side when the remote `onPeerRequest` handler threw.
 * Carries the remote error's serialised shape via `remoteCode` /
 * `remoteMessage` so callers can reason about the failure programmatically.
 *
 * Stack frames are deliberately NOT carried across the wire (size + security).
 */
export class PeerHandlerError extends CoreError {
  constructor(
    public readonly remoteCode: string,
    public readonly remoteMessage: string,
    public readonly topic?: string,
  ) {
    super(
      'peer-handler-error',
      `Remote peer handler threw${topic ? ` for topic "${topic}"` : ''}: [${remoteCode}] ${remoteMessage}`,
    );
  }
}

/**
 * Thrown on a pending `requestPeer` promise when the target peer departs the
 * cluster mid-flight (transitions to DEAD or is removed from the membership
 * table). Callers may retry against a new owner.
 */
export class PeerDisconnectedError extends CoreError {
  constructor(public readonly peerId: string) {
    super(
      'peer-disconnected',
      `Peer "${peerId}" disconnected before the request completed`,
    );
  }
}
