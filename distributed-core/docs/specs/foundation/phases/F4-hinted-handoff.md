# Phase F4 — Hinted-Handoff Queue

## Goal

A durable per-target queue that buffers writes/messages bound for an unreachable peer and drains them when the peer recovers. Eliminates message loss in `live-video` stats (currently dropped during transient peer outages) and `chat` cross-AZ delivery.

## Why

Today's `PeerMessaging.sendToPeer()` either:
- Successfully delivers (peer ALIVE)
- Throws / silently drops (peer SUSPECT/DEAD)

For at-least-once apps (`live-video` stats, `chat` messages destined for a temporarily-unreachable room owner), this is wrong. Hinted handoff is the well-known mitigation: store the message locally with a "hint" that it's bound for peer X; replay when X recovers.

This phase is independent of F1, F3, and F2. It can ship in parallel.

## Required reading

1. `docs/specs/foundation/00-system-context.md`
2. `docs/specs/foundation/01-rationale.md`
3. `src/messaging/peer/PeerMessaging.ts` — main integration point
4. `src/monitoring/FailureDetector.ts` — current `'node-suspected'` and `'node-failed'` events; F4 adds `'node-recovered'`
5. `src/cluster/raft/log/RaftWALEntry.ts` — reference for durable file-backed entry format

## Architecture

### Public API

```ts
// src/messaging/handoff/HintedHandoffQueue.ts
export interface HintedHandoffOptions {
  /**
   * Where to persist hints. If unset, queue is in-memory only and hints
   * are lost on restart (acceptable for some workloads).
   */
  dataDir?: string;

  /** Drop hints older than this. Default 4 hours. */
  retentionMs?: number;

  /**
   * Max hints per target before dropping the OLDEST. Bounds memory under
   * a long peer outage. Default 10_000.
   */
  maxQueueDepth?: number;

  /**
   * Maximum concurrent in-flight hints per target during drain. Bounds
   * the load on a recovering peer. Default 16.
   */
  maxInFlightPerTarget?: number;
}

export interface Hint {
  readonly id: string;
  readonly targetNodeId: string;
  readonly enqueuedAt: number;
  readonly expiresAt: number;
  readonly payload: Buffer;
}

export class HintedHandoffQueue {
  constructor(opts?: HintedHandoffOptions);

  /** Lifecycle. */
  async start(): Promise<void>;
  async stop(): Promise<void>;

  /**
   * Enqueue a hint for `targetNodeId`. Resolves once persisted (or
   * immediately if in-memory). Throws if the queue is at capacity AND
   * the eviction policy is `reject-on-full`.
   */
  async enqueue(targetNodeId: string, payload: Buffer | string): Promise<string>;

  /**
   * Drain hints for `targetNodeId`. Returns an async iterator; each yielded
   * hint must be acked or rejected by the consumer.
   */
  drain(targetNodeId: string): AsyncIterable<Hint>;

  /** Remove a delivered hint from durable storage. */
  async ack(hintId: string): Promise<void>;

  /** Mark a hint as redelivery-needed (e.g., delivery failed). */
  async nack(hintId: string): Promise<void>;

  /** Total queued hints across all targets. */
  size(): number;

  /** Per-target depth. */
  sizeFor(targetNodeId: string): number;

  /** Events. */
  on(event: 'hint-expired', cb: (hint: Hint) => void): void;
  on(event: 'queue-full', cb: (data: { targetNodeId: string; dropped: Hint }) => void): void;
}
```

### Storage

For v1: append-only file-backed log per target, structurally similar to `RaftWALEntry`. Each hint:

```
{
  schemaVersion: 1,
  id: <uuid>,
  targetNodeId: <string>,
  enqueuedAt: <unix-ms>,
  expiresAt: <unix-ms>,
  payloadLength: <int>,
  payload: <bytes>,
  crc32: <int>,
}
```

- One file per target: `{dataDir}/handoff-{targetNodeId}.log`
- Append-only writes; truncate the prefix on `ack()`
- On startup: scan all `handoff-*.log` files, validate CRCs, drop trailing partial records (same recovery semantics as RaftLog)

### Integration with PeerMessaging

```ts
// src/messaging/peer/PeerMessaging.ts (modifications)
export interface PeerMessagingOptions {
  // ... existing fields
  /**
   * Optional hinted-handoff queue. When set, sendToPeer failures to
   * peers in MembershipTable but not ALIVE will enqueue a hint instead
   * of dropping. Hints drain on `node-recovered` from FailureDetector.
   */
  hintedHandoff?: HintedHandoffQueue;
}
```

In `sendToPeer`:
1. Try direct send.
2. On failure, check membership for `targetNodeId`. If status is SUSPECT or DEAD: enqueue a hint.
3. If status is unknown / not in membership: fall back to current drop behavior.

### Drain coordinator

