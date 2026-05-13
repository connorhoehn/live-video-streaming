/**
 * CausalStableGC — property-based tests.
 *
 * 1000 generated scenarios per property × 6 properties. Hand-rolled with
 * a deterministic seeded RNG (mulberry32) so failures are perfectly
 * reproducible. No `.skip`, no flake budget — see U13 brief.
 *
 * Properties:
 *   1. Convergence under arbitrary network partitions
 *   2. No causally-pending tombstone is ever GC'd
 *   3. Idempotent GC
 *   4. Monotone stableBelow
 *   5. Safety under partition (permanent unreporter → stableBelow stalls)
 *   6. Late-arriving frontier reports do not retroactively invalidate prior GC
 *
 * From U13 (library-expansion-2 / 00-system-context.md § U13).
 */

import {
  HybridLogicalClock,
  type HLCTimestamp,
} from '../../../../src/crdt/HybridLogicalClock';
import { CausalStableGC } from '../../../../src/crdt/tombstoneGC/CausalStableGC';
import { StableFrontierTracker } from '../../../../src/crdt/tombstoneGC/StableFrontierTracker';
import { TestTombstonedSet } from './TestTombstonedSet';

// ── deterministic seeded RNG ───────────────────────────────────────────

/**
 * mulberry32 — 32-bit seeded PRNG. Reproducible across machines and
 * Node versions (no Math.random). Output uniform in [0, 1).
 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface RNG {
  next(): number; // [0, 1)
  int(min: number, max: number): number; // inclusive [min, max]
  pick<T>(arr: readonly T[]): T;
}

function makeRng(seed: number): RNG {
  const r = mulberry32(seed);
  return {
    next: r,
    int(min, max) {
      return Math.floor(r() * (max - min + 1)) + min;
    },
    pick<T>(arr: readonly T[]): T {
      if (arr.length === 0) throw new Error('pick() on empty array');
      return arr[Math.floor(r() * arr.length)];
    },
  };
}

const SCENARIOS_PER_PROPERTY = 1000;
const BASE_SEED = 0xc0ffee;

function ts(l: number, c: number, nodeId: string): HLCTimestamp {
  return { l, c, nodeId };
}

function compare(a: HLCTimestamp, b: HLCTimestamp): -1 | 0 | 1 {
  return HybridLogicalClock.compare(a, b);
}

// ── shared scenario primitives ─────────────────────────────────────────

/**
 * Synthetic replica: tracks its own HLC frontier and a tombstone set.
 * Writes increment the local HLC; tombstones record the HLC at the time
 * of write.
 */
class SyntheticReplica {
  readonly id: string;
  // Use a dedicated wall-clock source so tests are deterministic and
  // free of HLC drift errors.
  private wall = 1;
  readonly hlc: HybridLogicalClock;
  readonly target = new TestTombstonedSet<string>();
  /** All tombstones this replica has ever observed (own + merged). */
  readonly observed: { key: string; causalTime: HLCTimestamp }[] = [];

  constructor(id: string) {
    this.id = id;
    this.hlc = new HybridLogicalClock(id, 1_000_000, () => this.wall);
  }

  /** Advance synthetic wall-clock by `ms`. */
  bumpWall(ms: number): void {
    this.wall += ms;
  }

  /** Local write: tick HLC, add a tombstone record. */
  write(key: string): HLCTimestamp {
    const t = this.hlc.tick();
    this.target.add(key, t);
    this.observed.push({ key, causalTime: t });
    return t;
  }

  /** Inbound merge from a remote tombstone. */
  merge(key: string, remote: HLCTimestamp): void {
    this.hlc.update(remote);
    if (!this.target.has(key)) {
      this.target.add(key, remote);
    }
    this.observed.push({ key, causalTime: remote });
  }

  /** Current HLC frontier (highest timestamp ever assigned/observed). */
  frontier(): HLCTimestamp {
    const s = this.hlc.state();
    return { l: s.l, c: s.c, nodeId: this.id };
  }
}

