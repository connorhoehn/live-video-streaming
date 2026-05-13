/**
 * Hinted-handoff queue (v0.9.0 / Phase F4 + F4-retrofit).
 *
 * Public entry point for the hinted-handoff primitive. PeerMessaging accepts
 * an optional HintedHandoffQueue in its config; on send failure to a
 * known-but-not-ALIVE peer it enqueues a hint instead of dropping the
 * message. On peer recovery (FailureDetector emits 'node-recovered') the
 * caller drains and replays.
 *
 * Persistence is interface-driven: pass a `QueueStoreFactory` in options to
 * choose a backing store. The default is `InMemoryQueueStore` (ephemeral —
 * test/dev). For durability, either:
 *   - pass `(id) => new HintedHandoffTargetLog(dataDir, id)` for filesystem,
 *   - pass a custom `QueueStore` impl that rides your existing infra
 *     (e.g., Redis + DynamoDB, like websocket-gateway's SnapshotManager).
 */

export { HintedHandoffQueue } from './HintedHandoffQueue';
export type { HintedHandoffOptions, Hint } from './HintedHandoffQueue';
export { InMemoryQueueStore } from './InMemoryQueueStore';
export { HintedHandoffTargetLog } from './HintedHandoffStore';
export type { StoredHint } from './HintedHandoffStore';
export type { QueueStore, QueueStoreFactory } from './QueueStore';
export { RetryBackoffQueue } from './RetryBackoffQueue';
export type { RetryBackoffOptions, RetryHintMeta } from './RetryBackoffQueue';
