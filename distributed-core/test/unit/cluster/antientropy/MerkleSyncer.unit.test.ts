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

function makePartition(): Partition<string> {
  return {
    id: 'p1',
    keyRange: fullRange,
    owner: 'self',
    replicas: ['peer'],
    replicationPolicy: { kind: 'quorum', rf: 2, r: 1, w: 1 },
    version: 1,
  };
}

const lwwResolver: ConflictResolver<string> = {
  // For unit tests we use a simple "remote wins if defined" semantic to
  // exercise the repair path. Real LWW would use a timestamped value.
  resolve(local, remote) {
    if (remote !== undefined) return remote;
    return local;
  },
};

const localOnlyResolver: ConflictResolver<string> = {
  resolve(local) {
    return local;
  },
};

async function buildPeerTree(
  store: MemoryKVStore<string, string>,
): Promise<MerkleSubtree<string>> {
  return MerkleTree.build({
    store,
    range: fullRange,
    leafSize: 4,
    maxDepth: 8,
    compare: stringCompare,
  });
}

async function collectAll(
  store: MemoryKVStore<string, string>,
): Promise<KVEntry<string, string>[]> {
  const out: KVEntry<string, string>[] = [];
  for await (const e of store.scan({})) out.push(e);
  return out;
}

describe('MerkleSyncer', () => {
  it('no divergence — 0 keys repaired', async () => {
    const local = new MemoryKVStore<string, string>({ compare: stringCompare });
    const peer = new MemoryKVStore<string, string>({ compare: stringCompare });
    for (let i = 0; i < 16; i++) {
      const k = `k${i}`;
      await local.put(k, `v${i}`);
      await peer.put(k, `v${i}`);
    }

    const syncer = new MerkleSyncer<string, string>({
      partition: makePartition(),
      localNodeId: 'self',
      fetchSubtree: async () => buildPeerTree(peer),
      fetchValues: async (_replica, keys) => {
        const out: KVEntry<string, string>[] = [];
        for (const k of keys) {
          const v = await peer.get(k);
          if (v !== undefined) out.push({ key: k, value: v });
        }
        return out;
      },
      localStore: local,
      resolve: lwwResolver,
      intervalMs: 60_000,
      compare: stringCompare,
      leafSize: 4,
    });

    const result = await syncer.sync();
    expect(result.keysRepaired).toBe(0);
  });

  it('local missing 5 keys remote has — 5 puts on local', async () => {
    const local = new MemoryKVStore<string, string>({ compare: stringCompare });
    const peer = new MemoryKVStore<string, string>({ compare: stringCompare });
    for (let i = 0; i < 16; i++) {
      const k = `k${i.toString().padStart(2, '0')}`;
      await local.put(k, `v${i}`);
      await peer.put(k, `v${i}`);
    }
    // Remote has 5 extra keys local doesn't.
    const extras = ['x0', 'x1', 'x2', 'x3', 'x4'];
    for (const k of extras) {
      await peer.put(k, `extra-${k}`);
    }

    const syncer = new MerkleSyncer<string, string>({
      partition: makePartition(),
      localNodeId: 'self',
      fetchSubtree: async () => buildPeerTree(peer),
      // Range-aware wiring: for each call, return all remote entries
      // within the union of (passed-keys range bounds, peer's full range).
      // The brief allows this; it covers the "remote-only keys in
      // divergent range" case in one round.
      fetchValues: async () => {
        // Test wiring: return everything peer has (one-shot range fetch).
        return collectAll(peer);
      },
      localStore: local,
      resolve: lwwResolver,
      intervalMs: 60_000,
      compare: stringCompare,
      leafSize: 4,
    });

    const result = await syncer.sync();
    expect(result.keysRepaired).toBe(5);
    for (const k of extras) {
      expect(await local.get(k)).toBe(`extra-${k}`);
    }
  });

  it('remote missing 3 keys local has — local-wins resolver makes 0 puts', async () => {
    const local = new MemoryKVStore<string, string>({ compare: stringCompare });
    const peer = new MemoryKVStore<string, string>({ compare: stringCompare });
    for (let i = 0; i < 8; i++) {
      const k = `k${i}`;
      await local.put(k, `v${i}`);
      await peer.put(k, `v${i}`);
    }
    // Local has 3 keys remote doesn't.
    for (const k of ['extra1', 'extra2', 'extra3']) {
      await local.put(k, `local-${k}`);
    }

    const syncer = new MerkleSyncer<string, string>({
      partition: makePartition(),
      localNodeId: 'self',
      fetchSubtree: async () => buildPeerTree(peer),
      fetchValues: async (_replica, keys) => {
        const out: KVEntry<string, string>[] = [];
        for (const k of keys) {
          const v = await peer.get(k);
          if (v !== undefined) out.push({ key: k, value: v });
        }
        return out;
      },
      localStore: local,
      resolve: localOnlyResolver,
      intervalMs: 60_000,
      compare: stringCompare,
      leafSize: 4,
    });

    const before = await local.size();
    const result = await syncer.sync();
    const after = await local.size();
    expect(result.keysRepaired).toBe(0);
    expect(after).toBe(before);
  });

  it('conflict — resolver picks winner; written if not local', async () => {
    const local = new MemoryKVStore<string, string>({ compare: stringCompare });
    const peer = new MemoryKVStore<string, string>({ compare: stringCompare });
    await local.put('shared', 'localValue');
    await peer.put('shared', 'remoteValue');

    const resolverCalls: { local: string | undefined; remote: string | undefined }[] = [];
    const resolver: ConflictResolver<string> = {
      resolve(loc, rem) {
        resolverCalls.push({ local: loc, remote: rem });
        return rem; // remote wins
      },
    };

    const syncer = new MerkleSyncer<string, string>({
      partition: makePartition(),
      localNodeId: 'self',
      fetchSubtree: async () => buildPeerTree(peer),
      fetchValues: async (_replica, keys) => {
        const out: KVEntry<string, string>[] = [];
        for (const k of keys) {
          const v = await peer.get(k);
          if (v !== undefined) out.push({ key: k, value: v });
        }
        return out;
      },
      localStore: local,
      resolve: resolver,
      intervalMs: 60_000,
      compare: stringCompare,
      leafSize: 4,
    });

    const result = await syncer.sync();
    expect(resolverCalls.length).toBeGreaterThan(0);
    expect(resolverCalls.some((c) => c.local === 'localValue' && c.remote === 'remoteValue')).toBe(true);
    expect(result.keysRepaired).toBe(1);
    expect(await local.get('shared')).toBe('remoteValue');
  });

  it('failed fetchSubtree — replica skipped, sweep continues, error metric incremented', async () => {
    const local = new MemoryKVStore<string, string>({ compare: stringCompare });
    const peerOk = new MemoryKVStore<string, string>({ compare: stringCompare });
    await local.put('a', 'localA');
    await peerOk.put('a', 'peerA');

    const partition: Partition<string> = {
      id: 'p1',
      keyRange: fullRange,
      owner: 'self',
      replicas: ['bad-peer', 'good-peer'],
      replicationPolicy: { kind: 'quorum', rf: 3, r: 2, w: 2 },
      version: 1,
    };

    const metrics = new MetricsRegistry('self');
    const syncer = new MerkleSyncer<string, string>({
      partition,
      localNodeId: 'self',
      fetchSubtree: async (replica) => {
        if (replica === 'bad-peer') throw new Error('boom');
        return buildPeerTree(peerOk);
      },
      fetchValues: async (_replica, keys) => {
        const out: KVEntry<string, string>[] = [];
        for (const k of keys) {
          const v = await peerOk.get(k);
          if (v !== undefined) out.push({ key: k, value: v });
        }
        return out;
      },
      localStore: local,
      resolve: lwwResolver,
      intervalMs: 60_000,
      compare: stringCompare,
      leafSize: 4,
      metrics,
    });

    const result = await syncer.sync();
    // The good replica's repair must still happen.
    expect(result.keysRepaired).toBe(1);

    const snap = metrics.getSnapshot();
    const errMetric = snap.metrics.find((m) => m.name === 'antientropy.sweeps.errors');
    expect(errMetric).toBeDefined();
    expect(errMetric!.value).toBe(1);
  });

  it('two ticks in quick succession — second is no-op while first is in flight', async () => {
    const local = new MemoryKVStore<string, string>({ compare: stringCompare });
    const peer = new MemoryKVStore<string, string>({ compare: stringCompare });
    await local.put('k', 'localV');
    await peer.put('k', 'peerV');

    let fetchSubtreeCalls = 0;
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const syncer = new MerkleSyncer<string, string>({
      partition: makePartition(),
      localNodeId: 'self',
      fetchSubtree: async () => {
        fetchSubtreeCalls++;
        await gate;
        return buildPeerTree(peer);
      },
      fetchValues: async (_replica, keys) => {
        const out: KVEntry<string, string>[] = [];
        for (const k of keys) {
          const v = await peer.get(k);
          if (v !== undefined) out.push({ key: k, value: v });
        }
        return out;
      },
      localStore: local,
      resolve: lwwResolver,
      intervalMs: 60_000,
      compare: stringCompare,
      leafSize: 4,
    });

    // Kick off two sweeps; the second should join the first (no concurrent
    // sweep). We count fetchSubtree invocations to verify.
    const p1 = syncer.sync();
    const p2 = syncer.sync();
    expect(p1).toBe(p2);
    releaseGate();
    const r1 = await p1;
    const r2 = await p2;
    expect(r1).toBe(r2);
    expect(fetchSubtreeCalls).toBe(1);
  });

  it('start/stop lifecycle does not throw and stops cleanly', async () => {
    const local = new MemoryKVStore<string, string>({ compare: stringCompare });
    const peer = new MemoryKVStore<string, string>({ compare: stringCompare });
    const syncer = new MerkleSyncer<string, string>({
      partition: makePartition(),
      localNodeId: 'self',
      fetchSubtree: async () => buildPeerTree(peer),
      fetchValues: async () => [],
      localStore: local,
      resolve: lwwResolver,
      intervalMs: 1_000_000,
      compare: stringCompare,
    });

    await syncer.start();
    await syncer.stop();
    // After stop, start should refuse.
    await expect(syncer.start()).rejects.toThrow(/cannot be restarted/);
  });

  it('resolver returns undefined — local key is deleted', async () => {
    const local = new MemoryKVStore<string, string>({ compare: stringCompare });
    const peer = new MemoryKVStore<string, string>({ compare: stringCompare });
    await local.put('k', 'localV');
    // peer has nothing.

    const tombstoneResolver: ConflictResolver<string> = {
      resolve() {
        return undefined;
      },
    };

    const syncer = new MerkleSyncer<string, string>({
      partition: makePartition(),
      localNodeId: 'self',
      fetchSubtree: async () => buildPeerTree(peer),
      fetchValues: async () => [],
      localStore: local,
      resolve: tombstoneResolver,
      intervalMs: 60_000,
      compare: stringCompare,
      leafSize: 4,
    });

    const result = await syncer.sync();
    expect(result.keysRepaired).toBe(1);
    expect(await local.get('k')).toBeUndefined();
  });
});
