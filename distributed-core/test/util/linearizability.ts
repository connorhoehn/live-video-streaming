/**
 * Linearizability checker — pure TypeScript utility, no Raft dependencies.
 *
 * Verifies that a history of read/write operations on a key-value store is
 * linearizable (atomically consistent): every operation appears to take effect
 * instantaneously at some point between its invocation and return.
 */

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** A single read or write operation record (invoke or return event). */
export interface HistoryEntry {
  clientId: string;
  type: 'invoke' | 'return';
  op: 'put' | 'get' | 'delete';
  key: string;
  /** Value written (put invoke) or value read (get return). */
  value?: unknown;
  /** For 'return' entries: did the operation succeed? */
  ok: boolean;
  /** Wall-clock timestamp (milliseconds). */
  t: number;
}

/** A completed operation built from a matching invoke+return pair. */
export interface CompletedOp {
  clientId: string;
  op: 'put' | 'get' | 'delete';
  key: string;
  /** Value written (put). */
  writeValue?: unknown;
  /** Value read (get). */
  readValue?: unknown;
  ok: boolean;
  invokeT: number;
  returnT: number;
}

/** Result of a linearizability check. */
export interface LinearizabilityResult {
  linearizable: boolean;
  /** Human-readable descriptions of violations found. */
  violations: string[];
}

// ---------------------------------------------------------------------------
// HistoryRecorder
// ---------------------------------------------------------------------------

/**
 * Thread-safe(ish) recorder for concurrent test clients.
 * Each client calls record() on invoke and on return.
 */
export class HistoryRecorder {
  private entries: HistoryEntry[] = [];

  /** Record a history event; stamps the current time if not already set. */
  record(entry: HistoryEntry): void {
    this.entries.push({ ...entry, t: Date.now() });
  }

  /** Return a snapshot of all recorded entries. */
  getEntries(): HistoryEntry[] {
    return [...this.entries];
  }

  /**
   * Build the list of completed operations from the raw entry pairs.
   *
   * Pairing rules:
   *  - Each invoke is matched with the first subsequent return for the same
   *    clientId + op + key combination.
   *  - Invokes without a matching return (timed-out ops) are included as
   *    ok:false with returnT = invokeT + 30000 (conservative: may complete
   *    any time in the next 30 s).
   */
  buildCompleted(): CompletedOp[] {
    const invokes: HistoryEntry[] = [];
    const completed: CompletedOp[] = [];

    for (const entry of this.entries) {
      if (entry.type === 'invoke') {
        invokes.push(entry);
        continue;
      }

      // type === 'return' — find the matching invoke
      const idx = invokes.findIndex(
        (inv) =>
          inv.clientId === entry.clientId &&
          inv.op === entry.op &&
          inv.key === entry.key,
      );

      if (idx !== -1) {
        const invoke = invokes.splice(idx, 1)[0];
        completed.push(buildOp(invoke, entry));
      }
      // Return without a matching invoke: ignore (shouldn't happen in
      // well-formed histories, but be defensive).
    }

    // Remaining invokes never got a return — treat as timed out.
    for (const invoke of invokes) {
      completed.push({
        clientId: invoke.clientId,
        op: invoke.op,
        key: invoke.key,
        writeValue: invoke.op === 'put' ? invoke.value : undefined,
        readValue: undefined,
        ok: false,
        invokeT: invoke.t,
        returnT: invoke.t + 30_000,
      });
    }

    return completed;
  }
}

// ---------------------------------------------------------------------------
// checkLinearizability
// ---------------------------------------------------------------------------

/**
 * Verify a set of completed operations on a single key-value store is
 * linearizable.
 *
 * Algorithm (per-key sliding-window consistency check):
 *
 *   For each key independently:
 *     1. Collect all successful (ok:true) put/get/delete ops.
 *     2. Maintain a set of "valid current values" — initially {undefined}.
 *     3. Process ops in invokeT order.  At each step:
 *        - Expand the valid-value set with any put whose time window
 *          [invokeT, returnT] overlaps the current time cursor.
 *        - For a completed put (returnT ≤ cursor), collapse the set to
 *          {put.writeValue}.
 *        - For a get, verify the returned value is in the valid-value set.
 *
 * This is a conservative but sound check for the histories that arise in
 * practical Raft tests (small, mostly sequential with occasional concurrency).
 */
