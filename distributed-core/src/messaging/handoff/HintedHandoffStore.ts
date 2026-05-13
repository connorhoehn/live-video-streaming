/**
 * File-backed durable storage for the hinted-handoff queue (v0.9.0).
 *
 * One append-only log file per target peer:
 *   `{dataDir}/handoff-{targetNodeId}.log`
 *
 * Each record is a length-prefixed binary blob with a trailing CRC32 over the
 * record body. On load we scan from offset 0, validate each record's CRC, and
 * stop at the first failure — partial trailing writes (e.g. from a crash mid-
 * append) are detected and the file is truncated to the last valid offset.
 *
 * Wire format (all integers little-endian):
 *
 *   +----+--------+--------------------+------+
 *   | u8 | u32    | u32 body bytes     | u32  |
 *   |ver | bodyLen| body (JSON header  | crc32|
 *   |    |        | + payload bytes)   |      |
 *   +----+--------+--------------------+------+
 *
 * The "body" itself is:
 *
 *   +---------------+---------+----------------+
 *   | u32 hdrLen    | hdrJson | payload bytes  |
 *   +---------------+---------+----------------+
 *
 * where `hdrJson` is JSON-encoded:
 *
 *   {
 *     schemaVersion: 1,
 *     id: <uuid>,
 *     targetNodeId: <string>,
 *     enqueuedAt: <unix-ms>,
 *     expiresAt: <unix-ms>,
 *     payloadLength: <int>,
 *   }
 *
 * The CRC32 is computed over the entire `body` slice (header-len prefix +
 * header JSON + payload). It is NOT computed over the file-record version
 * byte or bodyLen prefix — those are framing.
 *
 * This format is single-process only. Concurrent writers will corrupt the
 * file. The HintedHandoffQueue serializes all writes through a single
 * promise chain per target.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { QueueStore } from './QueueStore';
import { NotStartedError } from '../../common/errors';

/** Single hint as exposed to callers. */
export interface Hint {
  readonly id: string;
  readonly targetNodeId: string;
  readonly enqueuedAt: number;
  readonly expiresAt: number;
  readonly payload: Buffer;
}

/** Internal: hint plus its byte offset/length on disk (durable mode only). */
export interface StoredHint {
  hint: Hint;
  /** Absolute file offset of the start of this record (durable mode). */
  offset: number;
  /** Total record length on disk (durable mode), including framing + CRC. */
  byteLength: number;
}

/** On-disk header. Schema version is bumped on incompatible format changes. */
interface HintHeader {
  schemaVersion: number;
  id: string;
  targetNodeId: string;
  enqueuedAt: number;
  expiresAt: number;
  payloadLength: number;
}

const RECORD_VERSION = 1;
const HEADER_VERSION_BYTES = 1;
const BODY_LEN_BYTES = 4;
const HDR_LEN_BYTES = 4;
const CRC_BYTES = 4;
const FRAMING_OVERHEAD = HEADER_VERSION_BYTES + BODY_LEN_BYTES + CRC_BYTES;

/** CRC32 table (IEEE 802.3 polynomial). */
const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Per-target append-only log file. Tracks a live file handle and the current
 * write offset so callers can record per-hint offsets for later truncation.
 *
 * NOT thread-safe across processes; the owner (HintedHandoffQueue) is
 * responsible for serializing writes.
 */
export class HintedHandoffTargetLog implements QueueStore {
  private fh: fs.FileHandle | null = null;
  /** Current end-of-file offset (= next write offset). */
  private writeOffset = 0;
  private readonly filePath: string;
  /**
   * In-memory mirror of currently-live stored hints, in FIFO order. Populated
   * by `start()` (recovery) and maintained by `appendHint`/`ack`. Used to
   * implement the high-level `QueueStore` interface on top of the low-level
   * append/compact primitives.
   */
  private liveHints: StoredHint[] = [];
  /**
   * Serializes durable mutations (append + compact) so concurrent
   * `appendHint`/`ack` calls don't interleave fs operations.
   */
  private writeChain: Promise<void> = Promise.resolve();
  private opened = false;

  constructor(private readonly dataDir: string, public readonly targetNodeId: string) {
    this.filePath = path.join(dataDir, `handoff-${sanitize(targetNodeId)}.log`);
  }

  getFilePath(): string {
    return this.filePath;
  }

