import { CausalContext } from './CausalContext';

/**
 * Dot — a single `(nodeId, seq)` event identifier.
 *
 * Dots tag every add operation in a Dotted Version Vector (DVV) -based CRDT
 * such as ORSet (F3b). They give each insertion a globally-unique,
 * causally-meaningful identity, which lets a remove "cancel" exactly the
 * adds it observed without affecting concurrent re-adds.
 */
export interface Dot {
  readonly nodeId: string;
  readonly seq: number;
}

/**
 * Construct a Dot. Accepts a tuple form for callers that prefer it over
 * an object literal.
 */
export function dot(nodeId: string, seq: number): Dot {
  return { nodeId, seq };
}

/**
 * Stable string key for a dot — used as Map key. Format: `<nodeId>:<seq>`.
 */
export function dotKey(d: Dot): string {
  return `${d.nodeId}:${d.seq}`;
}

/**
 * Reconstruct a Dot from `dotKey` output.
 */
export function dotFromKey(key: string): Dot {
  const idx = key.lastIndexOf(':');
  if (idx < 0) throw new Error(`Invalid dot key: ${key}`);
  const nodeId = key.slice(0, idx);
  const seq = Number.parseInt(key.slice(idx + 1), 10);
  if (!Number.isFinite(seq)) throw new Error(`Invalid dot seq in key: ${key}`);
  return { nodeId, seq };
}

/**
 * Equality on dots.
 */
export function dotEquals(a: Dot, b: Dot): boolean {
  return a.nodeId === b.nodeId && a.seq === b.seq;
}

/**
 * Allocate the next dot for `nodeId` against `ctx`. Mutates `ctx` to
 * record the new event. Used by ORSet/LWWMap on local add/put.
 */
export function nextDot(ctx: CausalContext, nodeId: string): Dot {
  const seq = ctx.next(nodeId);
  return { nodeId, seq };
}

/**
 * DottedVersionVector — small helper class that bundles a set of "live"
 * dots with the causal context summarizing all observed events. ORSet
 * stores one of these per element; the union of all elements' contexts
 * is what drives tombstone-free GC.
 */
export class DottedVersionVector {
  private readonly dots: Set<string>;

  constructor(dots: Iterable<Dot> = []) {
    this.dots = new Set();
    for (const d of dots) this.dots.add(dotKey(d));
  }

  add(d: Dot): void {
    this.dots.add(dotKey(d));
  }

  has(d: Dot): boolean {
    return this.dots.has(dotKey(d));
  }

  remove(d: Dot): boolean {
    return this.dots.delete(dotKey(d));
  }

  size(): number {
    return this.dots.size;
  }

  /**
   * All live dots. Order is insertion order.
   */
  *values(): IterableIterator<Dot> {
    for (const k of this.dots) yield dotFromKey(k);
  }

  toArray(): Dot[] {
    return Array.from(this.values());
  }
}
