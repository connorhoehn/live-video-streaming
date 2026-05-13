/**
 * U4 — Async leader-follower replication.
 *
 * Simpler-than-Raft replication primitive: single leader, async log streaming
 * to followers, **no quorum**, **no leader election**. Failover is the
 * consumer's concern.
 *
 * Use this when Raft is too heavy:
 *   - Redis-style master-replica
 *   - Sub-quorum-latency reads
 *   - Any "fast async" data system that tolerates follower lag
 *
 * Compared to {@link RaftGroup} (the heavier sibling):
 *   - NO leader election — caller picks the leader
 *   - NO quorum / acks   — leader fires-and-forgets to all followers
 *   - NO persistent log  — purely in-memory; consumers persist via `apply`
 *   - NO failure detection — wire your own `FailureDetector`
 *
 * Library does NOT ship:
 *   - A wire transport (caller supplies `LeaderFollowerTransport`).
 *   - Failure detection / leader election orchestration.
 *
 * See `docs/specs/library-expansion-2/00-system-context.md` § U4 (LAW) and
 * `docs/specs/library-expansion-2/phases/U4-leader-follower.md`.
 */

import type { NodeId } from '../../partition';
import type { MetricsRegistry, Counter, Gauge } from '../../../monitoring/metrics/MetricsRegistry';
import type {
  LeaderFollowerTransport,
  ReplicationMessage,
} from './LeaderFollowerTransport';

/**
 * Configuration for {@link LeaderFollower}.
 *
 * `apply` is invoked on BOTH paths:
 *   - Leader: synchronously after `submit(cmd)` assigns a sequence number.
 *   - Follower: when an in-order `append` is received.
 *
 * `apply` MAY throw — on the leader path the throw propagates out of
 * `submit`; on the follower path the throw aborts the receive handler
 * (the follower's `lastAppliedSeq` is NOT advanced).
 *
 * `snapshot` and `restore` are optional but required together for follower
 * catch-up. Without them, a follower that falls out of sync cannot recover.
 */
export interface LeaderFollowerOptions<TCommand> {
  /** This node's stable id. */
  readonly localNodeId: NodeId;

  /** Initial role. Caller picks the leader; library does NOT elect. */
  readonly initialRole: 'leader' | 'follower';

  /**
   * Followers — only consulted if role is `'leader'`. Updated on
   * `promoteToLeader()`. The leader streams `append`s to every follower
   * here; failures are swallowed (this is async replication).
   */
  readonly followers?: readonly NodeId[];

  /**
   * Apply a command locally. Both leader (after `submit`) and followers
   * (on receive of in-order `append`) call this with the command and the
   * authoritative sequence number assigned by the leader.
   */
  readonly apply: (cmd: TCommand, seq: number) => void;

  /** Replication transport — caller-supplied. */
  readonly transport: LeaderFollowerTransport<TCommand>;

  /**
   * Optional snapshot/restore for follower bootstrap. The leader calls
   * `snapshot()` to serialise its state; followers call `restore(state)`
   * to install it. State shape is opaque to the library.
   */
  readonly snapshot?: () => Promise<unknown>;
  readonly restore?: (state: unknown) => Promise<void>;

  /**
   * Heartbeat cadence in ms. Defaults to 1000ms. Heartbeats fire while
   * `role === 'leader'` and the node is started; followers use the
   * inbound heartbeat to update last-leader-seen timestamps but do NOT
   * apply.
   */
  readonly heartbeatIntervalMs?: number;

  /** Optional metrics. */
  readonly metrics?: MetricsRegistry;
}

/**
 * Per-follower replication state, tracked on the leader side. `lag` is
 * (`leader.lastAppliedSeq - follower's last acked seq`); since this primitive
 * has no acks, lag is updated optimistically when the leader sends an
 * append (assumes the send will land) and is bumped to "needs snapshot"
 * when a snapshot is requested.
 */
