/**
 * U4 — Leader-follower replication transport.
 *
 * Caller-supplied transport contract. The library does NOT provide network
 * coupling — see `Transport.ts` for the broader pattern. Reference
 * implementation: `InMemoryLeaderFollowerTransport`.
 *
 * The transport carries three message kinds:
 *   - `append`     — the leader streams an apply command at sequence `seq`.
 *   - `snapshot`   — the leader bootstraps / catches a follower up by
 *                    shipping serialised state plus the last-applied seq.
 *   - `heartbeat`  — leader-liveness ping; followers update last-seen ts
 *                    and apply NOTHING.
 *
 * Send is best-effort and fire-and-forget: the leader does not await all
 * follower acks (this is NOT a quorum protocol). Followers that fall
 * behind detect out-of-order `append` and mark themselves "needs snapshot";
 * the consumer arranges for the leader to call `requestSnapshot()`.
 */

import type { NodeId } from '../../partition';

/**
 * A single replication wire-message.
 *
 *   - `append` — apply command `cmd` at sequence `seq`. Followers apply
 *                only if `seq === lastAppliedSeq + 1`; otherwise they
 *                self-flag for snapshot catch-up.
 *   - `snapshot` — restore opaque state and set `lastAppliedSeq = lastSeq`.
 *   - `heartbeat` — leader-liveness ping. `seq` is informational (the
 *                  leader's current latest committed seq). No apply.
 */
export type ReplicationMessage<TCommand> =
  | { readonly type: 'append'; readonly seq: number; readonly cmd: TCommand }
  | { readonly type: 'snapshot'; readonly lastSeq: number; readonly state: unknown }
  | { readonly type: 'heartbeat'; readonly seq: number };

/**
 * Caller-supplied replication transport. The library is transport-agnostic;
 * consumers wire whatever they need (HTTP, WebSocket, in-process for tests).
 *
 * `send` is best-effort: it MAY resolve before the message reaches the
 * peer. Errors thrown are swallowed by the leader (replication is async).
 *
 * `onReceive` registers a single handler for inbound messages. Implementations
 * MAY allow multiple registrations or replace the previous handler — the
 * `LeaderFollower` only registers once per `start()`.
 */
export interface LeaderFollowerTransport<TCommand> {
  /** Send a replication message to a specific peer. Best-effort, async. */
  send(target: NodeId, msg: ReplicationMessage<TCommand>): Promise<void>;

  /**
   * Register the inbound message handler. Called on the receiving side
   * (followers, or a former leader after demotion). Handler MUST be
   * awaited per-message in delivery order; the in-memory reference impl
   * guarantees serial delivery per peer pair.
   */
  onReceive(handler: (msg: ReplicationMessage<TCommand>) => Promise<void>): void;
}