  /**
   * Open the file (creating it if needed) and recover all valid records.
   * Returns the recovered hints (each with offset/byteLength populated).
   *
   * If a partial/corrupt record is found, the file is truncated to the last
   * valid byte offset before any new appends.
   */
  async openAndRecover(): Promise<StoredHint[]> {
    await fs.mkdir(this.dataDir, { recursive: true });
    // Open r+ if exists, else create.
    try {
      this.fh = await fs.open(this.filePath, 'r+');
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      this.fh = await fs.open(this.filePath, 'w+');
    }

    const stat = await this.fh.stat();
    const size = stat.size;
    if (size === 0) {
      this.writeOffset = 0;
      return [];
    }

    // Read the whole file (handoff logs are bounded by maxQueueDepth so this
    // is acceptable for v0).
    const buf = Buffer.alloc(size);
    await this.fh.read(buf, 0, size, 0);

    const recovered: StoredHint[] = [];
    let pos = 0;
    let lastGoodPos = 0;
    let corrupted = false;

    while (pos < buf.length) {
      const remaining = buf.length - pos;
      if (remaining < HEADER_VERSION_BYTES + BODY_LEN_BYTES) {
        corrupted = true;
        break;
      }
      const ver = buf.readUInt8(pos);
      if (ver !== RECORD_VERSION) {
        // Unknown version → treat as corruption from this point.
        corrupted = true;
        break;
      }
      const bodyLen = buf.readUInt32LE(pos + HEADER_VERSION_BYTES);
      const totalLen = HEADER_VERSION_BYTES + BODY_LEN_BYTES + bodyLen + CRC_BYTES;
      if (remaining < totalLen) {
        corrupted = true;
        break;
      }
      const bodyStart = pos + HEADER_VERSION_BYTES + BODY_LEN_BYTES;
      const body = buf.subarray(bodyStart, bodyStart + bodyLen);
      const storedCrc = buf.readUInt32LE(bodyStart + bodyLen);
      const computedCrc = crc32(body);
      if (storedCrc !== computedCrc) {
        corrupted = true;
        break;
      }

      // Parse body: [u32 hdrLen][hdrJson][payload]
      if (body.length < HDR_LEN_BYTES) {
        corrupted = true;
        break;
      }
      const hdrLen = body.readUInt32LE(0);
      if (hdrLen + HDR_LEN_BYTES > body.length) {
        corrupted = true;
        break;
      }
      let header: HintHeader;
      try {
        header = JSON.parse(body.subarray(HDR_LEN_BYTES, HDR_LEN_BYTES + hdrLen).toString('utf8'));
      } catch {
        corrupted = true;
        break;
      }
      if (
        typeof header.id !== 'string' ||
        typeof header.targetNodeId !== 'string' ||
        typeof header.enqueuedAt !== 'number' ||
        typeof header.expiresAt !== 'number' ||
        typeof header.payloadLength !== 'number'
      ) {
        corrupted = true;
        break;
      }
      const payloadStart = HDR_LEN_BYTES + hdrLen;
      const payload = Buffer.from(body.subarray(payloadStart, payloadStart + header.payloadLength));

      recovered.push({
        hint: {
          id: header.id,
          targetNodeId: header.targetNodeId,
          enqueuedAt: header.enqueuedAt,
          expiresAt: header.expiresAt,
          payload,
        },
        offset: pos,
        byteLength: totalLen,
      });

      pos += totalLen;
      lastGoodPos = pos;
    }

    if (corrupted && lastGoodPos < buf.length) {
      // Truncate trailing partial / corrupt bytes.
      await this.fh.truncate(lastGoodPos);
      await this.fh.sync();
    }

    this.writeOffset = lastGoodPos;
    return recovered;
  }

  /**
   * Append a hint to the log.
   *
   * Two call shapes:
   *   - `append(hint: Hint)` — QueueStore interface; resolves once durable.
   *   - `append(id, targetNodeId, enqueuedAt, expiresAt, payload)` — legacy
   *      low-level form; returns the new record's `{offset, byteLength}`.
   *
   * Both call shapes fsync before resolving.
   */

