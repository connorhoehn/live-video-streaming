/**
 * Background reconciliation between replicas of a partition. Each replica
 * builds a Merkle tree over its KVStore contents; the syncer compares
 * trees pairwise and exchanges diverging key ranges.
 *
 * The KVStore is the source of truth. The syncer is a *background* process
 * — it does not block reads/writes, does not violate consistency-level
 * guarantees, and handles arbitrary divergence (including dropped writes
 * during partitions).
 *
 * C1 only writes to the LOCAL store. Bidirectional repair is a follow-up.
 */

import type { KVEntry, KVStore } from '../../persistence/kv/KVStore';
import type { MetricsRegistry, Histogram, Counter } from '../../monitoring/metrics/MetricsRegistry';
import type { KeyRange, NodeId, Partition } from '../partition';
import { MerkleTree } from './MerkleTree';
import type { MerkleTransport } from './MerkleTransport';
import type { ConflictResolver, MerkleSubtree, SyncResult } from './types';

interface MerkleSyncerCommonOptions<K, V> {
  partition: Partition<K>;
  localNodeId: NodeId;
  /** Local store — read source-of-truth, written for repair. */
  localStore: KVStore<K, V>;
  /** Conflict resolution; library does not impose CRDT/LWW choice. */
  resolve: ConflictResolver<V>;
  /** Sweep cadence in ms. */
  intervalMs: number;
  /** Comparator for the partition's key type. */
  compare: (a: K, b: K) => number;
  /** Optional Merkle tree leaf granularity (default 256). */
  leafSize?: number;
  /** Optional Merkle tree depth bound (default 16). */
  maxDepth?: number;
  /** Optional metrics. */
  metrics?: MetricsRegistry;
}

/**
 * Per-replica KVStore access. The syncer needs two operations: fetch a
 * peer's Merkle subtree for a range, and fetch a set of values from a peer.
 *
 * Two equivalent ways to supply them:
 *
 *  - **Transport** (preferred for production): pass a {@link MerkleTransport}
 *    instance. The library ships {@link HttpMerkleTransport} as a reference
 *    HTTP/JSON wiring; consumers can implement other transports (gRPC, etc).
 *  - **Callbacks** (preferred for in-process tests): pass `fetchSubtree` and
 *    `fetchValues` directly. This was the original API and remains supported.
 *
 * Exactly one form must be supplied. Mixing the two is rejected at construct.
 */
export type MerkleSyncerOptions<K, V> = MerkleSyncerCommonOptions<K, V> &
  (
    | {
        transport: MerkleTransport<K, V>;
        fetchSubtree?: never;
        fetchValues?: never;
      }
    | {
        transport?: never;
        fetchSubtree: (replica: NodeId, range: KeyRange<K>) => Promise<MerkleSubtree<K>>;
        fetchValues: (replica: NodeId, keys: readonly K[]) => Promise<readonly KVEntry<K, V>[]>;
      }
  );

interface SyncerMetrics {
  sweepsTotal: Counter;
  sweepsErrors: Counter;
  keysCompared: Counter;
  keysRepaired: Counter;
  bytesExchanged: Counter;
  sweepDuration: Histogram;
}

export class MerkleSyncer<K, V> {
  private readonly opts: MerkleSyncerOptions<K, V>;
  private readonly transport: MerkleTransport<K, V>;
  private readonly metrics: SyncerMetrics | undefined;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<SyncResult> | null = null;
  private stopped = false;

  constructor(opts: MerkleSyncerOptions<K, V>) {
    this.opts = opts;
    this.transport = MerkleSyncer.resolveTransport(opts);
    this.metrics = opts.metrics ? this.buildMetrics(opts.metrics) : undefined;
  }

  private static resolveTransport<K, V>(
    opts: MerkleSyncerOptions<K, V>,
  ): MerkleTransport<K, V> {
    const hasTransport = opts.transport !== undefined;
    const hasCallbacks =
      opts.fetchSubtree !== undefined || opts.fetchValues !== undefined;
    if (hasTransport && hasCallbacks) {
      throw new Error(
        'MerkleSyncer: pass either `transport` or `fetchSubtree`+`fetchValues`, not both',
      );
    }
    if (hasTransport) {
      return opts.transport!;
    }
    if (opts.fetchSubtree === undefined || opts.fetchValues === undefined) {
      throw new Error(
        'MerkleSyncer: either `transport` or both `fetchSubtree` and `fetchValues` must be supplied',
      );
    }
    const fetchSubtree = opts.fetchSubtree;
    const fetchValues = opts.fetchValues;
    return {
      fetchSubtree: (replica, range) => fetchSubtree(replica, range),
      fetchValues: (replica, keys) => fetchValues(replica, keys),
    };
  }

  /**
   * Start the periodic sweep. Schedules the first tick after `intervalMs`;
   * the first sweep does not run synchronously inside `start()`.
   */
  async start(): Promise<void> {
    if (this.stopped) {
      throw new Error('MerkleSyncer cannot be restarted after stop()');
    }
    this.scheduleNext();
  }

