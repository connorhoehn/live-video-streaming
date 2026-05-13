/**
 * RaftRpcRouter — thin adapter mapping Raft RPCs onto PeerMessaging.
 *
 * Each Raft RPC (RequestVote, PreVote, AppendEntries, InstallSnapshot, plus
 * client-forwarding) is mapped to a PeerMessaging `requestPeer` call on the
 * outbound side and an `onPeerRequest` registration on the inbound side.
 *
 * Timeout tiers:
 *   - heartbeat  (AppendEntries)    — short, default 200ms
 *   - election   (RequestVote, PreVote) — medium, default 500ms
 *   - snapshot   (InstallSnapshot)  — long, default 30 000ms
 *   - client     (write/read fwd)   — medium-long, default 5 000ms
 *
 * Multi-Raft (F2): the router demultiplexes inbound RPCs by `request.groupId`
 * to a per-group handler set registered via `registerGroup(groupId, handlers)`.
 * A request with no `groupId` field defaults to the `'default'` group — this
 * is the backwards-compat lever that keeps single-Raft consumers working
 * unchanged. The legacy `onRequestVote/...` API installs into the `'default'`
 * bucket, so existing code paths still work.
 */

import type { PeerMessaging } from '../../../messaging/peer/PeerMessaging';
import type {
  RequestVoteRequest,
  RequestVoteResponse,
  PreVoteRequest,
  PreVoteResponse,
  AppendEntriesRequest,
  AppendEntriesResponse,
  InstallSnapshotRequest,
  InstallSnapshotResponse,
  ClientWriteRequest,
  ClientWriteResponse,
  ClientReadRequest,
  ClientReadResponse,
} from '../rpc-types';
import { RAFT_TOPICS, DEFAULT_RAFT_GROUP_ID, resolveGroupId } from '../rpc-types';
import { CoreError } from '../../../common/errors';

type Unsubscribe = () => void;

/**
 * Duck-typed signer/verifier interface for Raft RPC payload signing.
 *
 * Both `KeyManager` and `RotatingKeyManager` satisfy this interface, so
 * callers can inject either one without a direct dependency on the
 * identity module.
 */
export interface RaftRpcSigner {
  signClusterPayload<T extends object>(payload: T): T & { signature: string; signedBy: string; signedAt: number };
  verifyClusterPayload(payload: { signature?: string; signedBy?: string; signedAt?: number; [key: string]: unknown }): boolean;
}

export interface RaftRpcRouterConfig {
  /** Short timeout for AppendEntries (heartbeats). Default: 200ms. */
  heartbeatTimeoutMs?: number;
  /** Medium timeout for RequestVote / PreVote. Default: 500ms. */
  electionTimeoutMs?: number;
  /** Long timeout for InstallSnapshot. Default: 30 000ms. */
  snapshotTimeoutMs?: number;
  /** Timeout for client write/read forwarding. Default: 5 000ms. */
  clientTimeoutMs?: number;
  /**
   * Optional signer for Raft RPC payloads. When provided, all outbound
   * RPCs are signed with `signClusterPayload()` and all inbound RPCs
   * are verified with `verifyClusterPayload()`. When omitted, RPCs are
   * sent and accepted unsigned (backwards-compat default).
   */
  signer?: RaftRpcSigner;
  /**
   * Optional MetricsRegistry for RPC-level observability. When provided,
   * the router emits `raft.rpc.signature.failures` and
   * `raft.rpc.signature.verified` counters.
   */
  metrics?: import('../../../monitoring/metrics/MetricsRegistry').MetricsRegistry;
}

/**
 * Per-group inbound-handler bundle. Every Raft group registers one of these
 * via `registerGroup(groupId, handlers)`. A handler that is omitted simply
 * causes the router to throw `RaftRpcUnregisteredGroupError`-style errors
 * for that RPC type within that group. In practice a `RaftNode` always
 * supplies the full bundle.
 */
export interface PerGroupRpcHandlers {
  onRequestVote?: (req: RequestVoteRequest, from: string) => Promise<RequestVoteResponse>;
  onPreVote?: (req: PreVoteRequest, from: string) => Promise<PreVoteResponse>;
  onAppendEntries?: (req: AppendEntriesRequest, from: string) => Promise<AppendEntriesResponse>;
  onInstallSnapshot?: (req: InstallSnapshotRequest, from: string) => Promise<InstallSnapshotResponse>;
  onClientWrite?: (req: ClientWriteRequest, from: string) => Promise<ClientWriteResponse>;
  onClientRead?: (req: ClientReadRequest, from: string) => Promise<ClientReadResponse>;
}