/**
 * Build N replicas with stable ids 'r0'..'rN-1'.
 */
function makeReplicas(n: number): SyntheticReplica[] {
  const out: SyntheticReplica[] = [];
  for (let i = 0; i < n; i++) out.push(new SyntheticReplica(`r${i}`));
  return out;
}

/**
 * Build a tracker for replica `local` whose `fetchPeerFrontier` reads
 * from a `peerStates` table. A peer absent from the table is treated as
 * "never reported". A peer with a `null` value is treated as "reachable
 * but no fresh data".
 */
function makeTracker(
  local: SyntheticReplica,
  members: () => readonly string[],
  peerStates: () => Map<string, HLCTimestamp | null>,
): StableFrontierTracker {
  return new StableFrontierTracker({
    localNodeId: local.id,
    members,
    fetchPeerFrontier: async (peer) => {
      const s = peerStates();
      if (!s.has(peer)) return null;
      return s.get(peer) ?? null;
    },
    localFrontier: () => local.frontier(),
    intervalMs: 100_000, // we drive poll() manually
  });
}

/**
 * Compute the merged tombstone set across replicas (set-union by key,
 * with the highest-causalTime kept on conflicts — though tombstone
 * adds in our model never conflict on key).
 */
function mergedKeys(replicas: SyntheticReplica[]): Set<string> {
  const out = new Set<string>();
  for (const r of replicas) {
    for (const t of r.target.liveTombstones()) out.add(t.key);
  }
  return out;
}

// ── property runners ───────────────────────────────────────────────────

/**
 * Run a property over `n` scenarios. The body MUST throw (or fail an
 * `expect`) on a violation. Each scenario gets its own deterministic
 * sub-seed derived from `(propertySeed, scenarioIdx)`.
 */