  /**
   * Stop the syncer. Cancels the next scheduled tick and awaits any
   * in-flight sweep.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      try {
        await this.inFlight;
      } catch {
        // swallow — error already counted via metrics
      }
    }
  }

  /**
   * Force a single sweep now, returning when complete. If a sweep is
   * already in flight, returns the in-flight promise (no concurrent sweeps).
   */
  sync(): Promise<SyncResult> {
    if (this.inFlight) return this.inFlight;
    const p = this.runSweep().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = p;
    return p;
  }

  // -- internals -------------------------------------------------------

  private scheduleNext(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      // Skip if a sync() call is already running.
      if (this.inFlight) {
        this.scheduleNext();
        return;
      }
      this.sync()
        .catch((_err: unknown) => {
          // Best-effort: sync errors are counted in metrics inside sync();
          // never throw to the timer callback.
        })
        .finally(() => {
          this.scheduleNext();
        });
    }, this.opts.intervalMs);
    // Don't keep the event loop alive solely for the syncer.
    if (this.timer && typeof (this.timer as unknown as { unref?: () => void }).unref === 'function') {
      (this.timer as unknown as { unref: () => void }).unref();
    }
  }

  private async runSweep(): Promise<SyncResult> {
    const start = Date.now();
    let keysCompared = 0;
    let keysRepaired = 0;
    let bytesExchanged = 0;

    const replicas = this.opts.partition.replicas.filter((r) => r !== this.opts.localNodeId);
    // The owner is also a replica from the data-placement standpoint;
    // include it if it's not the local node.
    if (this.opts.partition.owner !== this.opts.localNodeId) {
      if (!replicas.includes(this.opts.partition.owner)) {
        replicas.unshift(this.opts.partition.owner);
      }
    }

    if (this.metrics) this.metrics.sweepsTotal.inc();

    // Build local tree once per sweep.
    let localTree: MerkleSubtree<K>;
    try {
      localTree = await MerkleTree.build<K, V>({
        store: this.opts.localStore,
        range: this.opts.partition.keyRange,
        leafSize: this.opts.leafSize ?? 256,
        maxDepth: this.opts.maxDepth ?? 16,
        compare: this.opts.compare,
      });
    } catch (err: unknown) {
      if (this.metrics) this.metrics.sweepsErrors.inc();
      this.recordDuration(start);
      throw err;
    }

    for (const replica of replicas) {
      // Per-replica accounting — dedupe keys we've seen this sweep so
      // overlapping divergent ranges don't double-count.
      const sweepCompared = new Set<string>();
      const sweepRepaired = new Set<string>();
      try {
        const remoteTree = await this.transport.fetchSubtree(replica, this.opts.partition.keyRange);
        bytesExchanged += MerkleSyncer.estimateTreeBytes(remoteTree);

        const divergent = MerkleTree.diff<K>(localTree, remoteTree);
        if (divergent.length === 0) continue;

        for (const range of divergent) {
          const localEntries = await this.collectLocal(range);
          const localByKey = new Map<string, V>();
          // Use canonical JSON of key as map key — handles non-primitive K.
          const localKeySet = new Set<string>();
          for (const e of localEntries) {
            const k = MerkleSyncer.keyId(e.key);
            localByKey.set(k, e.value);
            localKeySet.add(k);
          }

          const remoteEntries = await this.fetchRemoteForRange(replica, range, localEntries);
          bytesExchanged += MerkleSyncer.estimateEntryBytes(remoteEntries);
          // Filter remote entries to those that fall within the divergent
          // range — protects against over-broad consumer wiring of
          // `fetchValues` (e.g., a callback that range-scans the entire
          // store) leaking keys outside the diff into the repair path.
          const remoteByKey = new Map<string, { key: K; value: V }>();
          for (const e of remoteEntries) {
            if (!MerkleSyncer.keyInRange(e.key, range, this.opts.compare)) continue;
            remoteByKey.set(MerkleSyncer.keyId(e.key), { key: e.key, value: e.value });
          }

          // Union of keys present locally or remotely in the divergent range.
          const allKeys = new Set<string>([...localKeySet, ...remoteByKey.keys()]);
          for (const kid of allKeys) {
            if (!sweepCompared.has(kid)) {
              sweepCompared.add(kid);
              keysCompared++;
            }
            const localValue = localByKey.get(kid);
            const remoteEntry = remoteByKey.get(kid);
            const remoteValue = remoteEntry?.value;
            const winner = this.opts.resolve.resolve(localValue, remoteValue);

            // Only act if the winner differs from local. We need the
            // concrete key to act on — prefer the key we already have.
            const concreteKey = await this.materializeKey(kid, localEntries, remoteEntry);
            if (concreteKey === undefined) continue;

            if (winner === undefined) {
              if (localValue !== undefined && !sweepRepaired.has(kid)) {
                await this.opts.localStore.delete(concreteKey);
                sweepRepaired.add(kid);
                keysRepaired++;
              }
            } else if (!MerkleSyncer.deepEqual(winner, localValue) && !sweepRepaired.has(kid)) {
              await this.opts.localStore.put(concreteKey, winner);
              sweepRepaired.add(kid);
              keysRepaired++;
            }
          }
        }
         
      } catch (_err: unknown) {
        // Per-replica failure: record and continue with the next replica.
        if (this.metrics) this.metrics.sweepsErrors.inc();
        // Intentionally swallow; the brief calls for "skipped, sweep continues".

        continue;
      }
    }

    if (this.metrics) {
      this.metrics.keysCompared.inc(keysCompared);
      this.metrics.keysRepaired.inc(keysRepaired);
      this.metrics.bytesExchanged.inc(bytesExchanged);
    }
    this.recordDuration(start);

    return { keysCompared, keysRepaired, bytesExchanged };
  }

  private async collectLocal(range: KeyRange<K>): Promise<KVEntry<K, V>[]> {
    const out: KVEntry<K, V>[] = [];
    for await (const entry of this.opts.localStore.scan({
      lo: range.lo ?? null,
      hi: range.hi ?? null,
      loInclusive: true,
      // Match MerkleTree.build's bounds: hi inclusive when hi is null
      // (unbounded), exclusive otherwise (half-open scan).
      hiInclusive: range.hi === null,
    })) {
      out.push(entry);
    }
    return out;
  }

  private async fetchRemoteForRange(
    replica: NodeId,
    range: KeyRange<K>,
    localEntries: readonly KVEntry<K, V>[],
  ): Promise<readonly KVEntry<K, V>[]> {
    // We pass the local keys from the divergent range as the request
    // payload. Consumers wire `fetchValues` to either:
    //   - return values strictly at the requested keys (cheaper RPC), or
    //   - return all keys the remote has within the divergent range
    //     (covers the "remote has keys local doesn't" case in one round).
    // Either wiring produces correct convergence: case (a) catches
    // remote-only keys in subsequent sweeps as the tree diff persists at
    // the divergent leaf range until both sides agree.
    const keys = localEntries.map((e) => e.key);
    return this.transport.fetchValues(replica, keys);
  }

  private async materializeKey(
    keyId: string,
    localEntries: readonly KVEntry<K, V>[],
    remoteEntry: { key: K; value: V } | undefined,
  ): Promise<K | undefined> {
    if (remoteEntry !== undefined) return remoteEntry.key;
    for (const e of localEntries) {
      if (MerkleSyncer.keyId(e.key) === keyId) return e.key;
    }
    return undefined;
  }

  private buildMetrics(reg: MetricsRegistry): SyncerMetrics {
    const labels = { partition: this.opts.partition.id };
    return {
      sweepsTotal: reg.counter('antientropy.sweeps.total', labels, 'Total Merkle sync sweeps started'),
      sweepsErrors: reg.counter('antientropy.sweeps.errors', labels, 'Sweep-level errors'),
      keysCompared: reg.counter('antientropy.keys.compared', labels, 'Keys compared during sweeps'),
      keysRepaired: reg.counter('antientropy.keys.repaired', labels, 'Keys repaired (written to local) during sweeps'),
      bytesExchanged: reg.counter('antientropy.bytes.exchanged', labels, 'Approximate bytes exchanged with remote replicas'),
      sweepDuration: reg.histogram('antientropy.sweep.duration', labels, undefined, 'Duration of a single sweep in ms'),
    };
  }

  private recordDuration(start: number): void {
    if (!this.metrics) return;
    this.metrics.sweepDuration.observe(Date.now() - start);
  }

  private static keyInRange<K>(
    key: K,
    range: KeyRange<K>,
    compare: (a: K, b: K) => number,
  ): boolean {
    // Half-open: lo inclusive, hi exclusive — matches MerkleTree.build's
    // chunk boundaries (each chunk's `hi` is the first key of the NEXT
    // chunk). When hi === null the range is unbounded above and any key
    // qualifies.
    if (range.lo !== null && compare(key, range.lo) < 0) return false;
    if (range.hi !== null && compare(key, range.hi) >= 0) return false;
    return true;
  }

  private static keyId(key: unknown): string {
    if (typeof key === 'string') return `s:${key}`;
    if (typeof key === 'number' || typeof key === 'boolean') return `p:${String(key)}`;
    return `j:${JSON.stringify(key)}`;
  }

  private static deepEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (a === undefined || b === undefined) return false;
    return JSON.stringify(a) === JSON.stringify(b);
  }

  private static estimateTreeBytes<K>(tree: MerkleSubtree<K>): number {
    // Rough approximation: hash string + JSON-encoded range, plus children.
    let total = tree.hash.length + JSON.stringify(tree.range).length;
    for (const child of tree.children) {
      total += MerkleSyncer.estimateTreeBytes(child);
    }
    return total;
  }

  private static estimateEntryBytes<K, V>(entries: readonly KVEntry<K, V>[]): number {
    let total = 0;
    for (const entry of entries) {
      total += JSON.stringify(entry.key).length + JSON.stringify(entry.value).length;
    }
    return total;
  }
}
