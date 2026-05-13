/**
 * Log Replica — DynamoDB-style log replication primitives.
 *
 * Provides a generic LogReplicator that ships sequenced entries to one or more
 * LogReplicaReceiver instances via pluggable transports.
 */

export { LogReplicator } from './LogReplicator';
export type {
  LogReplicaTransport,
  LogReplicatorConfig,
  SequencedEntry,
} from './LogReplicator';

export { LogReplicaReceiver, InMemoryLogReplicaTransport } from './LogReplicaReceiver';
export type { LogReplicaReceiverConfig } from './LogReplicaReceiver';