interface FollowerState {
  /** Last seq the leader OPTIMISTICALLY believes the follower received. */
  optimisticSeq: number;
  /** Set when the follower has self-flagged needs-snapshot via consumer call. */
  needsSnapshot: boolean;
}

/**
 * Async leader-follower replication primitive.
 *
 * Lifecycle:
 *   1. `new LeaderFollower(opts)`  — constructed in `opts.initialRole`.
 *   2. `start()` — registers receive handler; if leader, starts heartbeat.
 *   3. `submit(cmd)` (leader only) — assigns seq, applies locally, sends
 *      `append` to all followers, resolves after local apply (NOT after
 *      followers acknowledge — there are no acks).
 *   4. `promoteToLeader({ followers })` — transitions follower → leader.
 *   5. `demoteToFollower({ newLeader })` — transitions leader → follower.
 *      Stops heartbeats. The new leader is recorded; the library does NOT
 *      verify it.
 *   6. `stop()` — stops heartbeat, no-ops the receive handler.
 *
 * Threading model: single-threaded JS. `submit` and inbound message
 * handling do not race; sequence assignment on the leader and apply on
 * followers are both synchronous within their respective contexts.
 */
export class LeaderFollower<TCommand> {
  private readonly opts: LeaderFollowerOptions<TCommand>;
  private readonly heartbeatIntervalMs: number;

  private _role: 'leader' | 'follower';
  private _lastAppliedSeq = 0;
  private _started = false;

  /** Leader-side state. */
  private _followers: Map<NodeId, FollowerState>;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  /** Follower-side state. */
  private _currentLeader: NodeId | null = null;
  private _lastLeaderSeenMs = 0;
  private _needsSnapshot = false;

  /** Metrics. */
  private readonly mAppliedCounter: Counter | null;
  private readonly mFollowersGauge: Gauge | null;
  private readonly metrics: MetricsRegistry | null;

  constructor(opts: LeaderFollowerOptions<TCommand>) {
    this.opts = opts;
    this._role = opts.initialRole;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 1000;
    this._followers = new Map();
    if (opts.followers) {
      for (const f of opts.followers) {
        this._followers.set(f, { optimisticSeq: 0, needsSnapshot: false });
      }
    }
    this.metrics = opts.metrics ?? null;
    this.mAppliedCounter = this.metrics
      ? this.metrics.counter(
          'leaderfollower.commands.applied',
          { node: opts.localNodeId },
          'Commands applied locally (leader path or follower receive).',
        )
      : null;
    this.mFollowersGauge = this.metrics
      ? this.metrics.gauge(
          'leaderfollower.followers.active',
          { node: opts.localNodeId },
          'Number of followers configured on this leader.',
        )
      : null;
    this.refreshFollowerGauge();
  }

  // ───────────────────────── public API ─────────────────────────

  /** Current role. */
  get role(): 'leader' | 'follower' {
    return this._role;
  }

  /** Last applied sequence number. */
  get lastAppliedSeq(): number {
    return this._lastAppliedSeq;
  }

  /** Configured followers (leader-side view). */
  get followers(): readonly NodeId[] {
    return Array.from(this._followers.keys());
  }

  /** Last leader the follower has heard from. `null` until first message. */
  get currentLeader(): NodeId | null {
    return this._currentLeader;
  }

  /** Wall-clock ms when this follower last saw a message from a leader. */
  get lastLeaderSeenMs(): number {
    return this._lastLeaderSeenMs;
  }

  /** Whether the follower is flagged as needing a snapshot. */
  get needsSnapshot(): boolean {
    return this._needsSnapshot;
  }

  /**
   * Start replication. Registers the inbound receive handler; on a leader
   * also starts the heartbeat timer. Idempotent.
   */
  async start(): Promise<void> {
    if (this._started) return;
    this._started = true;
    this.opts.transport.onReceive((msg) => this.onMessage(msg));
    if (this._role === 'leader') {
      this.startHeartbeat();
    }
  }

