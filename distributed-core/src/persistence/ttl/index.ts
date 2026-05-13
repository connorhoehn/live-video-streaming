/**
 * Barrel exports for the per-key TTL primitive (U1 — library-expansion-2).
 *
 * Library ships:
 *   - `Expirable<K>` interface + `TTLSpec` + `TTLState`
 *   - `InMemoryTTLStore` reference impl (sorted-by-expiry index)
 *   - `TTLSweeper` background sweeper
 *
 * Consumers wire the sweeper's `onExpire` to their underlying store's
 * delete; the library has no opinion on what's being expired.
 */

export type { Expirable, TTLSpec, TTLState } from './Expirable';
export { InMemoryTTLStore } from './InMemoryTTLStore';
export type { InMemoryTTLStoreOptions } from './InMemoryTTLStore';
export { TTLSweeper } from './TTLSweeper';
export type { TTLSweeperOptions, TTLSweepResult } from './TTLSweeper';
export { SimpleTTLSweeper } from './SimpleTTLSweeper';
export type { TTLStore, SimpleTTLSweeperOptions } from './SimpleTTLSweeper';
