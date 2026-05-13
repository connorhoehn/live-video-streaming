/**
 * Hybrid Logical Clock — combines wall-clock physical time with a logical
 * counter to produce monotonic, causal-friendly timestamps that:
 *   - Roughly track wall-clock (for human reasoning + observability)
 *   - Strictly increase per node (for LWW correctness)
 *   - Tolerate bounded clock skew across nodes (no inversion within ε)
 *
 * Reference: Kulkarni et al., "Logical Physical Clocks and Consistent
 * Snapshots in Globally Distributed Databases" (2014).
 *
 * State: (l, c) where l is the highest physical-time millis observed
 * and c is the logical counter at that physical time.
 *
 * On local event:
 *   l' = max(l, now())
 *   c' = (l' === l) ? c + 1 : 0
 *
 * On receive remote (lr, cr):
 *   l' = max(l, lr, now())
 *   c' = (l' === l && l' === lr) ? max(c, cr) + 1
 *      : (l' === l)              ? c + 1
 *      : (l' === lr)             ? cr + 1
 *      :                           0
 *
 * Existing CRDT types (LWWRegister, MVRegister) continue to use their
 * own `(timestamp, nodeId)` ordering for back-compat. Future CRDT
 * versions are expected to migrate to HLC for skew-tolerant LWW.
 */

/**
 * Wire/state representation of an HLC timestamp.
 *
 * Total ordering is `(l, c, nodeId)` lex — the `nodeId` is the final
 * tiebreaker so that two replicas with the same `(l, c)` but different
 * nodeIds still order deterministically.
 */
import { CoreError } from '../common/errors';

export interface HLCTimestamp {
  /** Physical time component (Unix ms). */
  l: number;
  /** Logical counter for ties at the same physical time. */
  c: number;
  /** Originating nodeId — final tiebreaker for cross-node concurrency. */
  nodeId: string;
}

/**
 * Thrown when {@link HybridLogicalClock.update} receives a remote
 * timestamp whose physical-time component (`l`) is more than
 * `maxClockDriftMs` ahead of the local wall clock. This protects
 * against a misconfigured or malicious peer pushing far-future
 * timestamps that would otherwise pin the local clock arbitrarily
 * far ahead of wall-clock for `maxClockDriftMs`-many ticks.
 */
export class HLCDriftError extends CoreError {
  constructor(
    public readonly remote: HLCTimestamp,
    public readonly localNow: number,
    public readonly maxClockDriftMs: number,
  ) {
    super(
      'hlc-drift',
      `HLC drift exceeded: remote.l=${remote.l} is ${remote.l - localNow}ms ` +
        `ahead of local now=${localNow} (maxClockDriftMs=${maxClockDriftMs})`,
    );
  }
}

/**
 * Hybrid Logical Clock instance, scoped to a single replica.
 *
 * Usage:
 *   const hlc = new HybridLogicalClock('node-1');
 *   const ts = hlc.tick();          // local event
 *   const merged = hlc.update(remote); // inbound event
 *
 * `tick()` is guaranteed to produce a strictly-greater timestamp than
 * every prior `tick()` or `update()` on this instance, by `compare()`.
 */
export class HybridLogicalClock {
  /** Highest physical-time component observed (Unix ms). */
  private l: number;
  /** Logical counter at the current `l`. */
  private c: number;

  /**
   * @param nodeId — used as the final tiebreaker on otherwise-equal HLC pairs
   * @param maxClockDriftMs — reject remote timestamps more than this far in the future (default 60_000ms)
   * @param now — wall-clock source, swappable for tests (default `() => Date.now()`)
   */
  constructor(
    public readonly nodeId: string,
    private readonly maxClockDriftMs: number = 60_000,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.l = 0;
    this.c = 0;
  }

  /**
   * Returns the current internal `(l, c)` without advancing the clock.
   * Primarily useful for tests and observability.
   */
  state(): { l: number; c: number } {
    return { l: this.l, c: this.c };
  }

