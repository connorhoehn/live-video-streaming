/**
 * U5 — Conditional write / Compare-And-Swap protocol barrel.
 *
 * Library ships:
 *   - `ConditionalProtocol<K,V>`     — interface
 *   - `CASResult<V>`                 — discriminated outcome
 *   - `VersionedKVStoreCAS<K,V>`     — reference impl wrapping any KVStore
 *
 * Single-key CAS only. Multi-key transactions are out of scope (C4).
 * Distributed CAS is composed at the call-site by wiring this protocol
 * into B1's `RequestCoordinator` + Raft (CP) or B2's `QuorumProtocol` (AP).
 */

export type { ConditionalProtocol, CASResult } from './ConditionalProtocol';
export { VersionedKVStoreCAS } from './VersionedKVStoreCAS';
export type {
  VersionedValue,
  VersionedKVStoreCASOptions,
} from './VersionedKVStoreCAS';