A single drain loop per node, listening for `'node-recovered'` events. When a peer recovers:
1. Open the drain iterator for that peer.
2. For each hint, call PeerMessaging's underlying transport directly (NOT `sendToPeer` — we don't want to re-enqueue).
3. On success: `ack(hintId)`.
4. On failure: leave the hint; will retry next time the peer recovers (or expire on retention).
5. Bound concurrency to `maxInFlightPerTarget`.

### FailureDetector emits `node-recovered`

Currently, `FailureDetector` emits when a node transitions to SUSPECT or DEAD, but not when one transitions back to ALIVE. F4 adds this:

```ts
// src/monitoring/FailureDetector.ts (small addition)
private handleHeartbeat(nodeId: string): void {
  const member = this.membership.getMember(nodeId);
  if (member && (member.status === 'SUSPECT' || member.status === 'DEAD')) {
    this.membership.markAlive(nodeId);
    this.emit('node-recovered', nodeId); // NEW
  }
  // ... existing logic
}
```

## Files

### New files
- `src/messaging/handoff/HintedHandoffQueue.ts`
- `src/messaging/handoff/HintedHandoffStore.ts` (file-backed persistence)
- `src/messaging/handoff/index.ts`
- `test/unit/messaging/handoff/HintedHandoffQueue.unit.test.ts`
- `test/unit/messaging/handoff/HintedHandoffStore.unit.test.ts`
- `test/integration/messaging/handoff/peer-recovery-drain.integration.test.ts`

### Modified files
- `src/messaging/peer/PeerMessaging.ts` — optional `hintedHandoff` config + sendToPeer fallback
- `src/monitoring/FailureDetector.ts` — emit `'node-recovered'`
- `src/index.ts` — export `HintedHandoffQueue`

## Behavior changes

**For apps that don't configure `hintedHandoff`**: zero behavior change. `sendToPeer` continues to drop or throw on unreachable peers.

**For apps that configure `hintedHandoff`**: messages destined for SUSPECT/DEAD peers are buffered durably; replay on recovery.

## Test plan

### Unit tests

**`HintedHandoffStore.unit.test.ts`**:
- enqueue + drain round-trip
- ack removes from durable storage (next iterator skips it)
- restart recovery: kill the process mid-write, restart, verify trailing partial record is dropped, valid records remain
- retention expiry: enqueue with short retentionMs, advance time, verify hint not yielded by drain
- maxQueueDepth: enqueue 10_001 hints with depth=10_000, verify oldest dropped + `queue-full` event fires

**`HintedHandoffQueue.unit.test.ts`**:
- High-level API tests over the in-memory store
- size() / sizeFor() accuracy
- Concurrent enqueue + drain isolation

### Integration test

**`peer-recovery-drain.integration.test.ts`**:
- 3-node cluster with `HintedHandoffQueue` wired into `PeerMessaging` on every node
- Kill node-2
- Send 100 messages from node-0 to node-2 (hinted instead of dropped)
- Verify `sizeFor('node-2')` == 100 on node-0
- Restart node-2
- Verify `node-recovered` fires on node-0
- Verify all 100 hints drain and arrive at node-2 within a bounded window
- Verify `sizeFor('node-2')` == 0 after drain

### Restart test

- Enqueue 50 hints for an offline peer
- Crash the producer (don't `stop()`)
- Restart the producer
- Verify the 50 hints are still in the queue (durable across restart)
- Bring the peer online; verify drain delivers all 50

## Acceptance

- [ ] All unit tests pass with zero flakes
- [ ] Integration test passes consistently (run 10× in CI)
- [ ] Restart test passes
- [ ] Memory bounded under stress (100k+ hints enqueued sequentially do not OOM)
- [ ] `npx tsc --noEmit` clean
- [ ] `HintedHandoffQueue` exported from `src/index.ts`
- [ ] `'node-recovered'` event documented on `FailureDetector`

## Out of scope

- Cross-process queue (one process owns the queue per node)
- Encrypted hints (use Transport TLS instead)
- Priority queues (FIFO only)
- Multi-Raft-group hint coordination (defer to a follow-up if F2 ships before F4)
- Migration of `live-video` to use hinted handoff for stats — separate PR; F4 just ships the primitive

## Dispatch context

```
Implement Phase F4 from docs/specs/foundation/phases/F4-hinted-handoff.md.

Required reading:
- docs/specs/foundation/00-system-context.md
- docs/specs/foundation/01-rationale.md
- docs/specs/foundation/phases/F4-hinted-handoff.md

This phase is independent of F1/F2/F3 — you can run while those are
in progress. The only cross-dependency is the small addition to
FailureDetector to emit 'node-recovered'; that's part of your scope.

Durability is the hardest part. Use the same WAL recovery pattern as
RaftLog: trailing partial records are truncated on startup, validated
records are kept.

Don't expand scope.
```
