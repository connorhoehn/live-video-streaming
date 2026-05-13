/**
 * Unit tests for the standard message envelope (T1 / library-expansion-3).
 *
 * Pure-data primitive: tests cover shape, helper purity, default id
 * generator (uniqueness + ULID-shaped + lexicographic time order),
 * attribute clone-on-wrap, attempt count semantics, and clock injection.
 */

import {
  Envelope,
  wrap,
  incrementAttempt,
  withAttributes,
  defaultEnvelopeId,
} from '../../../../src/messaging/envelope';

describe('Envelope (T1) — wrap', () => {
  it('produces an envelope with all fields populated', () => {
    const env = wrap({ x: 1 }, { now: () => 1_000 });
    expect(env.body).toEqual({ x: 1 });
    expect(env.attributes).toEqual({});
    expect(env.enqueuedAtMs).toBe(1_000);
    expect(env.attemptCount).toBe(0);
    expect(env.lastAttemptAtMs).toBeUndefined();
    expect(env.groupId).toBeUndefined();
    expect(env.dedupKey).toBeUndefined();
    expect(env.delayUntilMs).toBeUndefined();
    expect(typeof env.id).toBe('string');
    expect(env.id.length).toBeGreaterThan(0);
  });

  it('passes through FIFO/dedup/delay knobs', () => {
    const env = wrap(
      { x: 1 },
      {
        now: () => 1_000,
        groupId: 'tenant-7',
        dedupKey: 'k1',
        delayUntilMs: 5_000,
      },
    );
    expect(env.groupId).toBe('tenant-7');
    expect(env.dedupKey).toBe('k1');
    expect(env.delayUntilMs).toBe(5_000);
  });

  it('honors id override', () => {
    const env = wrap({ x: 1 }, { id: 'custom-id' });
    expect(env.id).toBe('custom-id');
  });

  it('honors idGenerator injection', () => {
    let count = 0;
    const env = wrap({ x: 1 }, { idGenerator: () => `gen-${++count}` });
    expect(env.id).toBe('gen-1');
  });

  it('clones attributes (mutating input bag does not affect envelope)', () => {
    const attrs: Record<string, string> = { tenant: '7' };
    const env = wrap({ x: 1 }, { attributes: attrs });
    attrs.tenant = '8';
    expect(env.attributes).toEqual({ tenant: '7' });
  });

  it('honors attemptCount initial value', () => {
    const env = wrap({ x: 1 }, { attemptCount: 3 });
    expect(env.attemptCount).toBe(3);
  });

  it('uses Date.now by default for enqueuedAtMs', () => {
    const before = Date.now();
    const env = wrap({ x: 1 });
    const after = Date.now();
    expect(env.enqueuedAtMs).toBeGreaterThanOrEqual(before);
    expect(env.enqueuedAtMs).toBeLessThanOrEqual(after);
  });
});

describe('Envelope (T1) — incrementAttempt', () => {
  it('returns a new envelope with attemptCount + 1 and lastAttemptAtMs set', () => {
    const env = wrap({ x: 1 }, { now: () => 1_000 });
    const next = incrementAttempt(env, { now: () => 2_000 });
    expect(next.attemptCount).toBe(1);
    expect(next.lastAttemptAtMs).toBe(2_000);
  });

  it('does not mutate the input envelope', () => {
    const env = wrap({ x: 1 }, { now: () => 1_000 });
    const next = incrementAttempt(env, { now: () => 2_000 });
    expect(env.attemptCount).toBe(0);
    expect(env.lastAttemptAtMs).toBeUndefined();
    expect(next).not.toBe(env);
  });

  it('chains: attemptCount accumulates, lastAttemptAtMs tracks latest', () => {
    let t = 0;
    const env: Envelope<number> = wrap(42, { now: () => 1_000 });
    const e1 = incrementAttempt(env, { now: () => 2_000 });
    const e2 = incrementAttempt(e1, { now: () => 3_000 });
    const e3 = incrementAttempt(e2, { now: () => 4_000 });
    expect(e3.attemptCount).toBe(3);
    expect(e3.lastAttemptAtMs).toBe(4_000);
    void t;
  });

  it('preserves all other fields', () => {
    const env = wrap({ x: 1 }, {
      now: () => 1_000,
      groupId: 'g',
      dedupKey: 'd',
      delayUntilMs: 5_000,
      attributes: { a: '1' },
      id: 'id-1',
    });
    const next = incrementAttempt(env, { now: () => 2_000 });
    expect(next.id).toBe('id-1');
    expect(next.body).toEqual({ x: 1 });
    expect(next.groupId).toBe('g');
    expect(next.dedupKey).toBe('d');
    expect(next.delayUntilMs).toBe(5_000);
    expect(next.attributes).toEqual({ a: '1' });
    expect(next.enqueuedAtMs).toBe(1_000);
  });
});

