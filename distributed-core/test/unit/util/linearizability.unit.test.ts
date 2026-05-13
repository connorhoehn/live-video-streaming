/**
 * Unit tests for the linearizability checker.
 *
 * These are pure algorithm tests — no Raft, no cluster, no network.
 */
import {
  checkLinearizability,
  HistoryRecorder,
  CompletedOp,
} from '../../util/linearizability';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal CompletedOp. */
function op(
  partial: Partial<CompletedOp> & Pick<CompletedOp, 'op' | 'key' | 'invokeT' | 'returnT'>,
): CompletedOp {
  return {
    clientId: partial.clientId ?? 'c1',
    op: partial.op,
    key: partial.key,
    writeValue: partial.writeValue,
    readValue: partial.readValue,
    ok: partial.ok ?? true,
    invokeT: partial.invokeT,
    returnT: partial.returnT,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('checkLinearizability', () => {
  it('empty history is linearizable', () => {
    const result = checkLinearizability([]);
    expect(result.linearizable).toBe(true);
    expect(result.violations).toHaveLength(0);
  });

  it('single put is linearizable', () => {
    const ops: CompletedOp[] = [
      op({ op: 'put', key: 'foo', writeValue: 'v1', invokeT: 0, returnT: 5 }),
    ];
    const result = checkLinearizability(ops);
    expect(result.linearizable).toBe(true);
    expect(result.violations).toHaveLength(0);
  });

  it('get after put returns correct value — linearizable', () => {
    // Sequential: put completes at t=10, get invoked at t=15 returns 'v1'.
    const ops: CompletedOp[] = [
      op({ op: 'put', key: 'foo', writeValue: 'v1', invokeT: 0, returnT: 10 }),
      op({
        op: 'get',
        key: 'foo',
        readValue: 'v1',
        clientId: 'c2',
        invokeT: 15,
        returnT: 20,
      }),
    ];
    const result = checkLinearizability(ops);
    expect(result.linearizable).toBe(true);
    expect(result.violations).toHaveLength(0);
  });

  it('get returning stale value after second put is a violation', () => {
    // put 'v1' completes at t=10, put 'v2' completes at t=20,
    // get invoked at t=25 returns 'v1' — stale, only 'v2' is valid now.
    const ops: CompletedOp[] = [
      op({ op: 'put', key: 'foo', writeValue: 'v1', invokeT: 0, returnT: 10 }),
      op({
        op: 'put',
        key: 'foo',
        writeValue: 'v2',
        clientId: 'c2',
        invokeT: 12,
        returnT: 20,
      }),
      op({
        op: 'get',
        key: 'foo',
        readValue: 'v1',
        clientId: 'c3',
        invokeT: 25,
        returnT: 30,
      }),
    ];
    const result = checkLinearizability(ops);
    expect(result.linearizable).toBe(false);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toContain("key 'foo'");
    expect(result.violations[0]).toContain('"v1"');
  });

  it('concurrent put and get: old value is valid — linearizable', () => {
    // put 'v2' is in-flight [5, 25], get [10, 20] returns 'v1' (old value).
    // The get could have linearized before the put — this is valid.
    const ops: CompletedOp[] = [
      // Baseline: 'v1' was written before.
      op({ op: 'put', key: 'bar', writeValue: 'v1', invokeT: 0, returnT: 4 }),
      // Concurrent put writes 'v2'.
      op({
        op: 'put',
        key: 'bar',
        writeValue: 'v2',
        clientId: 'c2',
        invokeT: 5,
        returnT: 25,
      }),
      // Get overlaps with the put and returns the old value 'v1'.
      op({
        op: 'get',
        key: 'bar',
        readValue: 'v1',
        clientId: 'c3',
        invokeT: 10,
        returnT: 20,
      }),
    ];
    const result = checkLinearizability(ops);
    expect(result.linearizable).toBe(true);
    expect(result.violations).toHaveLength(0);
  });

  it('HistoryRecorder.buildCompleted pairs invoke+return correctly', () => {
    const recorder = new HistoryRecorder();
    const now = Date.now();

    // Client 1: put
    recorder.record({
      clientId: 'c1',
      type: 'invoke',
      op: 'put',
      key: 'x',
      value: 'hello',
      ok: false,
      t: now,
    });
    recorder.record({
      clientId: 'c1',
      type: 'return',
      op: 'put',
      key: 'x',
      ok: true,
      t: now + 5,
    });

    // Client 2: get
    recorder.record({
      clientId: 'c2',
      type: 'invoke',
      op: 'get',
      key: 'x',
      ok: false,
      t: now + 10,
    });
    recorder.record({
      clientId: 'c2',
      type: 'return',
      op: 'get',
      key: 'x',
      value: 'hello',
      ok: true,
      t: now + 15,
    });

    // Client 3: delete
    recorder.record({
      clientId: 'c3',
      type: 'invoke',
      op: 'delete',
      key: 'x',
      ok: false,
      t: now + 20,
    });
    recorder.record({
      clientId: 'c3',
      type: 'return',
      op: 'delete',
      key: 'x',
      ok: true,
      t: now + 25,
    });

    const completed = recorder.buildCompleted();
    expect(completed).toHaveLength(3);

    const putOp = completed.find((o) => o.op === 'put');
    expect(putOp).toBeDefined();
    expect(putOp?.clientId).toBe('c1');
    expect(putOp?.writeValue).toBe('hello');
    expect(putOp?.ok).toBe(true);

    const getOp = completed.find((o) => o.op === 'get');
    expect(getOp).toBeDefined();
    expect(getOp?.clientId).toBe('c2');
    expect(getOp?.readValue).toBe('hello');

    const delOp = completed.find((o) => o.op === 'delete');
    expect(delOp).toBeDefined();
    expect(delOp?.clientId).toBe('c3');
  });

  it('failed ops are excluded from the linearizability check', () => {
    // A get with ok:false returning a wrong value should not cause a violation.
    const ops: CompletedOp[] = [
      op({ op: 'put', key: 'baz', writeValue: 'v1', invokeT: 0, returnT: 5 }),
      op({
        op: 'get',
        key: 'baz',
        readValue: 'completely-wrong',
        ok: false,        // failed op — must be excluded
        clientId: 'c2',
        invokeT: 10,
        returnT: 15,
      }),
    ];
    const result = checkLinearizability(ops);
    expect(result.linearizable).toBe(true);
    expect(result.violations).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // Additional edge-case tests
  // ---------------------------------------------------------------------------

  it('get of never-written key returning undefined is linearizable', () => {
    const ops: CompletedOp[] = [
      op({ op: 'get', key: 'never', readValue: undefined, invokeT: 0, returnT: 5 }),
    ];
    const result = checkLinearizability(ops);
    expect(result.linearizable).toBe(true);
    expect(result.violations).toHaveLength(0);
  });

  it('multiple keys are checked independently', () => {
    // key 'a' is fine; key 'b' has a stale-read violation.
    const ops: CompletedOp[] = [
      // key 'a': sequential put then correct get
      op({ op: 'put', key: 'a', writeValue: '1', invokeT: 0, returnT: 5 }),
      op({
        op: 'get',
        key: 'a',
        readValue: '1',
        clientId: 'c2',
        invokeT: 10,
        returnT: 15,
      }),
      // key 'b': two sequential puts then stale get
      op({ op: 'put', key: 'b', writeValue: 'old', invokeT: 0, returnT: 5 }),
      op({
        op: 'put',
        key: 'b',
        writeValue: 'new',
        clientId: 'c2',
        invokeT: 6,
        returnT: 10,
      }),
      op({
        op: 'get',
        key: 'b',
        readValue: 'old',   // stale — violation
        clientId: 'c3',
        invokeT: 15,
        returnT: 20,
      }),
    ];
    const result = checkLinearizability(ops);
    expect(result.linearizable).toBe(false);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toContain("key 'b'");
  });
});
