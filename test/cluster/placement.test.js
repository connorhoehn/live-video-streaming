/**
 * Unit tests for src/cluster/placement.js — pure load-aware peer-picker
 * agent 6A is shipping behind the LVS_PLACEMENT_AWARE_CLAIM flag.
 *
 * 6A's interface (per the spec):
 *
 *   pickLeastLoadedPeer({
 *     peerLoadMap,      // Map<nodeId, { egressBps, cpuPct, channelCount, ts, ... }>
 *     exclude,          // Set<nodeId> (or iterable) — peers to skip
 *     minHeadroomPct,   // % of headroom required before a peer is eligible
 *                       //   (interpreted as `cpuPct < 100 - minHeadroomPct`)
 *     freshnessMs,      // entries with `now - ts > freshnessMs` are filtered
 *   }) => nodeId | null
 *
 * Coverage:
 *   1. Picks the least-loaded eligible peer when one exists.
 *   2. Skips peers in the `exclude` set.
 *   3. Returns null when no peer has enough headroom.
 *   4. Stale entries (now - ts > freshnessMs) are filtered out.
 *   5. Empty peer-load map → null (cold cluster).
 *
 * 6A's module isn't merged in this worktree yet. When it isn't on disk we
 * register a single fail-clean test per case carrying the
 * `blocked on 6A merge` message so the runner exits non-zero with a clear
 * blocker, rather than silently passing on a missing module.
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const PLACEMENT_PATH = path.resolve(__dirname, '..', '..', 'src', 'cluster', 'placement.js');

let placement = null;
let loadError = null;
try {
  if (fs.existsSync(PLACEMENT_PATH)) {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    placement = require(PLACEMENT_PATH);
  } else {
    loadError = new Error(`module not on disk at ${PLACEMENT_PATH}`);
  }
} catch (err) {
  loadError = err;
}

const BLOCKED_MSG = 'blocked on 6A merge — src/cluster/placement.js not present in worktree';

// Build a peer-load map with sensible defaults; individual tests override the
// fields that matter to them. `ts: now` keeps entries fresh unless explicitly
// aged. cpuPct=10 gives every peer plenty of headroom by default so headroom
// gating only kicks in when a test sets it explicitly.
function makeMap(now, peers) {
  const m = new Map();
  for (const [id, overrides] of Object.entries(peers)) {
    m.set(id, {
      egressBps: 0,
      cpuPct: 10,
      channelCount: 0,
      sessionCount: 0,
      ts: now,
      ...overrides,
    });
  }
  return m;
}

describe('pickLeastLoadedPeer', () => {
  if (!placement || typeof placement.pickLeastLoadedPeer !== 'function') {
    // Fail-clean: one explicit test per spec case so a reader of the test
    // report sees exactly which contract is blocked, not a single
    // catch-all "module missing" line.
    const cases = [
      'picks the least-loaded peer when one exists',
      'skips peers listed in exclude',
      'returns null when no peer has enough headroom',
      'filters stale entries (now - ts > freshnessMs)',
      'returns null on an empty peer-load map (cold cluster)',
    ];
    for (const name of cases) {
      it(name, () => {
        assert.fail(`${BLOCKED_MSG}${loadError ? ` (${loadError.message})` : ''}`);
      });
    }
    return;
  }

  const { pickLeastLoadedPeer } = placement;

  it('picks the least-loaded peer when one exists', () => {
    const now = Date.now();
    // sfu3 is the clear winner: lowest egress + lowest cpu. sfu2 is in the
    // middle, sfu1 is the heaviest. We pass an empty exclude so the picker
    // is free to choose any of the three.
    const peerLoadMap = makeMap(now, {
      sfu1: { egressBps: 5_000_000, cpuPct: 70 },
      sfu2: { egressBps: 2_000_000, cpuPct: 40 },
      sfu3: { egressBps: 500_000, cpuPct: 15 },
    });
    const picked = pickLeastLoadedPeer({
      peerLoadMap,
      exclude: new Set(),
      minHeadroomPct: 10,
      freshnessMs: 30_000,
    });
    assert.equal(picked, 'sfu3');
  });

  it('skips peers listed in exclude', () => {
    const now = Date.now();
    // sfu3 would be picked, but we exclude it; the next-lightest eligible
    // peer is sfu2.
    const peerLoadMap = makeMap(now, {
      sfu1: { egressBps: 5_000_000, cpuPct: 70 },
      sfu2: { egressBps: 2_000_000, cpuPct: 40 },
      sfu3: { egressBps: 500_000, cpuPct: 15 },
    });
    const picked = pickLeastLoadedPeer({
      peerLoadMap,
      exclude: new Set(['sfu3']),
      minHeadroomPct: 10,
      freshnessMs: 30_000,
    });
    assert.equal(picked, 'sfu2');
  });

  it('returns null when no peer has enough headroom', () => {
    const now = Date.now();
    // Every peer is hot — minHeadroomPct=30 means a peer needs cpuPct<70 to
    // be eligible. All three are at or above that ceiling.
    const peerLoadMap = makeMap(now, {
      sfu1: { egressBps: 8_000_000, cpuPct: 92 },
      sfu2: { egressBps: 7_500_000, cpuPct: 88 },
      sfu3: { egressBps: 6_000_000, cpuPct: 75 },
    });
    const picked = pickLeastLoadedPeer({
      peerLoadMap,
      exclude: new Set(),
      minHeadroomPct: 30,
      freshnessMs: 30_000,
    });
    assert.equal(picked, null);
  });

  it('filters stale entries (now - ts > freshnessMs)', () => {
    const now = Date.now();
    // sfu1 looks idle but its sample is 60s old — beyond the 30s freshness
    // window. sfu2 is fresh but a little heavier. The picker should ignore
    // sfu1 and return sfu2.
    const peerLoadMap = makeMap(now, {
      sfu1: { egressBps: 100, cpuPct: 5, ts: now - 60_000 },
      sfu2: { egressBps: 2_000_000, cpuPct: 30, ts: now },
    });
    const picked = pickLeastLoadedPeer({
      peerLoadMap,
      exclude: new Set(),
      minHeadroomPct: 10,
      freshnessMs: 30_000,
    });
    assert.equal(picked, 'sfu2');
  });

  it('returns null on an empty peer-load map (cold cluster)', () => {
    const picked = pickLeastLoadedPeer({
      peerLoadMap: new Map(),
      exclude: new Set(),
      minHeadroomPct: 10,
      freshnessMs: 30_000,
    });
    assert.equal(picked, null);
  });
});