  // eslint-disable-next-line no-dupe-class-members -- TypeScript method overloads
  async append(hint: Hint): Promise<void>;
  // eslint-disable-next-line no-dupe-class-members -- TypeScript method overloads
  async append(
    id: string,
    targetNodeId: string,
    enqueuedAt: number,
    expiresAt: number,
    payload: Buffer,
  ): Promise<{ offset: number; byteLength: number }>;
  // eslint-disable-next-line no-dupe-class-members -- TypeScript method overloads (implementation)
  async append(
    idOrHint: string | Hint,
    targetNodeId?: string,
    enqueuedAt?: number,
    expiresAt?: number,
    payload?: Buffer,
  ): Promise<void | { offset: number; byteLength: number }> {
    // QueueStore form: append(hint). Uses the in-memory mirror + writeChain.
    if (typeof idOrHint !== 'string') {
      const hint = idOrHint;
      if (!this.opened) {
        throw new NotStartedError('HintedHandoffTargetLog');
      }
      const op = (async () => {
        const { offset, byteLength } = await this.appendInternal(
          hint.id,
          hint.targetNodeId,
          hint.enqueuedAt,
          hint.expiresAt,
          hint.payload,
        );
        this.liveHints.push({ hint, offset, byteLength });
      })();
      this.writeChain = this.writeChain.then(() => op, () => op);
      await op;
      return;
    }
    // Legacy form: append(id, target, enq, exp, payload).
    return this.appendInternal(
      idOrHint,
      targetNodeId!,
      enqueuedAt!,
      expiresAt!,
      payload!,
    );
  }

  private async appendInternal(
    id: string,
    targetNodeId: string,
    enqueuedAt: number,
    expiresAt: number,
    payload: Buffer,
  ): Promise<{ offset: number; byteLength: number }> {
    if (!this.fh) throw new NotStartedError('HintedHandoffTargetLog');

    const header: HintHeader = {
      schemaVersion: 1,
      id,
      targetNodeId,
      enqueuedAt,
      expiresAt,
      payloadLength: payload.length,
    };
    const hdrJson = Buffer.from(JSON.stringify(header), 'utf8');

    const bodyLen = HDR_LEN_BYTES + hdrJson.length + payload.length;
    const totalLen = HEADER_VERSION_BYTES + BODY_LEN_BYTES + bodyLen + CRC_BYTES;

    const record = Buffer.alloc(totalLen);
    record.writeUInt8(RECORD_VERSION, 0);
    record.writeUInt32LE(bodyLen, HEADER_VERSION_BYTES);
    record.writeUInt32LE(hdrJson.length, HEADER_VERSION_BYTES + BODY_LEN_BYTES);
    hdrJson.copy(record, HEADER_VERSION_BYTES + BODY_LEN_BYTES + HDR_LEN_BYTES);
    payload.copy(
      record,
      HEADER_VERSION_BYTES + BODY_LEN_BYTES + HDR_LEN_BYTES + hdrJson.length,
    );
    const body = record.subarray(
      HEADER_VERSION_BYTES + BODY_LEN_BYTES,
      HEADER_VERSION_BYTES + BODY_LEN_BYTES + bodyLen,
    );
    const crc = crc32(body);
    record.writeUInt32LE(crc, HEADER_VERSION_BYTES + BODY_LEN_BYTES + bodyLen);

    const offset = this.writeOffset;
    await this.fh.write(record, 0, record.length, offset);
    await this.fh.sync();
    this.writeOffset = offset + record.length;

    return { offset, byteLength: record.length };
  }