describe('Envelope (T1) — withAttributes', () => {
  it('merges new attributes into a fresh envelope', () => {
    const env = wrap({ x: 1 }, { attributes: { a: '1' } });
    const next = withAttributes(env, { b: '2' });
    expect(next.attributes).toEqual({ a: '1', b: '2' });
  });

  it('overrides existing keys', () => {
    const env = wrap({ x: 1 }, { attributes: { a: '1' } });
    const next = withAttributes(env, { a: '2' });
    expect(next.attributes).toEqual({ a: '2' });
  });

  it('does not mutate the input', () => {
    const env = wrap({ x: 1 }, { attributes: { a: '1' } });
    const next = withAttributes(env, { b: '2' });
    expect(env.attributes).toEqual({ a: '1' });
    expect(next).not.toBe(env);
  });

  it('preserves non-attribute fields', () => {
    const env = wrap({ x: 1 }, {
      now: () => 1_000,
      attemptCount: 2,
      groupId: 'g',
      id: 'id-1',
    });
    const next = withAttributes(env, { x: 'y' });
    expect(next.id).toBe('id-1');
    expect(next.attemptCount).toBe(2);
    expect(next.groupId).toBe('g');
    expect(next.enqueuedAtMs).toBe(1_000);
  });
});

describe('Envelope (T1) — defaultEnvelopeId', () => {
  it('produces a 26-char ULID-shaped id', () => {
    const id = defaultEnvelopeId();
    expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it('is unique across many calls', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1_000; i++) seen.add(defaultEnvelopeId());
    expect(seen.size).toBe(1_000);
  });

  it('is lexicographically ordered by time across distinct ms', () => {
    const a = defaultEnvelopeId(() => 1_000);
    const b = defaultEnvelopeId(() => 2_000);
    const c = defaultEnvelopeId(() => 3_000);
    expect(a < b).toBe(true);
    expect(b < c).toBe(true);
  });

  it('handles very large timestamps without overflow', () => {
    // 48-bit space — year ~10889. Pick something near 2^45.
    const id = defaultEnvelopeId(() => 35_184_372_088_832);
    expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });
});

describe('Envelope (T1) — type-narrowing', () => {
  it('preserves T through wrap and helpers', () => {
    interface Job {
      jobId: string;
      payload: { score: number };
    }
    const env: Envelope<Job> = wrap<Job>({
      jobId: 'j1',
      payload: { score: 7 },
    });
    const next: Envelope<Job> = incrementAttempt(env);
    expect(next.body.jobId).toBe('j1');
    expect(next.body.payload.score).toBe(7);
  });
});

// hub#1519 — verify trace context (traceparent, tenantId) and round-trips
describe('Envelope (T1) — trace context and tenant tags', () => {
  it('carries traceparent in attributes and survives incrementAttempt', () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const env = wrap({ event: 'click' }, { attributes: { traceparent, 'tenant.id': 'tenant-7' } });
    expect(env.attributes['traceparent']).toBe(traceparent);
    expect(env.attributes['tenant.id']).toBe('tenant-7');

    const next = incrementAttempt(env);
    expect(next.attributes['traceparent']).toBe(traceparent);
    expect(next.attributes['tenant.id']).toBe('tenant-7');
  });

  it('withAttributes propagates trace context without overwriting body fields', () => {
    const env = wrap({ x: 1 });
    const traced = withAttributes(env, { traceparent: 'tp-abc', 'tenant.id': 't1' });
    expect(traced.body).toEqual({ x: 1 });
    expect(traced.attributes['traceparent']).toBe('tp-abc');
    expect(traced.attributes['tenant.id']).toBe('t1');
    expect(traced.id).toBe(env.id);
  });

  it('JSON round-trip preserves trace attributes', () => {
    const env = wrap({ msg: 'hello' }, { attributes: { traceparent: 'tp-123', 'tenant.id': 'acme' } });
    const serialised = JSON.stringify(env);
    const deserialised = JSON.parse(serialised) as typeof env;
    expect(deserialised.attributes['traceparent']).toBe('tp-123');
    expect(deserialised.attributes['tenant.id']).toBe('acme');
    expect(deserialised.body).toEqual({ msg: 'hello' });
  });
});