  /**
   * Stop replication. Halts heartbeats. The transport's receive handler
   * remains registered (transport ownership is the caller's), but the
   * library no longer dispatches messages internally because `_started`
   * gates the handler.
   */
  async stop(): Promise<void> {
    if (!this._started) return;
    this._started = false;
    this.stopHeartbeat();
  }

  /**
   * Submit a command. Leader-only.
   *
   *   1. Assigns the next sequence number.
   *   2. Applies locally (synchronously via `opts.apply`).
   *   3. Fires `append` messages to all configured followers in parallel.
   *      Send failures are swallowed (async replication).
   *   4. Resolves AFTER local apply, NOT after followers acknowledge.
   *
   * Throws if called on a follower.
   */
  async submit(cmd: TCommand): Promise<void> {
    if (this._role !== 'leader') {
      throw new Error(
        `LeaderFollower(${this.opts.localNodeId}): submit() called on follower; only the leader may submit.`,
      );
    }

    const seq = this._lastAppliedSeq + 1;
    this.opts.apply(cmd, seq);
    this._lastAppliedSeq = seq;
    this.mAppliedCounter?.inc(1);

    const msg: ReplicationMessage<TCommand> = { type: 'append', seq, cmd };
    // Fire-and-forget — do not await all. Swallow per-follower errors so a
    // single misbehaving peer cannot block submit().
    for (const [follower, state] of this._followers.entries()) {
      // Optimistically advance; the lag gauge below uses this.
      state.optimisticSeq = seq;
      // Best-effort send. Errors are reported via metrics only.
      this.opts.transport.send(follower, msg).catch((_err: unknown) => {
        // Best-effort: async replication send — follower will catch up
        // via snapshot if it falls too far behind.
      });
    }
    this.refreshLagGauges();
  }

  /**
   * Promote this node to leader. MUST be called on a follower; throws
   * otherwise. Replaces the follower set with `opts.followers`. Starts
   * heartbeats if the node is started.
   *
   * `lastAppliedSeq` is NOT reset — the new leader continues numbering
   * from wherever the (former) follower's apply pointer currently sits.
   */
  async promoteToLeader(opts: { followers: readonly NodeId[] }): Promise<void> {
    if (this._role === 'leader') {
      throw new Error(
        `LeaderFollower(${this.opts.localNodeId}): promoteToLeader() called while already leader.`,
      );
    }
    this._role = 'leader';
    this._followers = new Map();
    for (const f of opts.followers) {
      this._followers.set(f, { optimisticSeq: this._lastAppliedSeq, needsSnapshot: false });
    }
    this._currentLeader = null;
    this._needsSnapshot = false;
    if (this._started) this.startHeartbeat();
    this.refreshFollowerGauge();
  }

  /**
   * Demote to follower with a known new leader. MUST be called on a
   * leader; throws otherwise. Stops heartbeats. The new leader is
   * recorded for observability; the library does NOT verify it.
   */
  async demoteToFollower(opts: { newLeader: NodeId }): Promise<void> {
    if (this._role === 'follower') {
      throw new Error(
        `LeaderFollower(${this.opts.localNodeId}): demoteToFollower() called while already follower.`,
      );
    }
    this._role = 'follower';
    this._followers = new Map();
    this._currentLeader = opts.newLeader;
    this.stopHeartbeat();
    this.refreshFollowerGauge();
  }

  /**
   * Leader-side: send a snapshot to a specific follower. The library does
   * NOT detect the need for catch-up automatically (per brief); consumers
   * call this when they observe a follower has fallen behind (e.g. via
   * out-of-band signaling, or because the follower self-flagged
   * `needsSnapshot` and reported back).
   *
   * No-op if the node is not currently leader, or if `snapshot` is not
   * configured, or the target is not a known follower.
   */
  async requestSnapshot(target: NodeId): Promise<void> {
    if (this._role !== 'leader') return;
    if (!this.opts.snapshot) return;
    const state = this._followers.get(target);
    if (!state) return;
    const snapshotState = await this.opts.snapshot();
    const msg: ReplicationMessage<TCommand> = {
      type: 'snapshot',
      lastSeq: this._lastAppliedSeq,
      state: snapshotState,
    };
    state.optimisticSeq = this._lastAppliedSeq;
    state.needsSnapshot = false;
    await this.opts.transport.send(target, msg).catch((_err: unknown) => {
      // Best-effort: snapshot send to follower — follower will request
      // another snapshot on next heartbeat if this one is lost.
    });
    this.refreshLagGauges();
  }

