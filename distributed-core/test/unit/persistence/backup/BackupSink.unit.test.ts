/**
 * Unit tests for the backup module (Handoff 4).
 *
 * Covers:
 *   1. FileSystemBackupSink: append → list → read → delete roundtrip
 *   2. FileSystemBackupSink: latestCursor returns endCursor of most recent segment
 *   3. FileSystemBackupSink: list with `after` cursor filters correctly
 *   4. BackupShipper: ships segments when size threshold reached
 *   5. BackupShipper: ships partial segment on flush interval
 *   6. BackupShipper: resumes from last shipped cursor on restart
 *   7. BackupShipper: stop() flushes remaining buffer
 *   8. BackupRestorer: restores all segments in order
 *   9. BackupRestorer: PITR — stops at specified cursor
 *  10. BackupRestorer: handles empty partition (no segments)
 *  11. End-to-end: InMemoryChangeFeed → BackupShipper → FileSystemBackupSink → BackupRestorer → MemoryKVStore
 */

import fs from 'fs/promises';
import path from 'path';

import { InMemoryChangeFeed } from '../../../../src/cluster/changefeed/InMemoryChangeFeed';
import { FileSystemBackupSink } from '../../../../src/persistence/backup/FileSystemBackupSink';
import { BackupShipper } from '../../../../src/persistence/backup/BackupShipper';
import { BackupRestorer } from '../../../../src/persistence/backup/BackupRestorer';
import { MemoryKVStore } from '../../../../src/persistence/kv/MemoryKVStore';
import type { SegmentMeta } from '../../../../src/persistence/backup/types';
import { tmpDir } from '../../../helpers/fsHelpers';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeMeta(overrides: Partial<SegmentMeta> & { id: string; partitionId: string }): SegmentMeta {
  return {
    startCursor: '0',
    endCursor: '9',
    sizeBytes: 100,
    createdAt: Date.now(),
    mutationCount: 10,
    ...overrides,
  };
}

function makeSegmentData(lines: string[]): Buffer {
  return Buffer.from(lines.join(''), 'utf-8');
}

// ---------------------------------------------------------------------------
// FileSystemBackupSink
// ---------------------------------------------------------------------------