/**
 * Thrown when an inbound Raft RPC arrives for a `groupId` that has no
 * registered handler bundle. The error is propagated through PeerMessaging's
 * request/response machinery so the caller sees an explicit failure rather
 * than a silent drop or timeout.
 */
export class RaftRpcUnregisteredGroupError extends CoreError {
  readonly groupId: string;
  readonly topic: string;
  constructor(groupId: string, topic: string) {
    super(
      'raft-rpc-unregistered-group',
      `RaftRpcRouter: no handler registered for groupId='${groupId}' on topic '${topic}'`,
    );
    this.groupId = groupId;
    this.topic = topic;
  }
}

/**
 * Thrown when an inbound Raft RPC fails signature verification. This
 * prevents unauthenticated nodes from injecting Raft messages into the
 * cluster. The error is propagated back to the caller via PeerMessaging.
 */
export class RaftRpcSignatureError extends CoreError {
  readonly from: string;
  readonly topic: string;
  constructor(from: string, topic: string) {
    super(
      'raft-rpc-signature',
      `RaftRpcRouter: signature verification failed for RPC from '${from}' on topic '${topic}'`,
    );
    this.from = from;
    this.topic = topic;
  }
}

/** Internal: which RPC type a topic carries. */
type RpcType =
  | 'requestVote'
  | 'preVote'
  | 'appendEntries'
  | 'installSnapshot'
  | 'clientWrite'
  | 'clientRead';

const TOPIC_TO_RPC: Record<string, RpcType> = {
  [RAFT_TOPICS.REQUEST_VOTE]: 'requestVote',
  [RAFT_TOPICS.PRE_VOTE]: 'preVote',
  [RAFT_TOPICS.APPEND_ENTRIES]: 'appendEntries',
  [RAFT_TOPICS.INSTALL_SNAPSHOT]: 'installSnapshot',
  [RAFT_TOPICS.CLIENT_WRITE]: 'clientWrite',
  [RAFT_TOPICS.CLIENT_READ]: 'clientRead',
};

export class RaftRpcRouter {
  private unsubscribers: Unsubscribe[] = [];
  private isRunning = false;

  /**
   * Per-group inbound handler bundles. Indexed by groupId. The `'default'`
   * entry is populated by the legacy `onRequestVote/...` calls and by any
   * caller that explicitly registers `'default'` via `registerGroup`.
   */
  private readonly groupHandlers = new Map<string, PerGroupRpcHandlers>();

  /**
   * Per-topic dispatcher install state. We register exactly one handler per
   * topic with `peer.onPeerRequest`; that handler demultiplexes by
   * `request.groupId`. Lazy: installed on first registration so existing
   * tests that never register a handler don't see surprise topic dispatchers.
   */
  private readonly installedTopics = new Set<string>();

  private readonly signer?: RaftRpcSigner;
  private readonly metrics?: import('../../../monitoring/metrics/MetricsRegistry').MetricsRegistry;

  constructor(
    private readonly peer: PeerMessaging,
    private readonly nodeId: string,
    private readonly config?: RaftRpcRouterConfig,
  ) {
    this.signer = config?.signer;
    this.metrics = config?.metrics;
  }

  // -------------------------------------------------------------------------
  // Outbound RPCs
  // -------------------------------------------------------------------------

  private signOutbound<T extends object>(payload: T): T {
    if (!this.signer) return payload;
    // signClusterPayload returns T & {signature, signedBy, signedAt} — the extra fields
    // are stripped or ignored by the receiver, so the widened return is safe to narrow back.
    return this.signer.signClusterPayload(payload) as T;
  }

  async requestVote(
    targetId: string,
    req: RequestVoteRequest,
  ): Promise<RequestVoteResponse> {
    return this.peer.requestPeer<RequestVoteRequest, RequestVoteResponse>(
      targetId,
      RAFT_TOPICS.REQUEST_VOTE,
      this.signOutbound(req),
      { timeoutMs: this.config?.electionTimeoutMs ?? 500 },
    );
  }

  async preVote(
    targetId: string,
    req: PreVoteRequest,
  ): Promise<PreVoteResponse> {
    return this.peer.requestPeer<PreVoteRequest, PreVoteResponse>(
      targetId,
      RAFT_TOPICS.PRE_VOTE,
      this.signOutbound(req),
      { timeoutMs: this.config?.electionTimeoutMs ?? 500 },
    );
  }

