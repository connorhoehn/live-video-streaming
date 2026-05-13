// Unified WAL types moved from cluster/entity/types.ts

/**
 * Emitted by `WALSegmentManager` (and re-emitted by `WALReaderImpl`) when a
 * line in a WAL segment cannot be parsed as JSON or otherwise fails the
 * shape contract.
 *
 * Surfaced via the standard EventEmitter `'corruption'` event so consumers
 * can audit/alert on silent tail-drop without changing the existing
 * `readAll()` / `readEntries()` return-shape contract (H8a, audit
 * 2026-04-27 §8). Picked Option A (additive EventEmitter) over Option B
 * (return-shape change) so existing callers — notably EventBus — keep
 * working unchanged.
 */
export interface WALCorruptionEvent {
  /** Absolute path of the segment that contained the malformed line. */
  segmentPath: string;
  /** LSN parsed from the line, if the line was JSON-decodable but not a
   *  valid `WALEntry`. Undefined for unparseable JSON. */
  lsn?: number;
  /** The raw line text (trimmed) — useful for log-and-skip diagnostics. */
  line?: string;
  /** The underlying error thrown by the parser, if any. */
  error?: Error;
}

export interface WALEntry {
  logSequenceNumber: number;
  timestamp: number;
  data: EntityUpdate;
  checksum?: string;
  /**
   * Wire-format version of the WAL on-disk envelope. Optional for
   * back-compat with pre-v0.4.2 WAL files written before envelope
   * versioning shipped — readers treat a missing `v` as `v: 1`. See
   * `docs/WIRE-VERSIONS.md` and §9 of
   * `docs/specs/v0.4-wire-format-versioning.md`.
   */
  v?: number;
}

export interface EntityUpdate {
  entityId: string;
  ownerNodeId?: string;
  version: number;
  timestamp: number;
  operation: 'CREATE' | 'UPDATE' | 'DELETE' | 'TRANSFER';
  metadata?: Record<string, any>;
  previousVersion?: number;
  /** Wall-clock expiry timestamp (ms since epoch). Undefined = no expiry. */
  expiresAt?: number;
  /**
   * Wire-format version of the EntityUpdate envelope. Stamped by senders
   * to `LIBRARY_WIRE_VERSION` (currently 1). Optional for v0.3.x
   * backwards compatibility — receivers treat a missing `v` as `v: 1`.
   * See `docs/WIRE-VERSIONS.md`.
   *
   * NOTE: this `v` is the wire-format envelope version; the existing
   * `version: number` field above is the entity's monotonic update
   * counter (a different concept).
   */
  v?: number;
}

export interface WALConfig {
  filePath?: string;
  maxFileSize?: number;
  syncInterval?: number;
  compressionEnabled?: boolean;
  checksumEnabled?: boolean;
}

export interface WALWriter {
  append(update: EntityUpdate): Promise<number>;
  flush(): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

export interface WALReader {
  readFrom(logSequenceNumber: number): AsyncIterableIterator<WALEntry>;
  readAll(): Promise<WALEntry[]>;
  replay(handler: (entry: WALEntry) => Promise<void>): Promise<void>;
  getLastSequenceNumber(): Promise<number>;
  close(): Promise<void>;
}

export interface WALFile {
  append(entry: WALEntry): Promise<void>;
  readEntries(startLSN?: number, endLSN?: number): Promise<WALEntry[]>;
  getLastLSN(): Promise<number>;
  getSize(): Promise<number>;
  truncate(beforeLSN: number): Promise<void>;
  close(): Promise<void>;
}

export interface WALCoordinator {
  createEntry(update: EntityUpdate): WALEntry;
  validateEntry(entry: WALEntry): boolean;
  getCurrentLSN(): number;
}
