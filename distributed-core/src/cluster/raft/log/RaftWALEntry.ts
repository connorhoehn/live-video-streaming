import type { RaftCommand } from '../types';

/**
 * On-disk representation of a single Raft log entry.
 *
 * Serialized as one JSON line per entry in `<dataDir>/raft.wal`.
 * `logSequenceNumber` maps directly to the Raft log index (1-based).
 */
export interface RaftWALEntry {
  /** Raft log index (1-based). Named to match WAL conventions. */
  logSequenceNumber: number;
  /** Wall-clock timestamp when the entry was written (ms since epoch). */
  timestamp: number;
  /** Raft term the entry was proposed in. */
  term: number;
  /** The replicated state-machine command. */
  command: RaftCommand;
  /** SHA-256 hex checksum of the command payload. */
  checksum?: string;
  /** Wire-format version of the on-disk envelope. */
  v?: number;
}
