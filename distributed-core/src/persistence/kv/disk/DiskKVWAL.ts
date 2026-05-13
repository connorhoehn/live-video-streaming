/**
 * DiskKVWAL — dedicated write-ahead log for DiskKVStore.
 *
 * Entry format (binary, no framing newline):
 *   [op_type: 1 byte]  (0x01 = PUT, 0x02 = DELETE)
 *   [key_length: 4 bytes LE]
 *   [key: N bytes]
 *   [value_length: 4 bytes LE] (0 for DELETE)
 *   [value: M bytes]           (absent for DELETE)
 *   [crc32: 4 bytes LE]        (over op_type + key_length + key + value_length + value)
 *
 * Replay semantics:
 *   - On `start()`, replay all entries from the WAL file to rebuild the memtable.
 *   - Corrupted entries (CRC mismatch) at the tail are silently truncated
 *     (crash mid-write scenario). Corruption mid-file is also truncated at
 *     that point — all subsequent entries are lost.
 *
 * Rotation:
 *   - After a successful memtable flush, the WAL is rotated (old file unlinked,
 *     new file opened). This keeps WAL size bounded.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { crc32 } from 'zlib';

export const WAL_OP_PUT = 0x01;
export const WAL_OP_DELETE = 0x02;

export interface WALEntry {
  op: typeof WAL_OP_PUT | typeof WAL_OP_DELETE;
  key: Buffer;
  value: Buffer; // empty for DELETE
}

export class DiskKVWAL {
  private readonly walDir: string;
  private walPath: string;
  private fd: fs.FileHandle | null = null;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private readonly syncIntervalMs: number;
  private dirty = false;

  constructor(dataDir: string, syncIntervalMs: number = 1000) {
    this.walDir = dataDir;
    this.walPath = path.join(dataDir, 'wal.log');
    this.syncIntervalMs = syncIntervalMs;
  }

  /** Open the WAL file for appending. Creates if absent. */
  async open(): Promise<void> {
    await fs.mkdir(this.walDir, { recursive: true });
    this.fd = await fs.open(this.walPath, 'a');

    if (this.syncIntervalMs > 0) {
      this.syncTimer = setInterval(async () => {
        if (this.dirty && this.fd) {
          try {
            await this.fd.sync();
            this.dirty = false;
          } catch {
            // Best effort; next interval will retry
          }
        }
      }, this.syncIntervalMs);
      if (typeof (this.syncTimer as { unref?: () => void }).unref === 'function') {
        (this.syncTimer as { unref: () => void }).unref();
      }
    }
  }

  /** Append a PUT entry to the WAL. */
  async appendPut(key: Buffer, value: Buffer): Promise<void> {
    const entry = this.encodeEntry(WAL_OP_PUT, key, value);
    await this.append(entry);
  }

  /** Append a DELETE entry to the WAL. */
  async appendDelete(key: Buffer): Promise<void> {
    const entry = this.encodeEntry(WAL_OP_DELETE, key, Buffer.alloc(0));
    await this.append(entry);
  }

  /** Force sync outstanding writes to disk. */
  async sync(): Promise<void> {
    if (this.fd) {
      await this.fd.sync();
      this.dirty = false;
    }
  }

  /**
   * Replay the WAL from the beginning, yielding valid entries.
   * Stops at the first corrupted entry (truncated tail from crash).
   */
  async replay(): Promise<WALEntry[]> {
    const entries: WALEntry[] = [];
    let data: Buffer;
    try {
      data = await fs.readFile(this.walPath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return entries;
      }
      throw err;
    }

    if (data.length === 0) return entries;

    let offset = 0;
    while (offset < data.length) {
      // Need at least: op(1) + keyLen(4) + key(?) + valLen(4) + val(?) + crc(4)
      if (offset + 1 + 4 > data.length) break; // Truncated header

      const op = data[offset]!;
      if (op !== WAL_OP_PUT && op !== WAL_OP_DELETE) break; // Corrupt

      const keyLen = data.readUInt32LE(offset + 1);
      const keyStart = offset + 5;
      const keyEnd = keyStart + keyLen;
      if (keyEnd + 4 > data.length) break; // Truncated

      const valLen = data.readUInt32LE(keyEnd);
      const valStart = keyEnd + 4;
      const valEnd = valStart + valLen;
      if (valEnd + 4 > data.length) break; // Truncated

      // Verify CRC
      const payload = data.subarray(offset, valEnd);
      const storedCrc = data.readUInt32LE(valEnd);
      const computedCrc = crc32(payload) >>> 0;
      if (storedCrc !== computedCrc) break; // Corrupt from here on

      entries.push({
        op: op as typeof WAL_OP_PUT | typeof WAL_OP_DELETE,
        key: Buffer.from(data.subarray(keyStart, keyEnd)),
        value: Buffer.from(data.subarray(valStart, valEnd)),
      });

      offset = valEnd + 4;
    }

    return entries;
  }

  /**
   * Rotate the WAL: close current, unlink, open fresh. Called after a
   * successful memtable flush.
   */
  async rotate(): Promise<void> {
    if (this.fd) {
      const oldFd = this.fd;
      this.fd = null;
      try {
        await oldFd.sync();
      } catch {
        // Best effort
      }
      try {
        await oldFd.close();
      } catch {
        // Best effort
      }
    }
    try {
      await fs.unlink(this.walPath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    this.fd = await fs.open(this.walPath, 'a');
    this.dirty = false;
  }

  /** Close the WAL. Syncs and closes the file handle. */
  async close(): Promise<void> {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.fd) {
      const fd = this.fd;
      this.fd = null;
      try {
        await fd.sync();
      } catch {
        // Best effort on close
      }
      try {
        await fd.close();
      } catch {
        // Best effort — file may already be unlinked/closed
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private encodeEntry(op: number, key: Buffer, value: Buffer): Buffer {
    // op(1) + keyLen(4) + key(N) + valLen(4) + value(M) + crc(4)
    const totalSize = 1 + 4 + key.length + 4 + value.length + 4;
    const buf = Buffer.alloc(totalSize);
    let offset = 0;

    buf[offset] = op;
    offset += 1;

    buf.writeUInt32LE(key.length, offset);
    offset += 4;

    key.copy(buf, offset);
    offset += key.length;

    buf.writeUInt32LE(value.length, offset);
    offset += 4;

    value.copy(buf, offset);
    offset += value.length;

    // CRC over everything except the CRC field itself
    const payload = buf.subarray(0, offset);
    const crcVal = crc32(payload) >>> 0;
    buf.writeUInt32LE(crcVal, offset);

    return buf;
  }

  private async append(data: Buffer): Promise<void> {
    if (!this.fd) {
      throw new Error('WAL not opened');
    }
    await this.fd.write(data);
    this.dirty = true;

    // Sync immediately if interval is 0
    if (this.syncIntervalMs === 0) {
      await this.fd.sync();
      this.dirty = false;
    }
  }
}