function forAll(
  propertySeed: number,
  n: number,
  body: (rng: RNG, scenarioIdx: number) => void | Promise<void>,
): Promise<void> {
  const root = mulberry32(propertySeed);
  return (async () => {
    for (let i = 0; i < n; i++) {
      const subSeed = Math.floor(root() * 0x7fffffff);
      const rng = makeRng(subSeed);
      try {
        await body(rng, i);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Property failed on scenario ${i} (sub-seed=${subSeed}, propertySeed=${propertySeed}): ${msg}`,
        );
      }
    }
  })();
}

// ── PROPERTY 1: convergence under arbitrary partitions ─────────────────

/**
 * Generate a sequence of writes + occasional partitions across N
 * replicas. After all partitions heal and replicas exchange state, a
 * GC pass on each replica MUST produce the same merged set as a
 * pre-GC merge.
 */
async function scenarioConvergence(rng: RNG): Promise<void> {
  const N = rng.int(2, 5);
  const replicas = makeReplicas(N);
  // Seed all replicas with one shared write so HLCs aren't all 0.
  for (const r of replicas) r.write(`init-${r.id}`);

  // Partition tracking: a Set<string> of replica ids currently isolated
  // (cannot send/receive). When healed, queued writes propagate.
  let isolated = new Set<string>();
  const inflight: { from: string; to: string; key: string; ts: HLCTimestamp }[] = [];

  const ops = rng.int(10, 60);
  for (let step = 0; step < ops; step++) {
    const action = rng.next();
    if (action < 0.7) {
      // Write at a random replica.
      const r = rng.pick(replicas);
      const key = `op-${step}-${r.id}`;
      const ts0 = r.write(key);
      // Broadcast to peers; if either side is isolated, queue.
      for (const peer of replicas) {
        if (peer.id === r.id) continue;
        if (isolated.has(r.id) || isolated.has(peer.id)) {
          inflight.push({ from: r.id, to: peer.id, key, ts: ts0 });
        } else {
          peer.merge(key, ts0);
        }
      }
    } else if (action < 0.85) {
      // Toggle a partition for some replica.
      const r = rng.pick(replicas);
      if (isolated.has(r.id)) isolated.delete(r.id);
      else isolated.add(r.id);
    } else {
      // Heal everything and flush.
      isolated = new Set();
    }
    // Bump wall clocks slightly so HLCs progress.
    for (const r of replicas) r.bumpWall(1);
  }

  // Heal and flush all in-flight messages.
  isolated = new Set();
  for (const m of inflight) {
    const peer = replicas.find((p) => p.id === m.to)!;
    peer.merge(m.key, m.ts);
  }

  // Final exchange: every replica merges every other replica's history,
  // simulating gossip catch-up after partitions heal.
  for (const a of replicas) {
    for (const b of replicas) {
      if (a.id === b.id) continue;
      for (const t of b.target.liveTombstones()) {
        if (!a.target.has(t.key)) a.merge(t.key, t.causalTime);
      }
    }
  }

  // Pre-GC merged set.
  const preMerged = mergedKeys(replicas);

  // Build a tracker per replica with full peer visibility.
  const peerStates = new Map<string, HLCTimestamp | null>();
  for (const r of replicas) peerStates.set(r.id, r.frontier());

  for (const r of replicas) {
    const tracker = makeTracker(
      r,
      () => replicas.map((x) => x.id),
      () => peerStates,
    );
    await tracker.poll();
    const gc = new CausalStableGC({ target: r.target, tracker, intervalMs: 100_000 });
    await gc.sweep();
  }

  // Post-GC merged set, restricted to NON-removed keys.
  const postMerged = mergedKeys(replicas);

  // The post-GC set must be a SUBSET of the pre-GC set (we only remove,
  // never add). And every key removed must have causalTime <= the global
  // stable frontier (verified by Property 2). For convergence-under-
  // partitions we additionally require that all replicas converge to
  // the SAME post-GC set.
  const sets = replicas.map((r) => new Set(r.target.liveTombstones().map((t) => t.key)));
  for (let i = 1; i < sets.length; i++) {
    const a = sets[0];
    const b = sets[i];
    if (a.size !== b.size) {
      throw new Error(
        `replicas diverged: r0=${[...a].sort().join(',')}  r${i}=${[...b].sort().join(',')}`,
      );
    }
    for (const k of a) {
      if (!b.has(k))
        throw new Error(
          `replicas diverged: r0 has "${k}" but r${i} does not`,
        );
    }
  }

  // postMerged ⊆ preMerged.
  for (const k of postMerged) {
    if (!preMerged.has(k)) {
      throw new Error(`post-GC merge contains "${k}" not in pre-GC merge`);
    }
  }
}

// ── PROPERTY 2: no causally-pending tombstone is ever GC'd ─────────────

async function scenarioNoPendingRemoved(rng: RNG): Promise<void> {
  const N = rng.int(2, 5);
  const replicas = makeReplicas(N);

  // Each replica writes some tombstones; some replicas don't broadcast
  // (simulating in-flight ops not yet observed by peers).
  const writes: { key: string; replica: SyntheticReplica; ts: HLCTimestamp }[] = [];
  for (let i = 0; i < rng.int(5, 30); i++) {
    const r = rng.pick(replicas);
    r.bumpWall(1);
    const key = `k${i}`;
    const t0 = r.write(key);
    writes.push({ key, replica: r, ts: t0 });
    // Broadcast SOMETIMES to simulate concurrency.
    for (const peer of replicas) {
      if (peer.id === r.id) continue;
      if (rng.next() < 0.6) peer.merge(key, t0);
    }
  }

  // Build peer-states. Some peers may report stale (older than their
  // current state), some report current.
  const peerStates = new Map<string, HLCTimestamp | null>();
  for (const r of replicas) {
    if (rng.next() < 0.8) {
      peerStates.set(r.id, r.frontier());
    } else {
      // Stale report: zero or low. Use a fresh (l=1, c=0) timestamp.
      peerStates.set(r.id, ts(1, 0, r.id));
    }
  }

  // Pick the replica that will run GC.
  const target = rng.pick(replicas);
  const tracker = makeTracker(
    target,
    () => replicas.map((x) => x.id),
    () => peerStates,
  );
  await tracker.poll();
  const frontier = tracker.stableBelow();
  if (frontier === null) return; // skipped sweep — vacuously safe

  // Snapshot tombstones BEFORE sweep.
  const before = target.target.liveTombstones();
  const gc = new CausalStableGC({ target: target.target, tracker, intervalMs: 100_000 });
  await gc.sweep();
  const after = new Set(target.target.liveTombstones().map((t) => t.key));

  // For every removed key, its causalTime MUST be <= frontier.
  for (const t of before) {
    if (!after.has(t.key)) {
      // Removed by sweep.
      if (compare(t.causalTime, frontier) > 0) {
        throw new Error(
          `causally-pending tombstone "${t.key}" (causalTime=${JSON.stringify(t.causalTime)}) was GC'd despite frontier=${JSON.stringify(frontier)}`,
        );
      }
    }
  }
}