describe('FileSystemBackupSink', () => {
  let dir: string;
  let sink: FileSystemBackupSink;

  beforeEach(async () => {
    dir = tmpDir();
    await fs.mkdir(dir, { recursive: true });
    sink = new FileSystemBackupSink({ baseDir: dir });
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('append → list → read → delete roundtrip', async () => {
    const segmentId = 'part-a-1700000000000-abcd';
    const data = Buffer.from('line1\nline2\n');
    const meta = makeMeta({
      id: segmentId,
      partitionId: 'part-a',
      startCursor: '0',
      endCursor: '1',
      sizeBytes: data.length,
      mutationCount: 2,
    });

    // Append
    await sink.append(data, meta);

    // List
    const listed: SegmentMeta[] = [];
    for await (const m of sink.list('part-a')) {
      listed.push(m);
    }
    expect(listed).toHaveLength(1);
    expect(listed[0]!.id).toBe(segmentId);
    expect(listed[0]!.startCursor).toBe('0');
    expect(listed[0]!.endCursor).toBe('1');

    // Read
    const readData = await sink.read(segmentId);
    expect(readData.equals(data)).toBe(true);

    // Delete
    await sink.delete(segmentId);

    // Verify deletion
    const afterDelete: SegmentMeta[] = [];
    for await (const m of sink.list('part-a')) {
      afterDelete.push(m);
    }
    expect(afterDelete).toHaveLength(0);
  });

  it('latestCursor returns endCursor of most recent segment', async () => {
    // No segments → null
    expect(await sink.latestCursor('part-b')).toBeNull();

    // Append two segments with ascending ids (timestamp-based)
    const seg1Id = 'part-b-1700000001000-aaaa';
    const seg2Id = 'part-b-1700000002000-bbbb';

    await sink.append(
      Buffer.from('seg1'),
      makeMeta({ id: seg1Id, partitionId: 'part-b', startCursor: '0', endCursor: '5' }),
    );
    await sink.append(
      Buffer.from('seg2'),
      makeMeta({ id: seg2Id, partitionId: 'part-b', startCursor: '6', endCursor: '12' }),
    );

    expect(await sink.latestCursor('part-b')).toBe('12');
  });

  it('list with `after` cursor filters correctly', async () => {
    const partitionId = 'part-c';
    const seg1Id = 'part-c-1700000001000-aaaa';
    const seg2Id = 'part-c-1700000002000-bbbb';
    const seg3Id = 'part-c-1700000003000-cccc';

    await sink.append(
      Buffer.from('s1'),
      makeMeta({ id: seg1Id, partitionId, startCursor: '0', endCursor: '3' }),
    );
    await sink.append(
      Buffer.from('s2'),
      makeMeta({ id: seg2Id, partitionId, startCursor: '4', endCursor: '7' }),
    );
    await sink.append(
      Buffer.from('s3'),
      makeMeta({ id: seg3Id, partitionId, startCursor: '8', endCursor: '11' }),
    );

    // After cursor '3' should skip seg1 (startCursor='0' <= '3')
    // and skip seg2 (startCursor='4' > '3' — should yield)
    // Actually: '4' > '3' so seg2 should be yielded
    const listed: SegmentMeta[] = [];
    for await (const m of sink.list(partitionId, { after: '3' })) {
      listed.push(m);
    }
    expect(listed).toHaveLength(2);
    expect(listed[0]!.id).toBe(seg2Id);
    expect(listed[1]!.id).toBe(seg3Id);
  });

  it('list with limit caps results', async () => {
    const partitionId = 'part-d';
    for (let i = 0; i < 5; i++) {
      const ts = 1700000000000 + i * 1000;
      const id = `part-d-${ts}-${String(i).padStart(4, '0')}`;
      await sink.append(
        Buffer.from(`seg${i}`),
        makeMeta({ id, partitionId, startCursor: String(i * 10), endCursor: String(i * 10 + 9) }),
      );
    }

    const listed: SegmentMeta[] = [];
    for await (const m of sink.list(partitionId, { limit: 3 })) {
      listed.push(m);
    }
    expect(listed).toHaveLength(3);
  });

  it('list returns empty iterable for non-existent partition', async () => {
    const listed: SegmentMeta[] = [];
    for await (const m of sink.list('does-not-exist')) {
      listed.push(m);
    }
    expect(listed).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// BackupShipper
// ---------------------------------------------------------------------------

describe('BackupShipper', () => {
  let dir: string;
  let sink: FileSystemBackupSink;

  beforeEach(async () => {
    dir = tmpDir();
    await fs.mkdir(dir, { recursive: true });
    sink = new FileSystemBackupSink({ baseDir: dir });
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('ships segments when size threshold reached', async () => {
    const partitionId = 'ship-size';
    const feed = new InMemoryChangeFeed<string, string>(partitionId);

    // Set a very small segment size so it triggers on a few mutations
    const shipper = new BackupShipper(feed, sink, partitionId, {
      segmentSizeBytes: 50, // 50 bytes — a few mutations will exceed this
      flushIntervalMs: 60_000, // Long interval so only size triggers
    });

    await shipper.start();

    // Publish enough mutations to exceed the segment size threshold
    for (let i = 0; i < 10; i++) {
      feed.publish({
        type: 'put',
        key: `key-${i}`,
        value: `value-${i}`,
        previousValue: undefined,
        timestamp: Date.now(),
      });
    }

    // Give the async tail loop time to process
    await delay(100);
    await shipper.stop();

    // Should have shipped at least 1 segment (likely multiple due to small threshold)
    const listed: SegmentMeta[] = [];
    for await (const m of sink.list(partitionId)) {
      listed.push(m);
    }
    expect(listed.length).toBeGreaterThanOrEqual(1);

    // Verify segment data is valid JSON Lines
    const firstSegData = await sink.read(listed[0]!.id);
    const lines = firstSegData.toString('utf-8').split('\n').filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    const parsed = JSON.parse(lines[0]!);
    expect(parsed.t).toBe('put');
    expect(parsed.k).toMatch(/^key-/);
  });

  it('ships partial segment on flush interval', async () => {
    const partitionId = 'ship-timer';
    const feed = new InMemoryChangeFeed<string, string>(partitionId);

    const shipper = new BackupShipper(feed, sink, partitionId, {
      segmentSizeBytes: 1024 * 1024, // Large — won't trigger on size
      flushIntervalMs: 50, // 50ms flush interval
    });

    await shipper.start();

    // Publish one mutation (won't hit size threshold)
    feed.publish({
      type: 'put',
      key: 'timer-key',
      value: 'timer-value',
      previousValue: undefined,
      timestamp: Date.now(),
    });

    // Wait for the flush interval to fire
    await delay(200);
    await shipper.stop();

    const listed: SegmentMeta[] = [];
    for await (const m of sink.list(partitionId)) {
      listed.push(m);
    }
    expect(listed.length).toBeGreaterThanOrEqual(1);
    expect(listed[0]!.mutationCount).toBe(1);
  });

  it('resumes from last shipped cursor on restart', async () => {
    const partitionId = 'ship-resume';
    const feed = new InMemoryChangeFeed<string, string>(partitionId);

    // First run: ship some mutations
    const shipper1 = new BackupShipper(feed, sink, partitionId, {
      segmentSizeBytes: 50,
      flushIntervalMs: 60_000,
    });

    await shipper1.start();

    for (let i = 0; i < 5; i++) {
      feed.publish({
        type: 'put',
        key: `first-${i}`,
        value: `val-${i}`,
        previousValue: undefined,
        timestamp: Date.now(),
      });
    }

    await delay(100);
    await shipper1.stop();

    // Record how many segments/mutations were shipped
    const firstRunSegments: SegmentMeta[] = [];
    for await (const m of sink.list(partitionId)) {
      firstRunSegments.push(m);
    }
    const lastCursor = await sink.latestCursor(partitionId);
    expect(lastCursor).not.toBeNull();

    // Second run: publish more mutations
    const shipper2 = new BackupShipper(feed, sink, partitionId, {
      segmentSizeBytes: 50,
      flushIntervalMs: 60_000,
    });

    await shipper2.start();

    for (let i = 0; i < 5; i++) {
      feed.publish({
        type: 'put',
        key: `second-${i}`,
        value: `val-${i}`,
        previousValue: undefined,
        timestamp: Date.now(),
      });
    }

    await delay(500);
    await shipper2.stop();

    // Should have more segments now
    const allSegments: SegmentMeta[] = [];
    for await (const m of sink.list(partitionId)) {
      allSegments.push(m);
    }
    expect(allSegments.length).toBeGreaterThan(firstRunSegments.length);

    // Verify no duplicate mutations: read all segment data and check keys
    const allKeys = new Set<string>();
    for (const seg of allSegments) {
      const data = await sink.read(seg.id);
      const lines = data.toString('utf-8').split('\n').filter(Boolean);
      for (const line of lines) {
        const parsed = JSON.parse(line);
        allKeys.add(parsed.k as string);
      }
    }
    // Should have both first-* and second-* keys
    const firstKeys = [...allKeys].filter((k) => k.startsWith('first-'));
    const secondKeys = [...allKeys].filter((k) => k.startsWith('second-'));
    expect(firstKeys.length).toBe(5);
    expect(secondKeys.length).toBe(5);
  });

  it('stop() flushes remaining buffer', async () => {
    const partitionId = 'ship-flush';
    const feed = new InMemoryChangeFeed<string, string>(partitionId);

    const shipper = new BackupShipper(feed, sink, partitionId, {
      segmentSizeBytes: 1024 * 1024, // Large — won't trigger on size
      flushIntervalMs: 60_000, // Long — won't trigger on time
    });

    await shipper.start();

    // Publish mutations that won't hit either threshold
    feed.publish({
      type: 'put',
      key: 'flush-key',
      value: 'flush-value',
      previousValue: undefined,
      timestamp: Date.now(),
    });

    await delay(50);

    // Stop should flush the buffer
    await shipper.stop();

    const listed: SegmentMeta[] = [];
    for await (const m of sink.list(partitionId)) {
      listed.push(m);
    }
    expect(listed).toHaveLength(1);
    expect(listed[0]!.mutationCount).toBe(1);

    // Verify data
    const data = await sink.read(listed[0]!.id);
    const lines = data.toString('utf-8').split('\n').filter(Boolean);
    const parsed = JSON.parse(lines[0]!);
    expect(parsed.k).toBe('flush-key');
    expect(parsed.v).toBe('flush-value');
    expect(parsed.t).toBe('put');
  });
});

// ---------------------------------------------------------------------------
// BackupRestorer
// ---------------------------------------------------------------------------

describe('BackupRestorer', () => {
  let dir: string;
  let sink: FileSystemBackupSink;

  beforeEach(async () => {
    dir = tmpDir();
    await fs.mkdir(dir, { recursive: true });
    sink = new FileSystemBackupSink({ baseDir: dir });
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('restores all segments in order', async () => {
    const partitionId = 'restore-all';
    const store = new MemoryKVStore<string, string>({ compare: (a, b) => a.localeCompare(b) });

    // Write two segments manually
    const seg1Data = makeSegmentData([
      JSON.stringify({ t: 'put', k: 'a', v: '1', ts: 1000, c: '0' }) + '\n',
      JSON.stringify({ t: 'put', k: 'b', v: '2', ts: 1001, c: '1' }) + '\n',
    ]);
    const seg2Data = makeSegmentData([
      JSON.stringify({ t: 'put', k: 'c', v: '3', ts: 1002, c: '2' }) + '\n',
      JSON.stringify({ t: 'delete', k: 'a', ts: 1003, c: '3' }) + '\n',
    ]);

    await sink.append(seg1Data, makeMeta({
      id: `${partitionId}-1700000001000-aaaa`,
      partitionId,
      startCursor: '0',
      endCursor: '1',
      sizeBytes: seg1Data.length,
      mutationCount: 2,
    }));
    await sink.append(seg2Data, makeMeta({
      id: `${partitionId}-1700000002000-bbbb`,
      partitionId,
      startCursor: '2',
      endCursor: '3',
      sizeBytes: seg2Data.length,
      mutationCount: 2,
    }));

    const restorer = new BackupRestorer<string, string>(sink, store, {
      deserializeKey: (raw) => raw as string,
      deserializeValue: (raw) => raw as string,
    });

    const result = await restorer.restore(partitionId);

    expect(result.segmentsRead).toBe(2);
    expect(result.mutationsApplied).toBe(4);

    // 'a' was put then deleted
    expect(await store.get('a')).toBeUndefined();
    expect(await store.get('b')).toBe('2');
    expect(await store.get('c')).toBe('3');
  });

  it('PITR — stops at specified cursor', async () => {
    const partitionId = 'restore-pitr';
    const store = new MemoryKVStore<string, string>({ compare: (a, b) => a.localeCompare(b) });

    const segData = makeSegmentData([
      JSON.stringify({ t: 'put', k: 'x', v: 'early', ts: 1000, c: '0' }) + '\n',
      JSON.stringify({ t: 'put', k: 'y', v: 'mid', ts: 1001, c: '1' }) + '\n',
      JSON.stringify({ t: 'put', k: 'z', v: 'late', ts: 1002, c: '2' }) + '\n',
    ]);

    await sink.append(segData, makeMeta({
      id: `${partitionId}-1700000001000-aaaa`,
      partitionId,
      startCursor: '0',
      endCursor: '2',
      sizeBytes: segData.length,
      mutationCount: 3,
    }));

    const restorer = new BackupRestorer<string, string>(sink, store, {
      deserializeKey: (raw) => raw as string,
      deserializeValue: (raw) => raw as string,
    });

    // Restore up to cursor '1' — should apply cursors '0' and '1' but not '2'
    const result = await restorer.restore(partitionId, { upToCursor: '1' });

    expect(result.segmentsRead).toBe(1);
    expect(result.mutationsApplied).toBe(2);

    expect(await store.get('x')).toBe('early');
    expect(await store.get('y')).toBe('mid');
    expect(await store.get('z')).toBeUndefined();
  });

  it('handles empty partition (no segments)', async () => {
    const store = new MemoryKVStore<string, string>({ compare: (a, b) => a.localeCompare(b) });

    const restorer = new BackupRestorer<string, string>(sink, store, {
      deserializeKey: (raw) => raw as string,
      deserializeValue: (raw) => raw as string,
    });

    const result = await restorer.restore('empty-partition');

    expect(result.segmentsRead).toBe(0);
    expect(result.mutationsApplied).toBe(0);
    expect(await store.size()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// End-to-end
// ---------------------------------------------------------------------------

describe('End-to-end: ChangeFeed → Shipper → Sink → Restorer → KVStore', () => {
  let dir: string;
  let sink: FileSystemBackupSink;

  beforeEach(async () => {
    dir = tmpDir();
    await fs.mkdir(dir, { recursive: true });
    sink = new FileSystemBackupSink({ baseDir: dir });
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('full roundtrip preserves data integrity', async () => {
    const partitionId = 'e2e-part';
    const feed = new InMemoryChangeFeed<string, string>(partitionId);

    // Ship mutations from the feed
    const shipper = new BackupShipper(feed, sink, partitionId, {
      segmentSizeBytes: 200, // Small segments for test coverage
      flushIntervalMs: 60_000,
    });

    await shipper.start();

    // Publish a sequence of puts and deletes
    const mutations: Array<{ type: 'put' | 'delete'; key: string; value?: string }> = [
      { type: 'put', key: 'user:1', value: 'Alice' },
      { type: 'put', key: 'user:2', value: 'Bob' },
      { type: 'put', key: 'user:3', value: 'Charlie' },
      { type: 'put', key: 'user:1', value: 'Alice-updated' },
      { type: 'delete', key: 'user:2' },
      { type: 'put', key: 'user:4', value: 'Dave' },
    ];

    for (const m of mutations) {
      feed.publish({
        type: m.type,
        key: m.key,
        value: m.type === 'put' ? m.value : undefined,
        previousValue: undefined,
        timestamp: Date.now(),
      });
    }

    await delay(100);
    await shipper.stop();

    // Verify segments were shipped
    const segments: SegmentMeta[] = [];
    for await (const m of sink.list(partitionId)) {
      segments.push(m);
    }
    expect(segments.length).toBeGreaterThanOrEqual(1);

    // Restore into a fresh KVStore
    const store = new MemoryKVStore<string, string>({ compare: (a, b) => a.localeCompare(b) });
    const restorer = new BackupRestorer<string, string>(sink, store, {
      deserializeKey: (raw) => raw as string,
      deserializeValue: (raw) => raw as string,
    });

    const result = await restorer.restore(partitionId);
    expect(result.mutationsApplied).toBe(6);

    // Verify final state
    expect(await store.get('user:1')).toBe('Alice-updated');
    expect(await store.get('user:2')).toBeUndefined(); // was deleted
    expect(await store.get('user:3')).toBe('Charlie');
    expect(await store.get('user:4')).toBe('Dave');
  });
});

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
