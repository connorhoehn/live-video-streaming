/**
 * Backup module barrel exports (Handoff 4 — managed-nosql-store Phase 2).
 *
 * Continuous backup infrastructure:
 *   - `BackupSink` — pluggable storage backend interface
 *   - `FileSystemBackupSink` — local-disk reference implementation
 *   - `BackupShipper` — tails a ChangeFeed, ships segments to a sink
 *   - `BackupRestorer` — replays segments into a KVStore (full / PITR)
 */

export type { BackupSink } from './BackupSink';
export { FileSystemBackupSink } from './FileSystemBackupSink';
export type { FileSystemBackupSinkOptions } from './FileSystemBackupSink';
export { BackupShipper } from './BackupShipper';
export { BackupRestorer } from './BackupRestorer';
export type { SegmentMeta, BackupShipperOptions, BackupRestorerOptions } from './types';
export { ContinuousBackupsManager } from './ContinuousBackupsManager';
export type { ContinuousBackupsStatus } from './ContinuousBackupsManager';