  async appendEntries(
    targetId: string,
    req: AppendEntriesRequest,
  ): Promise<AppendEntriesResponse> {
    return this.peer.requestPeer<AppendEntriesRequest, AppendEntriesResponse>(
      targetId,
      RAFT_TOPICS.APPEND_ENTRIES,
      this.signOutbound(req),
      { timeoutMs: this.config?.heartbeatTimeoutMs ?? 200 },
    );
  }

  async installSnapshot(
    targetId: string,
    req: InstallSnapshotRequest,
  ): Promise<InstallSnapshotResponse> {
    return this.peer.requestPeer<InstallSnapshotRequest, InstallSnapshotResponse>(
      targetId,
      RAFT_TOPICS.INSTALL_SNAPSHOT,
      this.signOutbound(req),
      { timeoutMs: this.config?.snapshotTimeoutMs ?? 30_000 },
    );
  }

  async forwardWrite(
    leaderId: string,
    req: ClientWriteRequest,
  ): Promise<ClientWriteResponse> {
    return this.peer.requestPeer<ClientWriteRequest, ClientWriteResponse>(
      leaderId,
      RAFT_TOPICS.CLIENT_WRITE,
      this.signOutbound(req),
      { timeoutMs: this.config?.clientTimeoutMs ?? 5_000 },
    );
  }

  async forwardRead(
    leaderId: string,
    req: ClientReadRequest,
  ): Promise<ClientReadResponse> {
    return this.peer.requestPeer<ClientReadRequest, ClientReadResponse>(
      leaderId,
      RAFT_TOPICS.CLIENT_READ,
      this.signOutbound(req),
      { timeoutMs: this.config?.clientTimeoutMs ?? 5_000 },
    );
  }

  // -------------------------------------------------------------------------
  // Inbound: per-group multiplex API
  // -------------------------------------------------------------------------

  /**
   * Register a per-group inbound handler bundle. The bundle replaces any
   * previous bundle registered for the same `groupId`. The router lazily
   * installs a single dispatcher per RPC topic on first registration; each
   * dispatcher demultiplexes inbound requests by `request.groupId` (missing
   * → `'default'`).
   *
   * Unregistered groups produce a `RaftRpcUnregisteredGroupError`, which is
   * surfaced through PeerMessaging's request/response machinery rather than
   * being silently dropped.
   */
  registerGroup(groupId: string, handlers: PerGroupRpcHandlers): void {
    this.groupHandlers.set(groupId, handlers);
    this.ensureTopicDispatchers();
  }

  /**
   * Remove the handler bundle for `groupId`. Subsequent inbound RPCs for
   * that group will fail with `RaftRpcUnregisteredGroupError`. Topic
   * dispatchers themselves stay installed until `stop()` so that other
   * groups continue to work.
   */
  unregisterGroup(groupId: string): void {
    this.groupHandlers.delete(groupId);
  }

  /** Whether a handler bundle is registered for `groupId`. */
  hasGroup(groupId: string): boolean {
    return this.groupHandlers.has(groupId);
  }

  /**
   * Ensure a single dispatcher is installed for every Raft RPC topic. Each
   * dispatcher reads `request.groupId` (defaulting to `'default'`) and
   * routes to the matching per-group handler.
   */
  private ensureTopicDispatchers(): void {
    for (const topic of Object.values(RAFT_TOPICS)) {
      if (this.installedTopics.has(topic)) continue;
      this.installTopicDispatcher(topic);
      this.installedTopics.add(topic);
    }
  }

  private installTopicDispatcher(topic: string): void {
    const rpcType = TOPIC_TO_RPC[topic]!;
    const unsub = this.peer.onPeerRequest<unknown, unknown>(
      topic,
      async (ctx) => this.dispatch(rpcType, topic, ctx.payload, ctx.from),
    );
    this.unsubscribers.push(unsub);
  }

  /**
   * Verify the inbound payload's signature (when a signer is configured)
   * and strip signature fields so handlers receive the clean RPC payload.
   */
  private verifyAndStripSignature(
    payload: unknown,
    from: string,
    topic: string,
  ): unknown {
    if (!this.signer) return payload;
    const obj = payload as Record<string, unknown>;
    if (!this.signer.verifyClusterPayload(obj)) {
      this.metrics?.counter('raft.rpc.signature.failures', { topic }).inc();
      throw new RaftRpcSignatureError(from, topic);
    }
    this.metrics?.counter('raft.rpc.signature.verified', { topic }).inc();
    // Strip signature metadata — handlers should not see it.
    const { signature: _sig, signedBy: _by, signedAt: _at, ...clean } = obj;
    return clean;
  }

