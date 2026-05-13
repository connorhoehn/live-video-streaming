/**
 * U13 — Causal-stable tombstone GC.
 *
 * Public surface:
 *   - `Tombstoned<K>`        — adapter the CRDT supplies
 *   - `GCResult`             — result of a sweep
 *   - `StableFrontierTracker` — global stable-below aggregator
 *   - `CausalStableGC`        — sweep worker
 *
 * From U13 (library-expansion-2).
 */

export type { Tombstoned, GCResult } from './Tombstoned';
export {
  StableFrontierTracker,
  type StableFrontierTrackerOptions,
} from './StableFrontierTracker';
export { CausalStableGC, type CausalStableGCOptions } from './CausalStableGC';