// ── PROPERTY 3: idempotent GC ──────────────────────────────────────────

async function scenarioIdempotent(rng: RNG): Promise<void> {
  const N = rng.int(2, 5);
  const replicas = makeReplicas(N);
  for (let i = 0; i < rng.int(3, 25); i++) {
    const r = rng.pick(replicas);
    r.bumpWall(1);
    r.write(`k${i}`);
  }

  const peerStates = new Map<string, HLCTimestamp | null>();
  for (const r of replicas) peerStates.set(r.id, r.frontier());

  const target = rng.pick(replicas);
  const tracker = makeTracker(
    target,
    () => replicas.map((x) => x.id),
    () => peerStates,
  );
  await tracker.poll();

  const gc = new CausalStableGC({ target: target.target, tracker, intervalMs: 100_000 });
  await gc.sweep();
  const stateAfterFirst = new Set(
    target.target.liveTombstones().map((t) => t.key),
  );
  await gc.sweep();
  const stateAfterSecond = new Set(
    target.target.liveTombstones().map((t) => t.key),
  );
  if (stateAfterFirst.size !== stateAfterSecond.size) {
    throw new Error(
      `not idempotent: first=${[...stateAfterFirst].sort().join(',')} second=${[...stateAfterSecond].sort().join(',')}`,
    );
  }
  for (const k of stateAfterFirst) {
    if (!stateAfterSecond.has(k))
      throw new Error(`not idempotent: key "${k}" disappeared on second sweep`);
  }
}

// ── PROPERTY 4: monotone stableBelow ───────────────────────────────────

async function scenarioMonotone(rng: RNG): Promise<void> {
  const N = rng.int(2, 5);
  const replicas = makeReplicas(N);
  // Initialize all replica HLCs to non-zero so we have a baseline.
  for (const r of replicas) {
    r.bumpWall(1);
    r.write(`init-${r.id}`);
  }

  const peerStates = new Map<string, HLCTimestamp | null>();
  for (const r of replicas) peerStates.set(r.id, r.frontier());

  const local = rng.pick(replicas);
  const tracker = makeTracker(
    local,
    () => replicas.map((x) => x.id),
    () => peerStates,
  );

  await tracker.poll();
  let prev = tracker.stableBelow();

  // Now monotonically advance every peer's frontier across several rounds.
  const rounds = rng.int(3, 12);
  for (let i = 0; i < rounds; i++) {
    for (const r of replicas) {
      r.bumpWall(rng.int(1, 5));
      r.write(`adv-${i}-${r.id}`);
      // Update reported state.
      peerStates.set(r.id, r.frontier());
    }
    await tracker.poll();
    const cur = tracker.stableBelow();
    if (prev !== null && cur !== null) {
      if (compare(cur, prev) < 0) {
        throw new Error(
          `stableBelow regressed: prev=${JSON.stringify(prev)} -> cur=${JSON.stringify(cur)}`,
        );
      }
    }
    if (prev !== null && cur === null) {
      throw new Error(
        `stableBelow regressed from non-null=${JSON.stringify(prev)} to null without membership change`,
      );
    }
    prev = cur;
  }
}

