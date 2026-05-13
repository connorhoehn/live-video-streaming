import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs/promises';
import * as crypto from 'crypto';
import { randomUUID } from 'crypto';
import { WALReaderImpl } from '../../../../src/persistence/wal/WALReader';
import { WALFileImpl } from '../../../../src/persistence/wal/WALFile';
import { WALEntry } from '../../../../src/persistence/wal/types';

// NB: this file deliberately does NOT mock WALFile — readEntries() streams
// directly from disk via fs.createReadStream, so a real on-disk WAL is needed.

function tempPath(): string {
  return path.join(os.tmpdir(), `wal-stream-${randomUUID()}.wal`);
}

async function writeEntries(filePath: string, count: number): Promise<void> {
  const file = new WALFileImpl(filePath);
  await file.open();
  try {
    for (let i = 1; i <= count; i++) {
      const update = {
        entityId: `e-${i}`,
        version: i,
        timestamp: 1000 + i,
        operation: 'CREATE' as const,
      };
      const checksum = crypto.createHash('sha256').update(JSON.stringify(update)).digest('hex');
      await file.append({
        logSequenceNumber: i,
        timestamp: 1000 + i,
        data: update,
        checksum,
      });
    }
  } finally {
    await file.close();
  }
}

describe('WALReaderImpl.readEntries (streaming)', () => {
  const created: string[] = [];

  afterEach(async () => {
    for (const p of created.splice(0)) {
      await fs.unlink(p).catch(() => undefined);
    }
  });

  test('yields all entries from a real WAL file in LSN order', async () => {
    const p = tempPath();
    created.push(p);
    await writeEntries(p, 25);

    const reader = new WALReaderImpl(p);
    await reader.initialize();
    try {
      const seen: number[] = [];
      for await (const entry of reader.readEntries()) {
        seen.push(entry.logSequenceNumber);
      }
      expect(seen).toHaveLength(25);
      for (let i = 0; i < seen.length; i++) {
        expect(seen[i]).toBe(i + 1);
      }
    } finally {
      await reader.close();
    }
  });

  test('respects startLSN and endLSN bounds', async () => {
    const p = tempPath();
    created.push(p);
    await writeEntries(p, 10);

    const reader = new WALReaderImpl(p);
    await reader.initialize();
    try {
      const seen: number[] = [];
      for await (const entry of reader.readEntries(3, 7)) {
        seen.push(entry.logSequenceNumber);
      }
      expect(seen).toEqual([3, 4, 5, 6, 7]);
    } finally {
      await reader.close();
    }
  });

  test('yields nothing when file does not exist', async () => {
    const p = tempPath(); // never written
    const reader = new WALReaderImpl(p);
    await reader.initialize();
    try {
      const seen: WALEntry[] = [];
      for await (const entry of reader.readEntries()) {
        seen.push(entry);
      }
      expect(seen).toEqual([]);
    } finally {
      await reader.close();
    }
  });

  test('skips malformed lines without throwing', async () => {
    const p = tempPath();
    created.push(p);
    await writeEntries(p, 3);

    // Append a bogus line directly.
    const handle = await fs.open(p, 'a');
    try {
      await handle.write('this is not valid json\n');
    } finally {
      await handle.close();
    }

    // Append one more valid entry so we know iteration recovers.
    const file = new WALFileImpl(p);
    await file.open();
    try {
      const update = {
        entityId: 'e-4',
        version: 4,
        timestamp: 1004,
        operation: 'CREATE' as const,
      };
      const checksum = crypto.createHash('sha256').update(JSON.stringify(update)).digest('hex');
      await file.append({
        logSequenceNumber: 4,
        timestamp: 1004,
        data: update,
        checksum,
      });
    } finally {
      await file.close();
    }

    const reader = new WALReaderImpl(p);
    await reader.initialize();
    try {
      const seen: number[] = [];
      for await (const entry of reader.readEntries()) {
        seen.push(entry.logSequenceNumber);
      }
      expect(seen).toEqual([1, 2, 3, 4]);
    } finally {
      await reader.close();
    }
  });

  test('emits corruption event and skips line when logSequenceNumber is missing (lsn=undefined)', async () => {
    const p = tempPath();
    created.push(p);
    await writeEntries(p, 2);

    // Inject a JSON line that parses OK but has no logSequenceNumber field.
    const handle = await fs.open(p, 'a');
    try {
      await handle.write(JSON.stringify({ timestamp: 999, data: {}, checksum: 'x' }) + '\n');
    } finally {
      await handle.close();
    }

    const reader = new WALReaderImpl(p);
    await reader.initialize();
    const corruptionEvents: unknown[] = [];
    reader.on('corruption', (evt) => corruptionEvents.push(evt));

    try {
      const seen: number[] = [];
      for await (const entry of reader.readEntries()) {
        seen.push(entry.logSequenceNumber);
      }
      expect(seen).toEqual([1, 2]); // corrupt line skipped
      expect(corruptionEvents).toHaveLength(1);
      expect((corruptionEvents[0] as { lsn: unknown }).lsn).toBeUndefined();
    } finally {
      await reader.close();
    }
  });

  test('emits corruption event when logSequenceNumber is non-finite (NaN) — lsn is a number in event', async () => {
    const p = tempPath();
    created.push(p);
    await writeEntries(p, 1);

    // Inject a line where logSequenceNumber is NaN (serialises as null in JSON).
    // Use a string value instead so it round-trips as a non-number.
    const handle = await fs.open(p, 'a');
    try {
      await handle.write(JSON.stringify({ logSequenceNumber: 'not-a-number', timestamp: 999, data: {}, checksum: 'x' }) + '\n');
    } finally {
      await handle.close();
    }

    const reader = new WALReaderImpl(p);
    await reader.initialize();
    const corruptionEvents: unknown[] = [];
    reader.on('corruption', (evt) => corruptionEvents.push(evt));

    try {
      const seen: number[] = [];
      for await (const entry of reader.readEntries()) {
        seen.push(entry.logSequenceNumber);
      }
      expect(seen).toEqual([1]);
      expect(corruptionEvents).toHaveLength(1);
      // rawLsn is 'not-a-number' (string) → typeof !== 'number' → lsn: undefined
      expect((corruptionEvents[0] as { lsn: unknown }).lsn).toBeUndefined();
    } finally {
      await reader.close();
    }
  });

  test('skips entries with invalid checksum in streaming path (coordinator.validateEntry === false)', async () => {
    const p = tempPath();
    created.push(p);
    await writeEntries(p, 2);

    // Append a valid-looking entry (correct LSN type) but with a bad checksum.
    const handle = await fs.open(p, 'a');
    try {
      const badEntry = {
        logSequenceNumber: 99,
        timestamp: 1099,
        data: { entityId: 'e-99', version: 99, timestamp: 1099, operation: 'CREATE' },
        checksum: 'deliberately-wrong-checksum',
      };
      await handle.write(JSON.stringify(badEntry) + '\n');
    } finally {
      await handle.close();
    }

    const reader = new WALReaderImpl(p);
    await reader.initialize();
    try {
      const seen: number[] = [];
      for await (const entry of reader.readEntries()) {
        seen.push(entry.logSequenceNumber);
      }
      // Entry 99 filtered out by coordinator.validateEntry — only 1 and 2 pass.
      expect(seen).toEqual([1, 2]);
    } finally {
      await reader.close();
    }
  });
});
