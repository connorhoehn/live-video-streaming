/**
 * StableFrontierTracker — unit tests.
 *
 * Coverage:
 *   - basic min-aggregation across peers
 *   - peer that never reports → stableBelow stays null
 *   - peer that reports then becomes unreachable → stableBelow pins to last-known
 *   - membership change mid-poll → next poll recomputes
 *   - regression-resistance (peer attempting to report a regression)
 *   - lifecycle (start/stop idempotency, no leaked timers)
 *   - constructor input validation
 *
 * From U13.
 */

import { StableFrontierTracker } from '../../../../src/crdt/tombstoneGC/StableFrontierTracker';
import type { HLCTimestamp } from '../../../../src/crdt/HybridLogicalClock';

function ts(l: number, c: number, nodeId: string): HLCTimestamp {
  return { l, c, nodeId };
}

describe('StableFrontierTracker', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('rejects non-positive intervalMs', () => {
    expect(
      () =>
        new StableFrontierTracker({
          localNodeId: 'a',
          members: () => ['a'],
          fetchPeerFrontier: async () => null,
          localFrontier: () => ts(0, 0, 'a'),
          intervalMs: 0,
        }),
    ).toThrow(/intervalMs/);
    expect(
      () =>
        new StableFrontierTracker({
          localNodeId: 'a',
          members: () => ['a'],
          fetchPeerFrontier: async () => null,
          localFrontier: () => ts(0, 0, 'a'),
          intervalMs: -1,
        }),
    ).toThrow(/intervalMs/);
  });

  it('returns null before first poll', () => {
    const tracker = new StableFrontierTracker({
      localNodeId: 'a',
      members: () => ['a', 'b'],
      fetchPeerFrontier: async () => null,
      localFrontier: () => ts(10, 0, 'a'),
      intervalMs: 1000,
    });
    expect(tracker.stableBelow()).toBeNull();
  });

  it('aggregates min frontier across all reporting peers', async () => {
    const peerFrontiers: Record<string, HLCTimestamp> = {
      b: ts(8, 0, 'b'),
      c: ts(12, 0, 'c'),
    };
    const tracker = new StableFrontierTracker({
      localNodeId: 'a',
      members: () => ['a', 'b', 'c'],
      fetchPeerFrontier: async (peer) => peerFrontiers[peer] ?? null,
      localFrontier: () => ts(10, 0, 'a'),
      intervalMs: 1000,
    });
    await tracker.poll();
    expect(tracker.stableBelow()).toEqual(ts(8, 0, 'b'));
  });

  it('returns null when any current member has never reported', async () => {
    const tracker = new StableFrontierTracker({
      localNodeId: 'a',
      members: () => ['a', 'b', 'c'],
      // Only b ever responds.
      fetchPeerFrontier: async (peer) => (peer === 'b' ? ts(5, 0, 'b') : null),
      localFrontier: () => ts(10, 0, 'a'),
      intervalMs: 1000,
    });
    await tracker.poll();
    expect(tracker.stableBelow()).toBeNull();
    // Still null after multiple polls — peer c never reports.
    await tracker.poll();
    await tracker.poll();
    expect(tracker.stableBelow()).toBeNull();
  });

  it('pins to last-known when a peer becomes unreachable', async () => {
    let cReachable = true;
    const tracker = new StableFrontierTracker({
      localNodeId: 'a',
      members: () => ['a', 'b', 'c'],
      fetchPeerFrontier: async (peer) => {
        if (peer === 'b') return ts(20, 0, 'b');
        if (peer === 'c') return cReachable ? ts(15, 0, 'c') : null;
        return null;
      },
      localFrontier: () => ts(25, 0, 'a'),
      intervalMs: 1000,
    });
    await tracker.poll();
    expect(tracker.stableBelow()).toEqual(ts(15, 0, 'c'));

    cReachable = false;
    await tracker.poll();
    // c is unreachable but had reported — pin to its last-known frontier.
    expect(tracker.stableBelow()).toEqual(ts(15, 0, 'c'));
  });

  it('treats a thrown fetch as "no fresh data" (keeps last-known)', async () => {
    let cThrows = false;
    const tracker = new StableFrontierTracker({
      localNodeId: 'a',
      members: () => ['a', 'b', 'c'],
      fetchPeerFrontier: async (peer) => {
        if (peer === 'b') return ts(20, 0, 'b');
        if (peer === 'c') {
          if (cThrows) throw new Error('rpc fail');
          return ts(15, 0, 'c');
        }
        return null;
      },
      localFrontier: () => ts(25, 0, 'a'),
      intervalMs: 1000,
    });
    await tracker.poll();
    expect(tracker.stableBelow()).toEqual(ts(15, 0, 'c'));

    cThrows = true;
    await tracker.poll();
    // Throw treated as "no fresh data"; pinned to last-known.
    expect(tracker.stableBelow()).toEqual(ts(15, 0, 'c'));
  });

  it('recomputes when a member is added (new member never reports → null)', async () => {
    let members: string[] = ['a', 'b'];
    const tracker = new StableFrontierTracker({
      localNodeId: 'a',
      members: () => members,
      fetchPeerFrontier: async (peer) => (peer === 'b' ? ts(5, 0, 'b') : null),
      localFrontier: () => ts(10, 0, 'a'),
      intervalMs: 1000,
    });
    await tracker.poll();
    expect(tracker.stableBelow()).toEqual(ts(5, 0, 'b'));

    // Add c, which has never reported.
    members = ['a', 'b', 'c'];
    await tracker.poll();
    expect(tracker.stableBelow()).toBeNull();
  });

  it('recomputes when a member is removed (departed peer no longer constrains)', async () => {
    let members: string[] = ['a', 'b', 'c'];
    const peers: Record<string, HLCTimestamp> = {
      b: ts(20, 0, 'b'),
      c: ts(5, 0, 'c'),
    };
    const tracker = new StableFrontierTracker({
      localNodeId: 'a',
      members: () => members,
      fetchPeerFrontier: async (peer) => peers[peer] ?? null,
      localFrontier: () => ts(30, 0, 'a'),
      intervalMs: 1000,
    });
    await tracker.poll();
    expect(tracker.stableBelow()).toEqual(ts(5, 0, 'c'));

    // Remove c; new min should be b.
    members = ['a', 'b'];
    await tracker.poll();
    expect(tracker.stableBelow()).toEqual(ts(20, 0, 'b'));
  });

  it('clamps a regressing report (defense against buggy peer)', async () => {
    let bFrontier = ts(20, 0, 'b');
    const tracker = new StableFrontierTracker({
      localNodeId: 'a',
      members: () => ['a', 'b'],
      fetchPeerFrontier: async (peer) => (peer === 'b' ? bFrontier : null),
      localFrontier: () => ts(30, 0, 'a'),
      intervalMs: 1000,
    });
    await tracker.poll();
    expect(tracker.stableBelow()).toEqual(ts(20, 0, 'b'));

    // b "reports" a lower frontier — must be ignored.
    bFrontier = ts(10, 0, 'b');
    await tracker.poll();
    expect(tracker.stableBelow()).toEqual(ts(20, 0, 'b'));
  });

  it('handles duplicate member ids in the membership list', async () => {
    const tracker = new StableFrontierTracker({
      localNodeId: 'a',
      members: () => ['a', 'b', 'b', 'a'],
      fetchPeerFrontier: async (peer) => (peer === 'b' ? ts(5, 0, 'b') : null),
      localFrontier: () => ts(10, 0, 'a'),
      intervalMs: 1000,
    });
    await tracker.poll();
    expect(tracker.stableBelow()).toEqual(ts(5, 0, 'b'));
  });

  it('handles single-node cluster (no peers)', async () => {
    const tracker = new StableFrontierTracker({
      localNodeId: 'a',
      members: () => ['a'],
      fetchPeerFrontier: async () => null,
      localFrontier: () => ts(7, 3, 'a'),
      intervalMs: 1000,
    });
    await tracker.poll();
    expect(tracker.stableBelow()).toEqual(ts(7, 3, 'a'));
  });

  it('start() runs an immediate poll and stop() halts the timer', async () => {
    let polls = 0;
    const tracker = new StableFrontierTracker({
      localNodeId: 'a',
      members: () => ['a'],
      fetchPeerFrontier: async () => null,
      localFrontier: () => {
        polls++;
        return ts(polls, 0, 'a');
      },
      intervalMs: 5,
    });
    await tracker.start();
    expect(polls).toBeGreaterThanOrEqual(1);
    expect(tracker.stableBelow()).not.toBeNull();
    await jest.advanceTimersByTimeAsync(30);
    const before = polls;
    expect(before).toBeGreaterThan(1);
    await tracker.stop();
    await jest.advanceTimersByTimeAsync(30);
    const after = polls;
    expect(after).toBe(before);
  });

  it('start() and stop() are idempotent', async () => {
    const tracker = new StableFrontierTracker({
      localNodeId: 'a',
      members: () => ['a'],
      fetchPeerFrontier: async () => null,
      localFrontier: () => ts(1, 0, 'a'),
      intervalMs: 1000,
    });
    await tracker.start();
    await tracker.start();
    await tracker.stop();
    await tracker.stop();
  });

  it('totals HLC ordering correctly when l ties (uses (l, c, nodeId) lex)', async () => {
    // a's frontier: l=10, c=5; b's: l=10, c=2  → b is the min.
    const tracker = new StableFrontierTracker({
      localNodeId: 'a',
      members: () => ['a', 'b'],
      fetchPeerFrontier: async (peer) => (peer === 'b' ? ts(10, 2, 'b') : null),
      localFrontier: () => ts(10, 5, 'a'),
      intervalMs: 1000,
    });
    await tracker.poll();
    expect(tracker.stableBelow()).toEqual(ts(10, 2, 'b'));
  });
});
