/**
 * Phase C2 — `SecondaryIndexHook<K,V>`.
 *
 * The lightest possible hook for synchronous secondary-index updates. The
 * library ships only the interface; consumers implement the index type
 * itself (lookup tables, inverted indexes, geohash trees, etc.) and wire
 * the hook into whatever runs the apply loop on their partition.
 *
 * Typical wiring (consumer side):
 *
 *   class MyStateMachine extends RaftStateMachineBase<MyCmd, void> {
 *     private hooks: SecondaryIndexHook<string, MyValue>[] = [];
 *
 *     protected applyCommand(cmd: MyCmd): void {
 *       const previousValue = this.kv.get(cmd.key);
 *       this.kv.set(cmd.key, cmd.value);
 *       const m: Mutation<string, MyValue> = {
 *         type: 'put',
 *         key: cmd.key,
 *         value: cmd.value,
 *         previousValue,
 *         timestamp: Date.now(),
 *       };
 *       for (const hook of this.hooks) hook.onMutation(m);
 *       this.changeFeed.publish(m);
 *     }
 *   }
 *
 * Library does NOT ship any index types. C2 is interface-only.
 */

import type { Mutation } from './ChangeFeed';

export interface SecondaryIndexHook<K, V> {
  /**
   * Called for every mutation on the primary partition. Implementations
   * SHOULD be fast and non-throwing — throwing kills the apply path.
   *
   * Heavy work (writing to a separate partition, fanning out over a
   * network) belongs in async fan-out driven by the `ChangeFeed`, not in
   * this hook.
   */
  onMutation(m: Mutation<K, V>): void;
}
