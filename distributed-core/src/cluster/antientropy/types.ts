/**
 * Public types for Phase C1 — anti-entropy / Merkle sync.
 *
 * Lifted verbatim from `docs/specs/library-expansion/00-system-context.md`
 * section C1 (paper contract).
 */

import type { KeyRange } from '../partition';

/**
 * Node in a Merkle tree built over a `KVStore` key range. A leaf has no
 * children; an internal node's `hash` is over the canonical encoding of
 * its children.
 */
export interface MerkleSubtree<K> {
  readonly range: KeyRange<K>;
  readonly hash: string;
  readonly children: readonly MerkleSubtree<K>[]; // empty at leaves
}

/**
 * Conflict resolution at sync time. Library does NOT impose CRDT/LWW
 * choice — every consumer has different value semantics.
 *
 * Returning `undefined` means "delete this key". Both `local` and `remote`
 * may be `undefined` (one side missing the key entirely).
 */
export interface ConflictResolver<V> {
  resolve(local: V | undefined, remote: V | undefined): V | undefined;
}

/**
 * Per-sweep summary returned from {@link MerkleSyncer.sync}.
 */
export interface SyncResult {
  readonly keysCompared: number;
  readonly keysRepaired: number;
  readonly bytesExchanged: number;
}
