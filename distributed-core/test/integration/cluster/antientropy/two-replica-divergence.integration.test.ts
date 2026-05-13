import { MemoryKVStore } from '../../../../src/persistence/kv/MemoryKVStore';
import { MerkleTree } from '../../../../src/cluster/antientropy/MerkleTree';
import { MerkleSyncer } from '../../../../src/cluster/antientropy/MerkleSyncer';
import type {
  ConflictResolver,
  MerkleSubtree,
} from '../../../../src/cluster/antientropy/types';
import type {
  KeyRange,
  Partition,
} from '../../../../src/cluster/partition';
import type { KVEntry } from '../../../../src/persistence/kv/KVStore';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';

const stringCompare = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

const fullRange: KeyRange<string> = { lo: null, hi: null };

interface VersionedValue {
  v: string;
  t: number;
}

const lastWriterWins: ConflictResolver<VersionedValue> = {
  resolve(local, remote) {
    if (local === undefined) return remote;
    if (remote === undefined) return local;
    return remote.t >= local.t ? remote : local;
  },
};

async function buildTree(
  store: MemoryKVStore<string, VersionedValue>,
  range: KeyRange<string> = fullRange,
): Promise<MerkleSubtree<string>> {
  return MerkleTree.build({
    store,
    range,
    leafSize: 32,
    maxDepth: 16,
    compare: stringCompare,
  });
}

describe('MerkleSyncer integration — two-replica divergence', () => {
  it('repairs A from B with a last-writer-wins resolver', async () => {
    const A = new MemoryKVStore<string, VersionedValue>({ compare: stringCompare });
    const B = new MemoryKVStore<string, VersionedValue>({ compare: stringCompare });

    // Seed both with 1000 identical keys at t=1.
    const N = 1000;
    for (let i = 0; i < N; i++) {
      const k = `k${i.toString().padStart(4, '0')}`;
      const val: VersionedValue = { v: `v${i}`, t: 1 };
      await A.put(k, val);
      await B.put(k, val);
    }

    // Diverge:
    //   - 50 keys: B has a newer version (t=2) → A should adopt B's value.
    const newer = new Set<string>();
    for (let i = 100; i < 150; i++) {
      const k = `k${i.toString().padStart(4, '0')}`;
      newer.add(k);
      await B.put(k, { v: `v${i}-newer`, t: 2 });
    }

    //   - 30 keys: B no longer has them (deleted on B). With LWW we can't
    //     express deletion as a tombstone here without extending the
    //     resolver, so we model these as B having a newer-but-empty
    //     marker. We'll simulate "B has nothing" by letting A keep them.
    //     Per the brief, deletion-on-remote isn't a C1 repair path because
    //     the syncer only writes to LOCAL — and the resolver decides
    //     whether to delete. With LWW + no tombstone, A keeps these.
    for (let i = 200; i < 230; i++) {
      const k = `k${i.toString().padStart(4, '0')}`;
      await B.delete(k);
    }

    const partition: Partition<string> = {
      id: 'p-int',
      keyRange: fullRange,
      owner: 'A',
      replicas: ['B'],
      replicationPolicy: { kind: 'quorum', rf: 2, r: 1, w: 1 },
      version: 1,
    };

    const metrics = new MetricsRegistry('A');

    const syncer = new MerkleSyncer<string, VersionedValue>({
      partition,
      localNodeId: 'A',
      fetchSubtree: async (replica, range) => {
        expect(replica).toBe('B');
        return buildTree(B, range);
      },
      // Range-aware wiring: scan B over a synthesized bounding range
      // derived from the requested keys (test-mode shortcut).
      fetchValues: async (_replica, keys) => {
        if (keys.length === 0) {
          // Full-range fetch.
          const out: KVEntry<string, VersionedValue>[] = [];
          for await (const e of B.scan({})) out.push(e);
          return out;
        }
        // Compute lo/hi from requested keys (sorted) and scan B over it
        // — captures any remote-only keys in the divergent range too.
        const sorted = [...keys].sort(stringCompare);
        const lo = sorted[0];
        const hi = sorted[sorted.length - 1];
        const out: KVEntry<string, VersionedValue>[] = [];
        for await (const e of B.scan({
          lo,
          hi,
          loInclusive: true,
          hiInclusive: true,
        })) {
          out.push(e);
        }
        return out;
      },
      localStore: A,
      resolve: lastWriterWins,
      intervalMs: 60_000,
      compare: stringCompare,
      leafSize: 32,
      maxDepth: 16,
      metrics,
    });

    const result = await syncer.sync();

    // A must now reflect B's newer values for the 50 conflicting keys.
    for (const k of newer) {
      const a = await A.get(k);
      expect(a).toBeDefined();
      expect(a!.t).toBe(2);
      expect(a!.v.endsWith('-newer')).toBe(true);
    }

    // Non-divergent keys are untouched.
    const sample = await A.get('k0001');
    expect(sample).toEqual({ v: 'v1', t: 1 });

    // Deleted-on-B keys: with a non-tombstone LWW resolver, A keeps them.
    const kept = await A.get('k0210');
    expect(kept).toEqual({ v: 'v210', t: 1 });

    // Result accounting: at least the 50 newer-on-B keys were repaired.
    expect(result.keysRepaired).toBeGreaterThanOrEqual(50);
    expect(result.keysCompared).toBeGreaterThanOrEqual(50);
    expect(result.bytesExchanged).toBeGreaterThan(0);

    // Metrics: counters mirror the SyncResult counts.
    const snap = metrics.getSnapshot();
    const repaired = snap.metrics.find((m) => m.name === 'antientropy.keys.repaired');
    expect(repaired).toBeDefined();
    expect(repaired!.value).toBeGreaterThanOrEqual(50);

    const sweepDuration = snap.metrics.find((m) => m.name === 'antientropy.sweep.duration');
    expect(sweepDuration).toBeDefined();
  });

  it('idempotent — second sweep is a no-op when stores converge', async () => {
    const A = new MemoryKVStore<string, VersionedValue>({ compare: stringCompare });
    const B = new MemoryKVStore<string, VersionedValue>({ compare: stringCompare });
    for (let i = 0; i < 64; i++) {
      const k = `k${i.toString().padStart(2, '0')}`;
      const val: VersionedValue = { v: `v${i}`, t: 1 };
      await A.put(k, val);
      await B.put(k, val);
    }
    await B.put('k10', { v: 'override', t: 5 });

    const partition: Partition<string> = {
      id: 'p-idempotent',
      keyRange: fullRange,
      owner: 'A',
      replicas: ['B'],
      replicationPolicy: { kind: 'quorum', rf: 2, r: 1, w: 1 },
      version: 1,
    };

    const syncer = new MerkleSyncer<string, VersionedValue>({
      partition,
      localNodeId: 'A',
      fetchSubtree: async (_replica, range) => buildTree(B, range),
      fetchValues: async (_replica, keys) => {
        const sorted = [...keys].sort(stringCompare);
        if (sorted.length === 0) return [];
        const out: KVEntry<string, VersionedValue>[] = [];
        for await (const e of B.scan({
          lo: sorted[0],
          hi: sorted[sorted.length - 1],
          loInclusive: true,
          hiInclusive: true,
        })) {
          out.push(e);
        }
        return out;
      },
      localStore: A,
      resolve: lastWriterWins,
      intervalMs: 60_000,
      compare: stringCompare,
      leafSize: 16,
    });

    const r1 = await syncer.sync();
    expect(r1.keysRepaired).toBeGreaterThanOrEqual(1);

    const r2 = await syncer.sync();
    expect(r2.keysRepaired).toBe(0);
  });
});