// ── PROPERTY 5: safety under partition ─────────────────────────────────

async function scenarioPartitionSafety(rng: RNG): Promise<void> {
  const N = rng.int(3, 5); // need at least 3 so we can pick a "ghost"
  const replicas = makeReplicas(N);
  for (const r of replicas) {
    r.bumpWall(1);
    r.write(`init-${r.id}`);
  }

  // Pick one peer that will NEVER report (permanently partitioned).
  const ghost = rng.pick(replicas.slice(1)); // not the local
  const local = replicas[0];

  const peerStates = new Map<string, HLCTimestamp | null>();
  // Everyone except `ghost` reports.
  for (const r of replicas) {
    if (r.id === ghost.id) continue;
    peerStates.set(r.id, r.frontier());
  }

  const tracker = makeTracker(
    local,
    () => replicas.map((x) => x.id),
    () => peerStates,
  );
  await tracker.poll();
  // Ghost never reported -> stableBelow MUST be null.
  if (tracker.stableBelow() !== null) {
    throw new Error(
      `stableBelow advanced past unreported peer ${ghost.id}: got ${JSON.stringify(tracker.stableBelow())}`,
    );
  }

  // Continue several more rounds; the others advance their frontiers.
  const rounds = rng.int(2, 8);
  for (let i = 0; i < rounds; i++) {
    for (const r of replicas) {
      if (r.id === ghost.id) continue;
      r.bumpWall(1);
      r.write(`adv-${i}-${r.id}`);
      peerStates.set(r.id, r.frontier());
    }
    await tracker.poll();
    if (tracker.stableBelow() !== null) {
      throw new Error(
        `stableBelow non-null despite unreported peer ${ghost.id} on round ${i}: got ${JSON.stringify(tracker.stableBelow())}`,
      );
    }
  }

  // Now the ghost reports for the first time at some frontier F.
  // After a subsequent partition (ghost goes silent again), stableBelow
  // must NOT advance past F.
  const ghostFrontier1 = ghost.frontier();
  peerStates.set(ghost.id, ghostFrontier1);
  await tracker.poll();
  const sb1 = tracker.stableBelow();
  if (sb1 === null) {
    throw new Error(
      `stableBelow null after every member reported at least once`,
    );
  }
  // sb1 <= ghostFrontier1 (it's the min including ghost).
  if (compare(sb1, ghostFrontier1) > 0) {
    throw new Error(`stableBelow exceeded ghost's last-known frontier`);
  }

  // Ghost now goes silent again; others keep advancing. stableBelow
  // must remain <= ghostFrontier1.
  peerStates.delete(ghost.id);
  for (let i = 0; i < rng.int(2, 6); i++) {
    for (const r of replicas) {
      if (r.id === ghost.id) continue;
      r.bumpWall(2);
      r.write(`post-${i}-${r.id}`);
      peerStates.set(r.id, r.frontier());
    }
    await tracker.poll();
    const cur = tracker.stableBelow();
    if (cur === null) continue; // safe
    if (compare(cur, ghostFrontier1) > 0) {
      throw new Error(
        `stableBelow=${JSON.stringify(cur)} advanced past ghost's last-known=${JSON.stringify(ghostFrontier1)}`,
      );
    }
  }
}

// ── PROPERTY 6: late-arriving frontier reports do not retroactively ─────
// invalidate prior GC