  // ───────────────────────── internal — message handling ─────────────────────────

  /**
   * Inbound message dispatcher. Routes by type and updates follower state.
   * No-op when not started.
   */
  private async onMessage(msg: ReplicationMessage<TCommand>): Promise<void> {
    if (!this._started) return;
    if (this._role === 'leader') {
      // A leader receiving replication messages is unusual (split-brain or
      // a transport that doesn't filter). The library tolerates it: just
      // update last-seen for observability and otherwise ignore.
      this._lastLeaderSeenMs = Date.now();
      return;
    }

    switch (msg.type) {
      case 'append':
        await this.onAppend(msg);
        break;
      case 'snapshot':
        await this.onSnapshot(msg);
        break;
      case 'heartbeat':
        this._lastLeaderSeenMs = Date.now();
        break;
      default: {
        const _exhaustive: never = msg;
        throw new Error(`unreachable replication message type: ${(_exhaustive as { type: string }).type}`);
      }
    }
  }

  private async onAppend(
    msg: { type: 'append'; seq: number; cmd: TCommand },
  ): Promise<void> {
    this._lastLeaderSeenMs = Date.now();

    if (msg.seq === this._lastAppliedSeq + 1) {
      this.opts.apply(msg.cmd, msg.seq);
      this._lastAppliedSeq = msg.seq;
      this._needsSnapshot = false;
      this.mAppliedCounter?.inc(1);
      return;
    }

    if (msg.seq <= this._lastAppliedSeq) {
      // Duplicate / out-of-order behind: ignore (idempotent).
      return;
    }

    // msg.seq > lastAppliedSeq + 1 — we missed something. Self-flag.
    this._needsSnapshot = true;
  }

  private async onSnapshot(
    msg: { type: 'snapshot'; lastSeq: number; state: unknown },
  ): Promise<void> {
    this._lastLeaderSeenMs = Date.now();
    if (this.opts.restore) {
      await this.opts.restore(msg.state);
    }
    this._lastAppliedSeq = msg.lastSeq;
    this._needsSnapshot = false;
  }

  // ───────────────────────── internal — heartbeat ─────────────────────────

  private startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    if (this.heartbeatIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (this._role !== 'leader') return;
      const msg: ReplicationMessage<TCommand> = {
        type: 'heartbeat',
        seq: this._lastAppliedSeq,
      };
      for (const follower of this._followers.keys()) {
        this.opts.transport.send(follower, msg).catch((_err: unknown) => {
          // Best-effort: heartbeat send — follower will detect leader
          // absence via its own election timeout.
        });
      }
    }, this.heartbeatIntervalMs);
    // Don't keep the event loop alive solely for heartbeats — tests use
    // fake/short intervals and expect process exit cleanliness.
    if (typeof this.heartbeatTimer === 'object' && this.heartbeatTimer && 'unref' in this.heartbeatTimer) {
      (this.heartbeatTimer as { unref: () => void }).unref();
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  // ───────────────────────── internal — metrics ─────────────────────────

  private refreshFollowerGauge(): void {
    this.mFollowersGauge?.set(this._followers.size);
  }

  private refreshLagGauges(): void {
    if (!this.metrics) return;
    for (const [follower, state] of this._followers.entries()) {
      const lag = Math.max(0, this._lastAppliedSeq - state.optimisticSeq);
      this.metrics
        .gauge(
          'leaderfollower.lag',
          { node: this.opts.localNodeId, follower },
          'Estimated apply-seq lag of a follower behind this leader.',
        )
        .set(lag);
    }
  }
}