  private async dispatch(
    rpcType: RpcType,
    topic: string,
    payload: unknown,
    from: string,
  ): Promise<unknown> {
    const verified = this.verifyAndStripSignature(payload, from, topic);
    const groupId = resolveGroupId(verified);
    const handlers = this.groupHandlers.get(groupId);
    if (!handlers) {
      throw new RaftRpcUnregisteredGroupError(groupId, topic);
    }
    switch (rpcType) {
      case 'requestVote': {
        if (!handlers.onRequestVote) {
          throw new RaftRpcUnregisteredGroupError(groupId, topic);
        }
        return handlers.onRequestVote(verified as RequestVoteRequest, from);
      }
      case 'preVote': {
        if (!handlers.onPreVote) {
          throw new RaftRpcUnregisteredGroupError(groupId, topic);
        }
        return handlers.onPreVote(verified as PreVoteRequest, from);
      }
      case 'appendEntries': {
        if (!handlers.onAppendEntries) {
          throw new RaftRpcUnregisteredGroupError(groupId, topic);
        }
        return handlers.onAppendEntries(verified as AppendEntriesRequest, from);
      }
      case 'installSnapshot': {
        if (!handlers.onInstallSnapshot) {
          throw new RaftRpcUnregisteredGroupError(groupId, topic);
        }
        return handlers.onInstallSnapshot(verified as InstallSnapshotRequest, from);
      }
      case 'clientWrite': {
        if (!handlers.onClientWrite) {
          throw new RaftRpcUnregisteredGroupError(groupId, topic);
        }
        return handlers.onClientWrite(verified as ClientWriteRequest, from);
      }
      case 'clientRead': {
        if (!handlers.onClientRead) {
          throw new RaftRpcUnregisteredGroupError(groupId, topic);
        }
        return handlers.onClientRead(verified as ClientReadRequest, from);
      }
      default: {
        const _exhaustive: never = rpcType;
        throw new Error(`unreachable RPC type: ${_exhaustive}`);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Inbound: legacy single-Raft API (back-compat shim onto 'default' group)
  // -------------------------------------------------------------------------
  //
  // Each on<Rpc> call merges the handler into the 'default' group bundle so
  // existing single-Raft consumers (RaftEntityRegistry, tests, etc.) continue
  // to work unchanged. Calling these is equivalent to registering a partial
  // PerGroupRpcHandlers bundle under groupId === DEFAULT_RAFT_GROUP_ID.

  private mergeDefaultHandler(patch: PerGroupRpcHandlers): void {
    const existing = this.groupHandlers.get(DEFAULT_RAFT_GROUP_ID) ?? {};
    this.groupHandlers.set(DEFAULT_RAFT_GROUP_ID, { ...existing, ...patch });
    this.ensureTopicDispatchers();
  }

  onRequestVote(
    handler: (req: RequestVoteRequest, from: string) => Promise<RequestVoteResponse>,
  ): void {
    this.mergeDefaultHandler({ onRequestVote: handler });
  }

  onPreVote(
    handler: (req: PreVoteRequest, from: string) => Promise<PreVoteResponse>,
  ): void {
    this.mergeDefaultHandler({ onPreVote: handler });
  }

  onAppendEntries(
    handler: (req: AppendEntriesRequest, from: string) => Promise<AppendEntriesResponse>,
  ): void {
    this.mergeDefaultHandler({ onAppendEntries: handler });
  }

  onInstallSnapshot(
    handler: (req: InstallSnapshotRequest, from: string) => Promise<InstallSnapshotResponse>,
  ): void {
    this.mergeDefaultHandler({ onInstallSnapshot: handler });
  }

  onClientWrite(
    handler: (req: ClientWriteRequest, from: string) => Promise<ClientWriteResponse>,
  ): void {
    this.mergeDefaultHandler({ onClientWrite: handler });
  }

  onClientRead(
    handler: (req: ClientReadRequest, from: string) => Promise<ClientReadResponse>,
  ): void {
    this.mergeDefaultHandler({ onClientRead: handler });
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  start(): void {
    this.isRunning = true;
  }

  stop(): void {
    for (const unsub of this.unsubscribers) unsub();
    this.unsubscribers = [];
    this.installedTopics.clear();
    this.groupHandlers.clear();
    this.isRunning = false;
  }

  /** Returns true if start() has been called and stop() has not. */
  get running(): boolean {
    return this.isRunning;
  }
}