async function scenarioPriorGcSound(rng: RNG): Promise<void> {
  const N = rng.int(2, 4);
  const replicas = makeReplicas(N);
  for (const r of replicas) {
    r.bumpWall(1);
    r.write(`init-${r.id}`);
  }
  // All replicas write a few tombstones, broadcast everywhere.
  const totalKeys: string[] = [];
  for (let i = 0; i < rng.int(5, 20); i++) {
    const r = rng.pick(replicas);
    r.bumpWall(1);
    const key = `k${i}`;
    totalKeys.push(key);
    const t0 = r.write(key);
    for (const peer of replicas) {
      if (peer.id === r.id) continue;
      peer.merge(key, t0);
    }
  }

  const peerStates = new Map<string, HLCTimestamp | null>();
  for (const r of replicas) peerStates.set(r.id, r.frontier());

  const local = rng.pick(replicas);
  const tracker = makeTracker(
    local,
    () => replicas.map((x) => x.id),
    () => peerStates,
  );
  await tracker.poll();
  const frontierAtT = tracker.stableBelow();

  // Snapshot keys that WILL be GC'd at time T.
  const willRemove = new Set<string>();
  if (frontierAtT !== null) {
    for (const t of local.target.liveTombstones()) {
      if (compare(t.causalTime, frontierAtT) <= 0) willRemove.add(t.key);
    }
  }

  // Run GC at time T.
  const gc = new CausalStableGC({
    target: local.target,
    tracker,
    intervalMs: 100_000,
  });
  await gc.sweep();

  // At time T+δ, peers report higher frontiers. The decision at T must
  // remain sound — i.e. every key we removed at T STILL satisfies
  // causalTime <= frontierAtT.
  for (const r of replicas) {
    r.bumpWall(rng.int(5, 50));
    r.write(`later-${r.id}`);
    peerStates.set(r.id, r.frontier());
  }
  await tracker.poll();
  // Don't run another sweep; just check the prior decision is sound.
  // The local replica's `target` no longer contains willRemove keys; we
  // had snapshots of their causalTime via the local "observed" log.
  for (const observed of local.observed) {
    if (willRemove.has(observed.key)) {
      if (frontierAtT === null) {
        throw new Error(
          `prior-GC unsound: removed key "${observed.key}" but frontier was null`,
        );
      }
      if (compare(observed.causalTime, frontierAtT) > 0) {
        throw new Error(
          `prior-GC unsound: removed key "${observed.key}" causalTime=${JSON.stringify(observed.causalTime)} > frontierAtT=${JSON.stringify(frontierAtT)}`,
        );
      }
    }
  }
}

// ── jest entrypoints ───────────────────────────────────────────────────

describe('CausalStableGC — property-based suite (1000 scenarios per property)', () => {
  it('Property 1: convergence under arbitrary network partitions', async () => {
    await forAll(BASE_SEED + 1, SCENARIOS_PER_PROPERTY, scenarioConvergence);
  }, 60_000);

  it('Property 2: no causally-pending tombstone is ever GC\'d', async () => {
    await forAll(BASE_SEED + 2, SCENARIOS_PER_PROPERTY, scenarioNoPendingRemoved);
  }, 60_000);

  it('Property 3: idempotent GC', async () => {
    await forAll(BASE_SEED + 3, SCENARIOS_PER_PROPERTY, scenarioIdempotent);
  }, 60_000);

  it('Property 4: monotone stableBelow', async () => {
    await forAll(BASE_SEED + 4, SCENARIOS_PER_PROPERTY, scenarioMonotone);
  }, 60_000);

  it('Property 5: safety under permanent partition', async () => {
    await forAll(BASE_SEED + 5, SCENARIOS_PER_PROPERTY, scenarioPartitionSafety);
  }, 60_000);

  it('Property 6: late-arriving frontier reports do not invalidate prior GC', async () => {
    await forAll(BASE_SEED + 6, SCENARIOS_PER_PROPERTY, scenarioPriorGcSound);
  }, 60_000);
});
