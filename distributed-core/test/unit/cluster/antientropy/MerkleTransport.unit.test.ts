import { MemoryKVStore } from '../../../../src/persistence/kv/MemoryKVStore';
import {
  MerkleSyncer,
  type MerkleSyncerOptions,
} from '../../../../src/cluster/antientropy/MerkleSyncer';
import { MerkleTree } from '../../../../src/cluster/antientropy/MerkleTree';
import type { MerkleTransport } from '../../../../src/cluster/antientropy/MerkleTransport';
import type { ConflictResolver } from '../../../../src/cluster/antientropy/types';
import type { KeyRange, Partition } from '../../../../src/cluster/partition';
import type { KVEntry } from '../../../../src/persistence/kv/KVStore';

const stringCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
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

const remoteWinsResolver: ConflictResolver<string> = {
  resolve(local, remote) {
    return remote ?? local;
  },
};

function buildInProcessTransport(
  peer: MemoryKVStore<string, string>,
): MerkleTransport<string, string> {
  return {
    fetchSubtree: async (_replica, range) =>
      MerkleTree.build({ store: peer, range, leafSize: 4, maxDepth: 8, compare: stringCompare }),
    // Range-broad wiring: return every peer entry. The syncer filters by the
    // divergent range internally; this lets a single sweep repair keys that
    // local doesn't have yet (matches the existing MerkleSyncer test wiring).
    fetchValues: async () => {
      const out: KVEntry<string, string>[] = [];
      for await (const e of peer.scan({})) {
        out.push({ key: e.key, value: e.value });
      }
      return out;
    },
  };
}

describe('MerkleSyncer — transport option', () => {
  it('routes calls through the supplied MerkleTransport (no callbacks needed)', async () => {
    const local = new MemoryKVStore<string, string>({ compare: stringCompare });
    const peer = new MemoryKVStore<string, string>({ compare: stringCompare });
    for (let i = 0; i < 8; i++) {
      const k = `k${i}`;
      await peer.put(k, `v${i}`);
    }

    const calls = { subtree: 0, values: 0 };
    const inProc = buildInProcessTransport(peer);
    const transport: MerkleTransport<string, string> = {
      fetchSubtree: (replica, range) => {
        calls.subtree++;
        return inProc.fetchSubtree(replica, range);
      },
      fetchValues: (replica, keys) => {
        calls.values++;
        return inProc.fetchValues(replica, keys);
      },
    };

    const syncer = new MerkleSyncer<string, string>({
      partition: makePartition(),
      localNodeId: 'self',
      transport,
      localStore: local,
      resolve: remoteWinsResolver,
      intervalMs: 60_000,
      compare: stringCompare,
      leafSize: 4,
    });

    const result = await syncer.sync();
    expect(calls.subtree).toBe(1);
    expect(calls.values).toBeGreaterThan(0);
    expect(result.keysRepaired).toBe(8);
    for (let i = 0; i < 8; i++) {
      expect(await local.get(`k${i}`)).toBe(`v${i}`);
    }
  });

  it('rejects when both transport and callbacks are supplied', () => {
    const local = new MemoryKVStore<string, string>({ compare: stringCompare });
    const peer = new MemoryKVStore<string, string>({ compare: stringCompare });
    // The discriminated union rejects this combo at the type level too, but
    // we cast to confirm the constructor's runtime guard fires.
    const bad = {
      partition: makePartition(),
      localNodeId: 'self',
      transport: buildInProcessTransport(peer),
      fetchSubtree: async () => ({ range: fullRange, hash: '', children: [] }),
      fetchValues: async () => [],
      localStore: local,
      resolve: remoteWinsResolver,
      intervalMs: 60_000,
      compare: stringCompare,
    } as unknown as MerkleSyncerOptions<string, string>;
    expect(() => new MerkleSyncer<string, string>(bad)).toThrow(
      /either `transport` or `fetchSubtree`/,
    );
  });

  it('rejects when neither transport nor callbacks are supplied', () => {
    const local = new MemoryKVStore<string, string>({ compare: stringCompare });
    const bad = {
      partition: makePartition(),
      localNodeId: 'self',
      localStore: local,
      resolve: remoteWinsResolver,
      intervalMs: 60_000,
      compare: stringCompare,
    } as unknown as MerkleSyncerOptions<string, string>;
    expect(() => new MerkleSyncer<string, string>(bad)).toThrow(/either `transport`/);
  });

  it('legacy callback shape still works', async () => {
    const local = new MemoryKVStore<string, string>({ compare: stringCompare });
    const peer = new MemoryKVStore<string, string>({ compare: stringCompare });
    await peer.put('k0', 'v0');

    const syncer = new MerkleSyncer<string, string>({
      partition: makePartition(),
      localNodeId: 'self',
      fetchSubtree: async (_replica, range) =>
        MerkleTree.build({ store: peer, range, leafSize: 4, maxDepth: 8, compare: stringCompare }),
      fetchValues: async () => {
        const out: KVEntry<string, string>[] = [];
        for await (const e of peer.scan({})) {
          out.push({ key: e.key, value: e.value });
        }
        return out;
      },
      localStore: local,
      resolve: remoteWinsResolver,
      intervalMs: 60_000,
      compare: stringCompare,
      leafSize: 4,
    });

    const result = await syncer.sync();
    expect(result.keysRepaired).toBe(1);
    expect(await local.get('k0')).toBe('v0');
  });
});
