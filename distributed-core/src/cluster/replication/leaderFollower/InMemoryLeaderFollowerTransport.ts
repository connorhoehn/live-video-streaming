/**
 * U4 — In-process reference transport.
 *
 * Wires multiple `LeaderFollower` instances together in a single process
 * for tests. Each node constructs its own `InMemoryLeaderFollowerTransport`
 * and connects them via `connect(localId, peerTransport)` (or by passing
 * a shared registry). Sends are delivered asynchronously via microtask
 * so the leader's `submit` can return before followers process the
 * message — matching the async-replication semantics of the protocol.
 *
 * NOT for production use: there's no flow control, no backpressure, no
 * partition simulation beyond what the test wires explicitly.
 */

import type { NodeId } from '../../partition';
import type {
  LeaderFollowerTransport,
  ReplicationMessage,
} from './LeaderFollowerTransport';

/**
 * Shared in-process bus. All transports created via the same `Bus`
 * instance can `send` to each other by `NodeId`. Tests typically
 * create one bus and one transport per node.
 *
 * Drops (one-shot or by predicate) and partitions can be simulated
 * by toggling the `dropFilter` on the bus or by removing entries
 * from the registry.
 */
export class LeaderFollowerBus<TCommand> {
  private readonly transports = new Map<NodeId, InMemoryLeaderFollowerTransport<TCommand>>();

  /**
   * Optional drop predicate. When returns `true` for `(from, to, msg)`,
   * the message is silently dropped. Default: never drop.
   */
  public dropFilter: (
    from: NodeId,
    to: NodeId,
    msg: ReplicationMessage<TCommand>,
  ) => boolean = () => false;

  register(nodeId: NodeId, transport: InMemoryLeaderFollowerTransport<TCommand>): void {
    this.transports.set(nodeId, transport);
  }

  unregister(nodeId: NodeId): void {
    this.transports.delete(nodeId);
  }

  /**
   * Deliver a message from `from` to `to`. Resolves once the receiver's
   * handler has been scheduled — NOT once it has finished. Tests that
   * need to wait for apply should poll on the receiving node's state.
   */
  async deliver(
    from: NodeId,
    to: NodeId,
    msg: ReplicationMessage<TCommand>,
  ): Promise<void> {
    if (this.dropFilter(from, to, msg)) return;
    const target = this.transports.get(to);
    if (!target) return;
    // Microtask hop so the sender's call site returns before the receiver
    // applies. Mirrors real-network async semantics.
    await Promise.resolve();
    await target._receive(msg);
  }
}

/**
 * Reference in-memory transport. Constructed with the local node id and
 * a shared {@link LeaderFollowerBus}. The bus dispatches `send()` to
 * the registered receiver transport on the same bus.
 */
export class InMemoryLeaderFollowerTransport<TCommand>
  implements LeaderFollowerTransport<TCommand>
{
  private handler: ((msg: ReplicationMessage<TCommand>) => Promise<void>) | null = null;

  constructor(
    public readonly localNodeId: NodeId,
    private readonly bus: LeaderFollowerBus<TCommand>,
  ) {
    this.bus.register(localNodeId, this);
  }

  async send(target: NodeId, msg: ReplicationMessage<TCommand>): Promise<void> {
    await this.bus.deliver(this.localNodeId, target, msg);
  }

  onReceive(handler: (msg: ReplicationMessage<TCommand>) => Promise<void>): void {
    this.handler = handler;
  }

  /** Disconnect from the bus (simulates a node crash). */
  disconnect(): void {
    this.bus.unregister(this.localNodeId);
  }

  /** Re-attach to the bus (simulates a node restart). */
  reconnect(): void {
    this.bus.register(this.localNodeId, this);
  }

  /** Internal: invoked by the bus when a message arrives. */
  async _receive(msg: ReplicationMessage<TCommand>): Promise<void> {
    if (this.handler) await this.handler(msg);
  }
}
