/**
 * Transport boundary for {@link MerkleSyncer}. Implementations carry the
 * tree-comparison + value-fetch traffic across whatever wire the deployment
 * uses (HTTP, gRPC, in-process, etc).
 *
 * The library ships {@link HttpMerkleTransport} (client) +
 * {@link HttpMerkleServer} (server adapter) as a reference HTTP/JSON wiring;
 * consumers can implement this interface against any other transport.
 */

import type { KVEntry } from '../../persistence/kv/KVStore';
import type { KeyRange, NodeId } from '../partition';
import type { MerkleSubtree } from './types';

export interface MerkleTransport<K, V> {
  /**
   * Fetch the remote replica's Merkle tree for the given key range.
   * Implementations should validate that the response covers the requested
   * range; the syncer trusts the returned subtree's `range` field.
   */
  fetchSubtree(replica: NodeId, range: KeyRange<K>): Promise<MerkleSubtree<K>>;

  /**
   * Fetch values for the given keys from the remote replica. Implementations
   * may return fewer entries than requested (missing-on-remote keys are
   * legal — the syncer treats absence as "remote does not have this key").
   *
   * Returning extra keys outside the requested set is also allowed; the
   * syncer filters them by the divergent range before applying repairs.
   *
   * @remarks
   * **Per-key amplification.** This method takes a list of keys, so over an
   * RPC transport every divergent range with N differing keys becomes
   * N round-trips OR a single batched call carrying ~K bytes of key
   * serialization. For HTTP-class wires that's strictly more bytes than
   * shipping a `range` and letting the peer return its slice directly.
   *
   * Implementations on chatty transports SHOULD batch keys into a single
   * request body (`HttpMerkleTransport` already does this). For very large
   * divergent ranges, prefer a range-based fetch — see {@link fetchRange}
   * once it ships, or surface a transport-specific bulk endpoint.
   */
  fetchValues(
    replica: NodeId,
    keys: readonly K[],
  ): Promise<readonly KVEntry<K, V>[]>;
}
