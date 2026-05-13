# Pattern: CRDT Primitives

**Primitives:** `GCounter`, `PNCounter`, `GSet`, `TwoPhaseSet`,
`LWWRegister`, `MVRegister`, `HybridLogicalClock`

**When to use:** You need conflict-free distributed state that can be
updated independently on multiple nodes and merged without coordination.
CRDTs converge to the same value on every replica regardless of the
order messages arrive — no consensus, no blocking, no "last write
obliterates concurrent writes" surprises.

---

## Choosing the right CRDT

| Need | Use |
|---|---|
| Monotonic event count (likes, views, votes) | `GCounter` |
| Bidirectional count (stock, credits) | `PNCounter` |
| Shared config / mutable field — prefer latest writer | `LWWRegister` |
| Shared field — need to surface all concurrent writes | `MVRegister` |
| Append-only tag/label set | `GSet` |
| Membership with removals (no re-add) | `TwoPhaseSet` |
| Skew-tolerant LWW timestamps across nodes | `HybridLogicalClock` |

---

## GCounter — grow-only counter

Each node owns a per-key slot. The observable value is the sum across
all slots. Merge takes the per-key max, making it idempotent.

```typescript
import { GCounter } from 'distributed-core';

const counter = new GCounter('node-1');
counter.increment();      // +1
counter.increment(3);     // +3
counter.value();          // 4

// Merge a remote replica's state
const remoteState = JSON.parse(receivedFromPeer);
counter.merge(remoteState);
counter.value();          // 4 + whatever remote had

// Persist / send over wire
const wire = counter.encode();  // versioned envelope string
const decoded = GCounter.decode(wire);  // back to GCounterState
```

Cannot decrement — use `PNCounter` if you need both directions.

---

## PNCounter — bidirectional counter

Two GCounters internally: one for increments, one for decrements.
`value() = sum(increments) - sum(decrements)`.

```typescript
import { PNCounter } from 'distributed-core';

const stock = new PNCounter('node-1');
stock.increment(10);  // +10 units received
stock.decrement(3);   // -3 units sold
stock.value();        // 7

stock.merge(remoteState);  // same merge semantics as GCounter
```

---

## LWWRegister — last-writer-wins register

Stores a single value with a `(timestamp, nodeId)` ordering pair.
On merge, the entry with the highest timestamp wins; ties broken
lexicographically by nodeId so all replicas converge to the same winner.

```typescript
import { LWWRegister } from 'distributed-core';

const config = new LWWRegister<string>('node-1');
config.set('us-east-1a');
config.get();  // 'us-east-1a'

// On receive from peer
config.merge(remoteState);
config.get();  // whichever write had the higher timestamp

// Persist / send
const wire = config.encode();
```

**Concurrent write caveat:** if two nodes write at the same millisecond,
the one with the lexicographically greater nodeId wins — deterministic
but silent. If you need to surface concurrent writes rather than silently
discarding one, use `MVRegister` instead.

### With HybridLogicalClock for skew-tolerant LWW

`LWWRegister` uses `Date.now()` by default. For multi-node correctness
when clocks can drift, pass `hlc.tick()` as the timestamp:

```typescript
import { LWWRegister, HybridLogicalClock } from 'distributed-core';

const hlc = new HybridLogicalClock('node-1');

const config = new LWWRegister<string>('node-1');
config.set('us-east-1a', hlc.tick().l);  // HLC physical component

// On receive: advance HLC past the remote timestamp first
hlc.update({ l: remoteTs, c: remoteC, nodeId: remotePeer });
config.merge(remoteState);
```

