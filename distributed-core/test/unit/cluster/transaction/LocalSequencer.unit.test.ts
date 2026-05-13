/**
 * LocalSequencer unit tests — Phase C4.
 *
 * The reference in-memory sequencer assigns a monotonic global order
 * to transactions. Distributed deployments wire a Raft-backed
 * sequencer; LocalSequencer is for tests + single-node consumers.
 */

import { LocalSequencer } from '../../../../src/cluster/transaction/TransactionSequencer';
import type { Transaction } from '../../../../src/cluster/transaction/types';

function tx(id: string): Transaction<unknown> {
  return { id, ops: [] };
}

describe('LocalSequencer', () => {
  it('append returns 0, 1, 2, 3 for sequential calls', async () => {
    const seq = new LocalSequencer();
    expect(await seq.append(tx('t0'))).toBe(0);
    expect(await seq.append(tx('t1'))).toBe(1);
    expect(await seq.append(tx('t2'))).toBe(2);
    expect(await seq.append(tx('t3'))).toBe(3);
  });

  it('current returns the next-to-assign index (count of appended so far)', async () => {
    const seq = new LocalSequencer();
    expect(seq.current()).toBe(0);
    await seq.append(tx('t0'));
    expect(seq.current()).toBe(1);
    await seq.append(tx('t1'));
    expect(seq.current()).toBe(2);
  });

  it('current does not advance the sequencer', async () => {
    const seq = new LocalSequencer();
    await seq.append(tx('t0'));
    expect(seq.current()).toBe(1);
    expect(seq.current()).toBe(1);
    expect(seq.current()).toBe(1);
    expect(await seq.append(tx('t1'))).toBe(1);
  });

  it('concurrent appends are still totally ordered (event loop serialization)', async () => {
    const seq = new LocalSequencer();
    const N = 100;
    const orders = await Promise.all(
      Array.from({ length: N }, (_, i) => seq.append(tx(`t${i}`))),
    );
    // Every order is unique and the set is exactly {0..N-1}
    const sorted = [...orders].sort((a, b) => a - b);
    expect(sorted).toEqual(Array.from({ length: N }, (_, i) => i));
    expect(seq.current()).toBe(N);
  });
});