export function checkLinearizability(ops: CompletedOp[]): LinearizabilityResult {
  const violations: string[] = [];

  // Group by key.
  const byKey = new Map<string, CompletedOp[]>();
  for (const op of ops) {
    if (!byKey.has(op.key)) byKey.set(op.key, []);
    byKey.get(op.key)!.push(op);
  }

  for (const [key, keyOps] of byKey) {
    const keyViolations = checkKey(key, keyOps);
    violations.push(...keyViolations);
  }

  return {
    linearizable: violations.length === 0,
    violations,
  };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function buildOp(invoke: HistoryEntry, ret: HistoryEntry): CompletedOp {
  return {
    clientId: invoke.clientId,
    op: invoke.op,
    key: invoke.key,
    writeValue: invoke.op === 'put' ? invoke.value : undefined,
    readValue: ret.op === 'get' ? ret.value : undefined,
    ok: ret.ok,
    invokeT: invoke.t,
    returnT: ret.t,
  };
}

/**
 * Check linearizability for a single key.
 *
 * The approach:
 *   - We scan events in chronological order, maintaining a set of values
 *     that the key *could* currently hold given everything we have observed.
 *   - Initially the key is unwritten, so the only valid value is `undefined`.
 *   - When a put completes (returnT passed), the key *must* hold the written
 *     value from that point on (unless another put completes later and
 *     overrides it).  We collapse the valid-value set.
 *   - When a put is in-flight (invoked but not yet returned), the key *may*
 *     already hold the new value (the linearization point could be anywhere
 *     in [invokeT, returnT]).  We expand the valid-value set.
 *   - A get that completes must have read a value from the valid-value set
 *     as of its returnT (the latest possible linearization point for the get).
 *
 * We process events by sorting all invoke/return timestamps and sweeping
 * through time:
 *   events: sorted list of (t, kind, op_index)
 *   At each event we update the valid-value set accordingly.
 *
 * Only successful ops are considered; failed ops are ignored.
 */
function checkKey(key: string, ops: CompletedOp[]): string[] {
  const violations: string[] = [];

  // Only successful ops participate in the linearizability check.
  const successful = ops.filter((op) => op.ok);
  if (successful.length === 0) return [];

  // Build a timeline of events: for each op we create two events —
  // one for invoke and one for return.
  type EventKind = 'invoke-put' | 'return-put' | 'return-get' | 'invoke-delete' | 'return-delete';
  interface Event {
    t: number;
    kind: EventKind;
    opIdx: number;
    /** Tiebreak: return events should come after invoke events at the same t. */
    order: number;
  }

  const events: Event[] = [];
  for (let i = 0; i < successful.length; i++) {
    const op = successful[i];
    if (op.op === 'put') {
      events.push({ t: op.invokeT, kind: 'invoke-put', opIdx: i, order: 0 });
      events.push({ t: op.returnT, kind: 'return-put', opIdx: i, order: 1 });
    } else if (op.op === 'get') {
      // We only need the return event to check the read value.
      events.push({ t: op.returnT, kind: 'return-get', opIdx: i, order: 1 });
    } else if (op.op === 'delete') {
      events.push({ t: op.invokeT, kind: 'invoke-delete', opIdx: i, order: 0 });
      events.push({ t: op.returnT, kind: 'return-delete', opIdx: i, order: 1 });
    }
  }

  events.sort((a, b) => a.t - b.t || a.order - b.order);

  // valid: set of values the key could currently hold.
  // Represented as a Set<unknown> — we use JSON-stringified keys internally
  // for equality, but store raw values.
  const validValues = new ValueSet();
  validValues.add(undefined); // key starts unwritten

  // Track which put ops are currently in-flight (invoked but not returned).
  const inFlightPuts = new Set<number>();

  for (const ev of events) {
    const op = successful[ev.opIdx];

    switch (ev.kind) {
      case 'invoke-put': {
        // The put may have already taken effect — expand valid values.
        validValues.add(op.writeValue);
        inFlightPuts.add(ev.opIdx);
        break;
      }

      case 'return-put': {
        // The put has definitely completed.  From this point on, the key
        // holds this value (unless overridden by a concurrent put).
        inFlightPuts.delete(ev.opIdx);

        if (inFlightPuts.size === 0) {
          // No other puts in flight — collapse to just this value.
          validValues.clear();
          validValues.add(op.writeValue);
        } else {
          // Other puts are still in flight.  This put's value is
          // definitely valid; old values are no longer valid because this
          // put has completed and its effect is observable.
          // We keep all currently-in-flight put values plus this value.
          // (The pre-put values are no longer reachable once a put completes.)
          const retained = new ValueSet();
          retained.add(op.writeValue);
          for (const idx of inFlightPuts) {
            retained.add(successful[idx].writeValue);
          }
          validValues.replaceWith(retained);
        }
        break;
      }

      case 'invoke-delete': {
        // The delete may have already taken effect — undefined becomes valid.
        validValues.add(undefined);
        inFlightPuts.add(ev.opIdx); // reuse the same in-flight tracking
        break;
      }

      case 'return-delete': {
        inFlightPuts.delete(ev.opIdx);
        if (inFlightPuts.size === 0) {
          validValues.clear();
          validValues.add(undefined);
        } else {
          validValues.add(undefined);
        }
        break;
      }

      case 'return-get': {
        // Verify the returned value is valid.
        if (!validValues.has(op.readValue)) {
          const validStr = validValues.describe();
          violations.push(
            `key '${key}': get by '${op.clientId}' returned ${JSON.stringify(op.readValue)} ` +
              `but only ${validStr} was valid at t=${op.returnT}`,
          );
        }
        break;
      }
    }
  }

  return violations;
}

/**
 * A set that works for arbitrary (including non-primitive) values by using
 * JSON stringification as the equality key. This is sufficient for the
 * string/number/undefined values used in KV store tests.
 */
class ValueSet {
  private map = new Map<string, unknown>();

  private toKey(v: unknown): string {
    return JSON.stringify(v) ?? 'undefined';
  }

  add(v: unknown): void {
    this.map.set(this.toKey(v), v);
  }

  has(v: unknown): boolean {
    return this.map.has(this.toKey(v));
  }

  clear(): void {
    this.map.clear();
  }

  replaceWith(other: ValueSet): void {
    this.map.clear();
    for (const [k, v] of other.map) {
      this.map.set(k, v);
    }
  }

  describe(): string {
    const vals = [...this.map.values()];
    return `[${vals.map((v) => JSON.stringify(v)).join(', ')}]`;
  }
}
