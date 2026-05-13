import { Transport } from '../Transport';
import { NodeId, Message } from '../../types';
import { EventEmitter } from 'events';
import { NotStartedError } from '../../common/errors';

/**
 * In-memory transport adapter for local testing and simulations
 * Provides fast, deterministic communication without network overhead
 */
export class InMemoryAdapter extends Transport {
  private static registry = new Map<string, InMemoryAdapter>();
  private static partitioned = new Set<string>(); // "fromId→toId"
  private static delays = new Map<string, number>(); // "fromId→toId" → ms
  private nodeId: NodeId;
  private eventEmitter = new EventEmitter();
  private isStarted = false;

  constructor(nodeId: NodeId) {
    super();
    this.nodeId = nodeId;
  }

  async start(): Promise<void> {
    if (this.isStarted) return;
    
    InMemoryAdapter.registry.set(this.nodeId.id, this);
    this.isStarted = true;
    this.emit('started');
  }

  async stop(): Promise<void> {
    if (!this.isStarted) return;
    
    InMemoryAdapter.registry.delete(this.nodeId.id);
    this.eventEmitter.removeAllListeners();
    this.isStarted = false;
    this.emit('stopped');
  }

  async send(message: Message, target: NodeId): Promise<void> {
    if (!this.isStarted) {
      throw new NotStartedError('InMemoryAdapter');
    }

    const targetAdapter = InMemoryAdapter.registry.get(target.id);
    if (!targetAdapter) {
      // Silently ignore missing targets (simulates network unreachability)
      // This is normal when nodes leave the cluster
      return;
    }

    // Partition simulation: drop message if this pair is isolated.
    const pairKey = `${this.nodeId.id}→${target.id}`;
    if (InMemoryAdapter.partitioned.has(pairKey)) return;

    // Delay simulation: defer delivery if a delay is configured.
    const delayMs = InMemoryAdapter.delays.get(pairKey);
    if (delayMs !== undefined && delayMs > 0) {
      const stamped2 = Transport.stampWireVersion(message);
      setTimeout(() => {
        if (!Transport.acceptWireVersion(stamped2)) return;
        targetAdapter.eventEmitter.emit('message', stamped2);
      }, delayMs);
      return;
    }

    // Stamp wire-format version on the outbound envelope (RFC §6.3).
    const stamped = Transport.stampWireVersion(message);

    // Simulate async delivery with next tick
    process.nextTick(() => {
      // Framing-layer wire-format-version gate. Drop messages outside the
      // supported window before any registered handler observes them.
      if (!Transport.acceptWireVersion(stamped)) return;
      targetAdapter.eventEmitter.emit('message', stamped);
    });
  }

  onMessage(callback: (message: Message) => void): void {
    this.eventEmitter.on('message', callback);
  }

  removeMessageListener(callback: (message: Message) => void): void {
    this.eventEmitter.removeListener('message', callback);
  }

  getConnectedNodes(): NodeId[] {
    return Array.from(InMemoryAdapter.registry.keys())
      .filter(id => id !== this.nodeId.id)
      .map(id => InMemoryAdapter.registry.get(id)!.nodeId);
  }

  getLocalNodeInfo(): NodeId {
    return this.nodeId;
  }

  /**
   * Clear all adapters from registry (for testing)
   */
  static clearRegistry(): void {
    InMemoryAdapter.registry.clear();
    InMemoryAdapter.partitioned.clear();
    InMemoryAdapter.delays.clear();
  }

  /** Bidirectionally block messages between two nodes. */
  static addPartition(a: string, b: string): void {
    InMemoryAdapter.partitioned.add(`${a}→${b}`);
    InMemoryAdapter.partitioned.add(`${b}→${a}`);
  }

  /** Remove a bidirectional partition. */
  static removePartition(a: string, b: string): void {
    InMemoryAdapter.partitioned.delete(`${a}→${b}`);
    InMemoryAdapter.partitioned.delete(`${b}→${a}`);
  }

  /** Clear all partitions. */
  static clearPartitions(): void {
    InMemoryAdapter.partitioned.clear();
  }

  /** Add a one-way message delay (ms) from `from` to `to`. */
  static addDelay(from: string, to: string, ms: number): void {
    InMemoryAdapter.delays.set(`${from}→${to}`, ms);
  }

  /** Clear all delay rules. */
  static clearDelays(): void {
    InMemoryAdapter.delays.clear();
  }
}