See the [HybridLogicalClock](#hybridlogicalclock) section below for
full tick/update semantics.

---

## MVRegister — multi-value register (concurrent writes preserved)

When two nodes write at the same causal moment neither dominates the
other. `MVRegister` preserves both — `.get()` returns an array of
all concurrent values. The consumer resolves the conflict (last-call
resolution, union, user prompt, etc.).

```typescript
import { MVRegister } from 'distributed-core';

const reg = new MVRegister<string>('node-1');
reg.set('draft-a');

// Simulate concurrent write on a peer that hadn't seen draft-a
const peer = new MVRegister<string>('node-2');
peer.set('draft-b');

// After sync
reg.merge(peer.state());
reg.get();   // ['draft-a', 'draft-b'] — both survive until one dominates

// Application resolves: keep the last alphabetically
const resolved = reg.get().sort().at(-1);
reg.set(resolved!);  // this write now causally dominates both
reg.get();   // ['draft-b'] after re-sync
```

Once a write causally dominates all others the register collapses back
to a single-element array.

---

## GSet — grow-only set

Add elements; they can never be removed. Merge is set union.

```typescript
import { GSet } from 'distributed-core';

const tags = new GSet<string>();
tags.add('video');
tags.add('live');
tags.has('video');  // true

tags.merge(remoteState);  // union — no element ever disappears
[...tags.value()];        // ReadonlySet<string>
```

---

## TwoPhaseSet — membership with removals

Two GSets internally: an add-set and a remove-set (tombstones). An element
is "present" iff it's in the add-set and NOT in the remove-set.

```typescript
import { TwoPhaseSet } from 'distributed-core';

const members = new TwoPhaseSet<string>();
members.add('node-1');
members.add('node-2');
members.remove('node-1');  // tombstoned

[...members.value()];  // Set { 'node-2' }

members.merge(remoteState);
```

**No re-add:** once an element is removed it cannot be added again —
that's the property that makes merge commutative without per-add dots.
Use ORSet (F3b, not yet shipped) if your use-case requires re-adding
previously-removed elements.

---

## HybridLogicalClock

HLC combines wall-clock time with a logical counter to produce
monotonically-increasing, causally-ordered timestamps that stay
close to real time (within `maxClockDriftMs`).

State: `(l, c, nodeId)` — `l` is the highest physical-time millis
observed, `c` is the logical counter at that physical time, `nodeId`
breaks ties across concurrent events on different replicas.

```typescript
import { HybridLogicalClock, HLCDriftError } from 'distributed-core';

const hlc = new HybridLogicalClock('node-1', {
  maxClockDriftMs: 30_000,  // default; rejects remote timestamps > 30s ahead
});

// Local event
const ts = hlc.tick();
// ts.l = max(l, Date.now()); ts.c = incremented if l unchanged; ts.nodeId

// Receive remote event — advances clock past remote.l
try {
  const merged = hlc.update(remoteTimestamp);
} catch (e) {
  if (e instanceof HLCDriftError) {
    // Remote clock is > maxClockDriftMs ahead — reject or alert
    logger.warn({ remote: e.remote }, 'HLC drift exceeded');
  }
}

// Compare two timestamps
const order = HybridLogicalClock.compare(ts1, ts2);
// -1 (ts1 before ts2), 0 (concurrent at same logical instant), 1 (ts1 after)
```

Use `HybridLogicalClock.compare()` wherever you need a total order over
events across nodes without trusting that wall clocks are synchronised.

---

## Sync pattern: encode / merge

All CRDTs share the same sync shape:

```typescript
// Sender:
const wire = crdt.encode();        // base64 JSON with type tag + version
await pubsub.publish('sync', wire);

// Receiver:
const state = GCounter.decode(wire);  // type-validated; throws on mismatch
const changed = crdt.merge(state);    // true if local state advanced
if (changed) {
  await persist(crdt.state());
}
```

`encode()` wraps the state in a versioned envelope — schema mismatch
(type, format version) throws on `decode()` so you catch wire-corruption
early rather than silently merging garbage.

Static `mergeStates(a, b)` helpers (on `GCounter`, `PNCounter`) are
useful for pure functional merge in tests and pipelines, without needing
a live instance.

---

## Persistence

```typescript
import { GCounter, GCounter.decode } from 'distributed-core';

// On startup — rehydrate from storage
const raw = await kvStore.get('view-count');
const counter = new GCounter('node-1', raw ? GCounter.decode(raw) : undefined);

// On write — persist updated state
counter.increment();
await kvStore.set('view-count', counter.encode());
```

`encode()` output is a stable string you can store in any KV or object
store. Format version is embedded so future library upgrades can detect
and migrate old encodings.

---

---

## Tombstone GC — StableFrontierTracker + CausalStableGC

`TwoPhaseSet` and other tombstone-carrying CRDTs accumulate tombstones
forever unless you run causal-stable GC. Tombstones are safe to remove
only once every replica has advanced its HLC past the tombstone's causal
time — no concurrent operation can observe them for conflict resolution
after that point.

Two cooperating classes implement this:

- **`StableFrontierTracker`** — polls every cluster member for its current
  HLC frontier and computes the global `stableBelow` threshold (the min
  across all members). Returns `null` until every current member has
  reported at least once — the tracker never advances past a peer whose
  frontier is unknown.

- **`CausalStableGC<K>`** — runs periodic sweeps that remove tombstones
  with `causalTime <= stableBelow`. Skips the sweep when
  `tracker.stableBelow()` is `null`.

### Wiring a tracker

```ts
import {
  StableFrontierTracker, HybridLogicalClock
} from 'distributed-core';

const hlc = new HybridLogicalClock('node-1');

const tracker = new StableFrontierTracker({
  localNodeId: 'node-1',
  // Re-evaluated every poll so membership changes are picked up
  members: () => cluster.getAliveMembers().map(m => m.id),
  // Transport call to the peer's HLC frontier endpoint
  fetchPeerFrontier: async (peerId) => {
    return await peerApi.getHLCFrontier(peerId);
  },
  localFrontier: () => hlc.now(),
  intervalMs: 5_000,     // poll every 5 s
});

await tracker.start();
// tracker.stableBelow() → null until first complete poll
// tracker.stableBelow() → HLCTimestamp once all peers have reported
await tracker.stop();
```

`stableBelow()` returns `null` whenever any current member has never
reported. This is the safety property — never GC tombstones when the
global frontier is uncertain.

### Wiring the GC

Implement `Tombstoned<K>` as an adapter over the CRDT's tombstone set,
then pass it to `CausalStableGC`:

```ts
import { CausalStableGC } from 'distributed-core';
import type { Tombstoned, GCResult } from 'distributed-core';

// Adapter for TwoPhaseSet<string> (simplified)
const tombstonedSet: Tombstoned<string> = {
  tombstones() {
    // Snapshot into array — safe for concurrent removeTombstone calls
    return [...twoPhaseSet.removedElements()].map(
      key => ({ key, causalTime: twoPhaseSet.causalTimeOf(key) })
    ).values();
  },
  removeTombstone(key) {
    twoPhaseSet.gcTombstone(key);
  },
};

const gc = new CausalStableGC({
  target: tombstonedSet,
  tracker,            // same StableFrontierTracker instance
  intervalMs: 60_000, // sweep every 60 s
  metrics,            // optional — crdt.gc.* counters
});

await gc.start();
// Runs sweeps automatically every intervalMs

// Manual sweep (e.g. after a compaction event):
const result: GCResult = await gc.sweep();
// { tombstonesScanned: 42, tombstonesRemoved: 38, stableBelow: {...} }

await gc.stop();
```

### Metrics emitted by `CausalStableGC`

| Metric | Type | Description |
|---|---|---|
| `crdt.gc.sweep.total` | counter | Sweeps started |
| `crdt.gc.tombstones.scanned` | counter | Tombstones examined per sweep |
| `crdt.gc.tombstones.removed` | counter | Tombstones removed per sweep |
| `crdt.gc.stable_below` | gauge | Last frontier `l` value (0 if null) |

### Operational notes

- **`start()` the tracker before the GC.** `CausalStableGC` reads
  `tracker.stableBelow()` at sweep time — a `null` result means no work
  is done, not an error.
- **Membership must be complete.** If a new node joins and the tracker
  has not yet fetched its frontier, `stableBelow` stays `null`. This is
  intentional — the tracker pins safety over progress.
- **`fetchPeerFrontier` failures are non-fatal.** A peer that does not
  respond keeps its last-known frontier, not `null`. The tracker only
  returns `null` for a peer that has *never* reported. An unreachable
  but previously-known peer pins the global frontier to its last report
  until it recovers.
- **`sweep()` is re-entrance safe.** Concurrent calls (e.g. periodic +
  manual) are serialized — the second returns immediately with
  `tombstonesScanned: 0` rather than running two concurrent passes over
  the tombstone set.

---

## See also

- `src/crdt/GCounter.ts`, `PNCounter.ts`, `LWWRegister.ts`, `MVRegister.ts`,
  `GSet.ts`, `TwoPhaseSet.ts`, `HybridLogicalClock.ts` — full API and
  CRDT convergence proofs in docstrings
- `src/crdt/SerializationEnvelope.ts` — wire format + version pinning
- `src/crdt/CausalContext.ts` — causal context used by MVRegister
- `src/crdt/tombstoneGC/StableFrontierTracker.ts` — frontier poll algorithm
- `src/crdt/tombstoneGC/CausalStableGC.ts` — sweep loop and safety notes
- `src/crdt/tombstoneGC/Tombstoned.ts` — adapter interface + GCResult
- `docs/patterns/envelope.md` — message envelope for cross-node delivery
- `docs/patterns/hinted-handoff.md` — delivering CRDT state to offline peers
