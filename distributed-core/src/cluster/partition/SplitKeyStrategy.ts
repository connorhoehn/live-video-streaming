/**
 * Split key selection strategies for {@link PartitionSplitManager}.
 *
 * The library does not hardcode a way to compute midpoints of generic `K`
 * (could be string, number, Buffer, etc.). Instead, the consumer provides a
 * `midpoint` function that knows how to produce a key halfway between two
 * bounds.
 */

import type { KeyRange, PartitionId, SplitKeyStrategy } from './types';

/**
 * Default split key strategy: selects the midpoint of the key range.
 *
 * The `midpoint` callback is consumer-supplied because the library cannot
 * know how to bisect a generic `K`. For numeric keys this is typically
 * `(lo, hi) => Math.floor((lo + hi) / 2)`.
 *
 * Both `lo` and `hi` must be non-null for this strategy to produce a key.
 * If either bound is `null` (unbounded), the strategy throws — callers
 * operating on open-ended partitions must supply their own strategy.
 */
export class MidpointSplitKeyStrategy<K> implements SplitKeyStrategy<K> {
  constructor(private readonly midpoint: (lo: K, hi: K) => K) {}

  selectSplitKey(_partitionId: PartitionId, keyRange: KeyRange<K>): K {
    if (keyRange.lo === null || keyRange.hi === null) {
      throw new Error(
        'MidpointSplitKeyStrategy: cannot compute midpoint for unbounded key range; ' +
          'supply a custom SplitKeyStrategy for partitions with null lo/hi',
      );
    }
    return this.midpoint(keyRange.lo, keyRange.hi);
  }
}
