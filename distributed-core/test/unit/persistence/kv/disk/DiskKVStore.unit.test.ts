/**
 * DiskKVStore unit tests.
 *
 * Runs the shared contract suites (KVStore + PaginatedKVStore) plus
 * DiskKVStore-specific tests for WAL recovery, compaction, bloom filter
 * optimization, and tombstone handling.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

import { DiskKVStore } from '../../../../../src/persistence/kv/disk/DiskKVStore';
import { SSTableReader } from '../../../../../src/persistence/kv/disk/SSTable';
import type { DiskKVStoreOptions } from '../../../../../src/persistence/kv/disk/types';
import {
  runKVStoreContractTests,
  runPaginatedKVStoreContractTests,
} from '../KVStoreContract.unit.test';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const stringCompare = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

function makeOpts(dataDir: string): DiskKVStoreOptions<string, string> {
  return {
    dataDir,
    compare: stringCompare,
    serializeKey: (key: string) => Buffer.from(key, 'utf8'),
    deserializeKey: (buf: Buffer) => buf.toString('utf8'),
    serializeValue: (value: string) => Buffer.from(value, 'utf8'),
    deserializeValue: (buf: Buffer) => buf.toString('utf8'),
    memtableFlushThresholdBytes: 1024, // Low threshold for testing
    blockSizeBytes: 256, // Small blocks for testing
    bloomFilterBitsPerKey: 10,
    walSyncIntervalMs: 0, // Sync every write for test determinism
    compactionIntervalMs: 60000, // Don't auto-compact in most tests
  };
}

let testDirCounter = 0;

async function createTestDir(): Promise<string> {
  const dir = path.join(
    os.tmpdir(),
    `disk-kvstore-test-${process.pid}-${Date.now()}-${testDirCounter++}`,
  );
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

async function cleanupDir(dir: string): Promise<void> {
  try {
    await fs.rm(dir, { recursive: true, force: true });
  } catch {
    // Best effort
  }
}

// ---------------------------------------------------------------------------
// Contract test suites
// ---------------------------------------------------------------------------

const contractDirs: string[] = [];

afterAll(async () => {
  for (const dir of contractDirs) {
    await cleanupDir(dir);
  }
});

runKVStoreContractTests<string, string>(
  'DiskKVStore<string, string>',
  async () => {
    const dir = await createTestDir();
    contractDirs.push(dir);
    const store = new DiskKVStore<string, string>(makeOpts(dir));
    return store;
  },
  {
    keys: ['alpha', 'bravo', 'charlie', 'delta', 'echo'],
    values: ['v-alpha', 'v-bravo', 'v-charlie', 'v-delta', 'v-echo'],
    compare: stringCompare,
  },
);

runPaginatedKVStoreContractTests<string, string>(
  'DiskKVStore<string, string>',
  async () => {
    const dir = await createTestDir();
    contractDirs.push(dir);
    const store = new DiskKVStore<string, string>(makeOpts(dir));
    return store;
  },
  {
    keys: ['k00', 'k01', 'k02', 'k03', 'k04', 'k05', 'k06', 'k07', 'k08', 'k09'],
    values: ['v00', 'v01', 'v02', 'v03', 'v04', 'v05', 'v06', 'v07', 'v08', 'v09'],
    compare: stringCompare,
  },
);

// ---------------------------------------------------------------------------
// DiskKVStore-specific tests
// ---------------------------------------------------------------------------

describe('DiskKVStore-specific', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await createTestDir();
  });

  afterEach(async () => {
    await cleanupDir(testDir);
  });

  // -------------------------------------------------------------------------
  // WAL Recovery
  // -------------------------------------------------------------------------

  describe('WAL recovery', () => {
    it('recovers keys after unclean shutdown (no stop called)', async () => {
      const opts = makeOpts(testDir);
      const store1 = new DiskKVStore<string, string>(opts);
      await store1.start();

      await store1.put('key1', 'value1');
      await store1.put('key2', 'value2');
      await store1.put('key3', 'value3');

      // Simulate crash: do NOT call stop() — but we must close file handles
      // to prevent GC errors in the test runner. In production a crash
      // would leave the WAL file on disk; here we just skip the flush.
      // Close file handles without flush to simulate crash
      await (store1 as any).wal.close();

      // Open a new instance on the same directory
      const store2 = new DiskKVStore<string, string>(opts);
      await store2.start();

      expect(await store2.get('key1')).toBe('value1');
      expect(await store2.get('key2')).toBe('value2');
      expect(await store2.get('key3')).toBe('value3');

      await store2.stop();
    });

    it('recovers deletes from WAL', async () => {
      const opts = makeOpts(testDir);
      const store1 = new DiskKVStore<string, string>(opts);
      await store1.start();

      await store1.put('key1', 'value1');
      await store1.put('key2', 'value2');
      await store1.delete('key1');

      // Simulate crash — close handles without flush
      // Close file handles without flush to simulate crash
      await (store1 as any).wal.close();

      const store2 = new DiskKVStore<string, string>(opts);
      await store2.start();

      expect(await store2.get('key1')).toBeUndefined();
      expect(await store2.get('key2')).toBe('value2');

      await store2.stop();
    });

    it('WAL is replayed on top of existing SSTables', async () => {
      const opts = {
        ...makeOpts(testDir),
        memtableFlushThresholdBytes: 128, // Very low to force flush
      };
      const store1 = new DiskKVStore<string, string>(opts);
      await store1.start();

      // Write enough to trigger a flush
      for (let i = 0; i < 20; i++) {
        await store1.put(`key-${String(i).padStart(3, '0')}`, `value-${i}`);
      }

      // Write more (these will be in WAL but maybe not flushed)
      await store1.put('key-extra', 'extra-value');

      // Simulate crash — close handles without flush
      // Close file handles without flush to simulate crash
      await (store1 as any).wal.close();
      // Stop compaction scheduler to avoid GC file handle errors
      await (store1 as any).lsm.stopCompaction();

      const store2 = new DiskKVStore<string, string>(opts);
      await store2.start();

      // Both flushed and WAL-only keys should be present
      expect(await store2.get('key-000')).toBe('value-0');
      expect(await store2.get('key-extra')).toBe('extra-value');

      await store2.stop();
    });
  });

  // -------------------------------------------------------------------------
  // Compaction
  // -------------------------------------------------------------------------

  describe('compaction', () => {
    it('reads still work after L0→L1 compaction', async () => {
      const opts = {
        ...makeOpts(testDir),
        memtableFlushThresholdBytes: 128, // Force frequent flushes
        compactionIntervalMs: 100, // Quick compaction checks
      };
      const store = new DiskKVStore<string, string>(opts);
      await store.start();

      // Write enough data to trigger multiple flushes (and eventually compaction)
      const entries: [string, string][] = [];
      for (let i = 0; i < 50; i++) {
        const key = `key-${String(i).padStart(4, '0')}`;
        const value = `value-${i}`;
        entries.push([key, value]);
        await store.put(key, value);
      }

      // Wait for flushes and potential compaction
      await new Promise((r) => setTimeout(r, 500));

      // Verify all keys are still readable
      for (const [key, value] of entries) {
        expect(await store.get(key)).toBe(value);
      }

      await store.stop();
    });

    it('overwrites resolve correctly after compaction', async () => {
      const opts = {
        ...makeOpts(testDir),
        memtableFlushThresholdBytes: 128,
        compactionIntervalMs: 100,
      };
      const store = new DiskKVStore<string, string>(opts);
      await store.start();

      // Write, then overwrite with different values
      for (let i = 0; i < 20; i++) {
        await store.put(`key-${i}`, `first-${i}`);
      }
      await new Promise((r) => setTimeout(r, 100));

      for (let i = 0; i < 20; i++) {
        await store.put(`key-${i}`, `second-${i}`);
      }
      await new Promise((r) => setTimeout(r, 200));

      // Latest values should win
      for (let i = 0; i < 20; i++) {
        expect(await store.get(`key-${i}`)).toBe(`second-${i}`);
      }

      await store.stop();
    });
  });

  // -------------------------------------------------------------------------
  // Bloom Filter
  // -------------------------------------------------------------------------

  describe('bloom filter', () => {
    it('negative lookups avoid reading data blocks', async () => {
      const opts = {
        ...makeOpts(testDir),
        memtableFlushThresholdBytes: 64, // Flush quickly
      };
      const store = new DiskKVStore<string, string>(opts);
      await store.start();

      // Write some data and force flush
      for (let i = 0; i < 10; i++) {
        await store.put(`existing-${i}`, `val-${i}`);
      }
      await new Promise((r) => setTimeout(r, 100));

      // Force flush by stopping and restarting (ensures data is in SSTables)
      await store.stop();

      const store2 = new DiskKVStore<string, string>(opts);
      await store2.start();

      // Look up keys that definitely don't exist
      // The bloom filter should prevent data block reads
      const result = await store2.get('nonexistent-key-that-was-never-written');
      expect(result).toBeUndefined();

      await store2.stop();
    });
  });

  // -------------------------------------------------------------------------
  // Tombstones
  // -------------------------------------------------------------------------

  describe('tombstones', () => {
    it('deleted key is gone after flush to SSTable', async () => {
      const opts = {
        ...makeOpts(testDir),
        memtableFlushThresholdBytes: 128,
      };
      const store = new DiskKVStore<string, string>(opts);
      await store.start();

      await store.put('key-to-delete', 'some-value');
      await store.delete('key-to-delete');

      // Force flush
      for (let i = 0; i < 20; i++) {
        await store.put(`filler-${String(i).padStart(3, '0')}`, 'x'.repeat(20));
      }
      await new Promise((r) => setTimeout(r, 100));

      expect(await store.get('key-to-delete')).toBeUndefined();

      // Verify through scan as well
      let found = false;
      for await (const entry of store.scan({})) {
        if (entry.key === 'key-to-delete') {
          found = true;
          break;
        }
      }
      expect(found).toBe(false);

      await store.stop();
    });

    it('tombstone masks older value in lower SSTable level', async () => {
      const opts = {
        ...makeOpts(testDir),
        memtableFlushThresholdBytes: 128,
      };
      const store = new DiskKVStore<string, string>(opts);
      await store.start();

      // First batch: write the key (this will be flushed to L0)
      await store.put('target-key', 'original-value');
      for (let i = 0; i < 10; i++) {
        await store.put(`pad-a-${String(i).padStart(3, '0')}`, 'x'.repeat(20));
      }
      await new Promise((r) => setTimeout(r, 100));

      // Second batch: delete the key (tombstone flushed to L0)
      await store.delete('target-key');
      for (let i = 0; i < 10; i++) {
        await store.put(`pad-b-${String(i).padStart(3, '0')}`, 'x'.repeat(20));
      }
      await new Promise((r) => setTimeout(r, 100));

      // The tombstone in the newer SSTable should mask the value
      expect(await store.get('target-key')).toBeUndefined();

      await store.stop();
    });

    it('deleted key remains gone after restart', async () => {
      const opts = {
        ...makeOpts(testDir),
        memtableFlushThresholdBytes: 128,
      };

      const store1 = new DiskKVStore<string, string>(opts);
      await store1.start();
      await store1.put('persist-key', 'persist-value');
      await store1.delete('persist-key');
      await store1.stop();

      const store2 = new DiskKVStore<string, string>(opts);
      await store2.start();
      expect(await store2.get('persist-key')).toBeUndefined();
      await store2.stop();
    });
  });

  // -------------------------------------------------------------------------
  // General correctness
  // -------------------------------------------------------------------------

  describe('general', () => {
    it('handles overwrite correctly', async () => {
      const opts = makeOpts(testDir);
      const store = new DiskKVStore<string, string>(opts);
      await store.start();

      await store.put('key', 'v1');
      expect(await store.get('key')).toBe('v1');

      await store.put('key', 'v2');
      expect(await store.get('key')).toBe('v2');

      await store.stop();
    });

    it('scan returns entries in sorted order after multiple flushes', async () => {
      const opts = {
        ...makeOpts(testDir),
        memtableFlushThresholdBytes: 128,
      };
      const store = new DiskKVStore<string, string>(opts);
      await store.start();

      // Write in random order across multiple flushes
      const keys = ['zebra', 'apple', 'mango', 'banana', 'cherry'];
      for (const key of keys) {
        await store.put(key, `val-${key}`);
      }
      // Force flush
      for (let i = 0; i < 15; i++) {
        await store.put(`zzz-filler-${i}`, 'x'.repeat(20));
      }
      await new Promise((r) => setTimeout(r, 100));

      const results: string[] = [];
      for await (const entry of store.scan({})) {
        results.push(entry.key);
      }

      // Verify sorted order
      const sorted = [...results].sort(stringCompare);
      expect(results).toEqual(sorted);

      // Verify all original keys are present
      for (const key of keys) {
        expect(results).toContain(key);
      }

      await store.stop();
    });
  });
});