  /**
   * Rewrite the log file to include only the given live records (in order).
   * Used after ack() to durably remove specific hints.
   *
   * The "rewrite-and-truncate" approach is acceptable here because handoff
   * logs are bounded (`maxQueueDepth`, default 10_000) and each ack happens
   * after a successful network round-trip — total IO is dominated by
   * delivery, not rewrite.
   */
  async compact(liveHints: StoredHint[]): Promise<StoredHint[]> {
    if (!this.fh) throw new NotStartedError('HintedHandoffTargetLog');

    // Read existing valid bytes and rewrite. We re-encode each hint at its
    // new offset.
    let cursor = 0;
    const newRecords: { record: Buffer; hint: StoredHint }[] = [];
    for (const sh of liveHints) {
      const header: HintHeader = {
        schemaVersion: 1,
        id: sh.hint.id,
        targetNodeId: sh.hint.targetNodeId,
        enqueuedAt: sh.hint.enqueuedAt,
        expiresAt: sh.hint.expiresAt,
        payloadLength: sh.hint.payload.length,
      };
      const hdrJson = Buffer.from(JSON.stringify(header), 'utf8');
      const bodyLen = HDR_LEN_BYTES + hdrJson.length + sh.hint.payload.length;
      const totalLen = HEADER_VERSION_BYTES + BODY_LEN_BYTES + bodyLen + CRC_BYTES;
      const record = Buffer.alloc(totalLen);
      record.writeUInt8(RECORD_VERSION, 0);
      record.writeUInt32LE(bodyLen, HEADER_VERSION_BYTES);
      record.writeUInt32LE(hdrJson.length, HEADER_VERSION_BYTES + BODY_LEN_BYTES);
      hdrJson.copy(record, HEADER_VERSION_BYTES + BODY_LEN_BYTES + HDR_LEN_BYTES);
      sh.hint.payload.copy(
        record,
        HEADER_VERSION_BYTES + BODY_LEN_BYTES + HDR_LEN_BYTES + hdrJson.length,
      );
      const body = record.subarray(
        HEADER_VERSION_BYTES + BODY_LEN_BYTES,
        HEADER_VERSION_BYTES + BODY_LEN_BYTES + bodyLen,
      );
      record.writeUInt32LE(crc32(body), HEADER_VERSION_BYTES + BODY_LEN_BYTES + bodyLen);
      newRecords.push({
        record,
        hint: { ...sh, offset: cursor, byteLength: record.length },
      });
      cursor += record.length;
    }

    // Write to a sibling temp file, fsync, rename atomically.
    const tmpPath = `${this.filePath}.${process.pid}.compact.tmp`;
    const tmpFh = await fs.open(tmpPath, 'w');
    try {
      let writePos = 0;
      for (const { record } of newRecords) {
        await tmpFh.write(record, 0, record.length, writePos);
        writePos += record.length;
      }
      await tmpFh.sync();
    } finally {
      await tmpFh.close();
    }

    // Close current handle, rename, reopen.
    await this.fh.close();
    this.fh = null;
    await fs.rename(tmpPath, this.filePath);
    this.fh = await fs.open(this.filePath, 'r+');
    this.writeOffset = cursor;

    return newRecords.map((r) => r.hint);
  }

  async close(): Promise<void> {
    if (this.fh) {
      try {
        await this.fh.sync();
      } catch {
        /* best effort */
      }
      await this.fh.close();
      this.fh = null;
    }
  }

  getWriteOffset(): number {
    return this.writeOffset;
  }

  // ---------------------------------------------------------------------------
  // QueueStore interface
  // ---------------------------------------------------------------------------

  /**
   * QueueStore lifecycle: open the file and recover existing hints into the
   * in-memory FIFO mirror.
   */
  async start(): Promise<void> {
    if (this.opened) return;
    const recovered = await this.openAndRecover();
    this.liveHints = recovered.slice();
    this.opened = true;
  }

  /** QueueStore lifecycle: close the file handle. Hints stay on disk. */
  async stop(): Promise<void> {
    if (!this.opened) return;
    try {
      await this.writeChain;
    } catch {
      /* swallow */
    }
    await this.close();
    this.opened = false;
  }

  /** QueueStore: live count from the in-memory mirror. */
  async size(): Promise<number> {
    return this.liveHints.length;
  }

  /** QueueStore: iterate live hints in FIFO order (snapshot at call time). */
  drain(): AsyncIterable<Hint> {
    const snapshot = this.liveHints.map((sh) => sh.hint);
    let i = 0;
    return {
      [Symbol.asyncIterator](): AsyncIterator<Hint> {
        return {
          async next(): Promise<IteratorResult<Hint>> {
            if (i >= snapshot.length) {
              return { done: true, value: undefined };
            }
            return { done: false, value: snapshot[i++] };
          },
        };
      },
    };
  }

  /**
   * QueueStore: durably remove a hint by id. Compacts the on-disk log to
   * eliminate the record before resolving.
   */
  async ack(hintId: string): Promise<void> {
    if (!this.opened) return;
    const idx = this.liveHints.findIndex((sh) => sh.hint.id === hintId);
    if (idx < 0) return;
    this.liveHints.splice(idx, 1);
    const live = this.liveHints.slice();
    const op = this.compact(live).then((updated) => {
      // Re-bind storedHint refs to compacted offsets/byteLengths.
      this.liveHints = updated;
    });
    this.writeChain = this.writeChain.then(() => op, () => op);
    await op;
  }

  /** QueueStore: nack — hint stays on disk and in the FIFO. */
  async nack(_hintId: string): Promise<void> {
    // No-op; the hint is already durable and re-appears on the next drain().
  }

}

/** Minimal id sanitizer to keep filenames safe across platforms. */
function sanitize(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, '_');
}

/** Generate a fresh hint id. */
export function newHintId(): string {
  return randomUUID();
}

/** Exposed for tests. */
export const __internals = { crc32, RECORD_VERSION, FRAMING_OVERHEAD };