  /**
   * Generate a new local timestamp (call when emitting an event).
   *
   *   l' = max(l, now())
   *   c' = (l' === l) ? c + 1 : 0
   *
   * Strictly monotonic per instance: `compare(prev, next) === -1` for
   * every prior `tick()` or `update()` on this clock.
   */
  tick(): HLCTimestamp {
    const wall = this.now();
    const lPrime = Math.max(this.l, wall);
    const cPrime = lPrime === this.l ? this.c + 1 : 0;
    this.l = lPrime;
    this.c = cPrime;
    return { l: this.l, c: this.c, nodeId: this.nodeId };
  }

  /**
   * Update on receiving a remote timestamp (call on inbound event).
   * Returns the merged local view (a fresh local timestamp causally
   * after the remote).
   *
   *   l' = max(l, lr, now())
   *   c' = (l' === l && l' === lr) ? max(c, cr) + 1
   *      : (l' === l)              ? c + 1
   *      : (l' === lr)             ? cr + 1
   *      :                           0
   *
   * Throws {@link HLCDriftError} if `remote.l` is more than
   * `maxClockDriftMs` ahead of wall-clock.
   */
  update(remote: HLCTimestamp): HLCTimestamp {
    const wall = this.now();
    if (remote.l - wall > this.maxClockDriftMs) {
      throw new HLCDriftError(remote, wall, this.maxClockDriftMs);
    }
    const lOld = this.l;
    const cOld = this.c;
    const lPrime = Math.max(lOld, remote.l, wall);
    let cPrime: number;
    if (lPrime === lOld && lPrime === remote.l) {
      cPrime = Math.max(cOld, remote.c) + 1;
    } else if (lPrime === lOld) {
      cPrime = cOld + 1;
    } else if (lPrime === remote.l) {
      cPrime = remote.c + 1;
    } else {
      cPrime = 0;
    }
    this.l = lPrime;
    this.c = cPrime;
    return { l: this.l, c: this.c, nodeId: this.nodeId };
  }

  /**
   * Compare two timestamps under the total ordering `(l, c, nodeId)` lex.
   * Returns -1 if `a < b`, 1 if `a > b`, 0 if `a === b`.
   *
   * Two timestamps with identical `(l, c, nodeId)` are equal — they were
   * emitted by the same node at the same logical position and represent
   * the same event.
   */
  static compare(a: HLCTimestamp, b: HLCTimestamp): -1 | 0 | 1 {
    if (a.l !== b.l) return a.l < b.l ? -1 : 1;
    if (a.c !== b.c) return a.c < b.c ? -1 : 1;
    if (a.nodeId !== b.nodeId) return a.nodeId < b.nodeId ? -1 : 1;
    return 0;
  }

  /**
   * Encode an HLC timestamp as a compact string suitable for transport
   * or use as a sort key. Format: `<l>:<c>:<nodeId>`.
   *
   * The numeric fields are always non-negative integers; the nodeId is
   * appended verbatim and may contain any characters except (by
   * convention) a leading colon. Encoded strings are lex-comparable
   * within the same `l` width — for cross-`l`-width comparisons, decode
   * first and use {@link compare}.
   */
  static encode(ts: HLCTimestamp): string {
    return `${ts.l}:${ts.c}:${ts.nodeId}`;
  }

  /**
   * Decode an HLC timestamp produced by {@link encode}. Throws on
   * malformed input.
   */
  static decode(s: string): HLCTimestamp {
    const firstColon = s.indexOf(':');
    if (firstColon < 0) {
      throw new Error(`HLC decode: missing first colon in "${s}"`);
    }
    const secondColon = s.indexOf(':', firstColon + 1);
    if (secondColon < 0) {
      throw new Error(`HLC decode: missing second colon in "${s}"`);
    }
    const lStr = s.slice(0, firstColon);
    const cStr = s.slice(firstColon + 1, secondColon);
    const nodeId = s.slice(secondColon + 1);
    const l = Number(lStr);
    const c = Number(cStr);
    if (!Number.isInteger(l) || l < 0) {
      throw new Error(`HLC decode: invalid l="${lStr}" in "${s}"`);
    }
    if (!Number.isInteger(c) || c < 0) {
      throw new Error(`HLC decode: invalid c="${cStr}" in "${s}"`);
    }
    if (nodeId.length === 0) {
      throw new Error(`HLC decode: empty nodeId in "${s}"`);
    }
    return { l, c, nodeId };
  }
}
