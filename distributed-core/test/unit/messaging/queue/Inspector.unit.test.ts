/**
 * Unit tests for the queue introspection primitives (T13 / library-expansion-3).
 *
 * Coverage:
 *   - paginatePending: limit clamp, cursor walk, end-of-stream, unknown cursor
 *   - peekPending: hit / miss
 *   - findStuckLeases: nowMs - leasedAtMs >= thresholdMs filter
 *   - summarizeQueue: counts, oldestPendingAgeMs, breakdown stitching
 *   - aggregateFailures: classify, sort by count desc + class asc, sinceMs filter
 *   - redactPage: pass-through when no redactor; applied per-item otherwise
 *   - InMemoryQueueInspector: full surface; redactor flow; clock injection;
 *     listInflight limit
 */

import { wrap, type Envelope } from '../../../../src/messaging/envelope/Envelope';
import {
  paginatePending,
  peekPending,
  findStuckLeases,
  summarizeQueue,
  aggregateFailures,
  redactPage,
  InMemoryQueueInspector,
  type LeaseLike,
  type DLQEntryLike,
  type QueueInspector,
} from '../../../../src/messaging/queue';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface JobBody {
  jobId: string;
  payload?: string;
}

function makeEnv(id: string, enqueuedAtMs: number, body: Partial<JobBody> = {}): Envelope<JobBody> {
  // Hand-build to bypass the ULID generator and pin deterministic ids.
  return {
    id,
    body: { jobId: id, ...body },
    attributes: {},
    enqueuedAtMs,
    attemptCount: 0,
  };
}

function makeLease(id: string, leasedAtMs: number, leaseExpiresAtMs: number): LeaseLike<JobBody> {
  return {
    envelope: makeEnv(id, leasedAtMs),
    workerId: `w-${id}`,
    leasedAtMs,
    leaseExpiresAtMs,
  };
}

function makeDlq(id: string, lastError: string, failedAtMs: number, totalAttempts = 3): DLQEntryLike<JobBody> {
  return {
    envelope: makeEnv(id, failedAtMs - 1_000),
    lastError,
    failedAtMs,
    totalAttempts,
  };
}

// ---------------------------------------------------------------------------
// paginatePending
// ---------------------------------------------------------------------------

describe('paginatePending (T13)', () => {
  const pending = [
    makeEnv('a', 100),
    makeEnv('b', 200),
    makeEnv('c', 300),
    makeEnv('d', 400),
    makeEnv('e', 500),
  ];

  it('returns the first page with a cursor when more remain', () => {
    const page = paginatePending(pending, { limit: 2 });
    expect(page.items.map((e) => e.id)).toEqual(['a', 'b']);
    expect(page.nextCursor).toBe('b');
  });

  it('walks pages via cursor', () => {
    const p1 = paginatePending(pending, { limit: 2 });
    const p2 = paginatePending(pending, { limit: 2, cursor: p1.nextCursor! });
    const p3 = paginatePending(pending, { limit: 2, cursor: p2.nextCursor! });
    expect(p2.items.map((e) => e.id)).toEqual(['c', 'd']);
    expect(p2.nextCursor).toBe('d');
    expect(p3.items.map((e) => e.id)).toEqual(['e']);
    expect(p3.nextCursor).toBeNull();
  });

  it('null nextCursor on the final page', () => {
    const page = paginatePending(pending, { limit: 5 });
    expect(page.items).toHaveLength(5);
    expect(page.nextCursor).toBeNull();
  });

  it('null nextCursor when pending is empty', () => {
    const page = paginatePending([], {});
    expect(page.items).toEqual([]);
    expect(page.nextCursor).toBeNull();
  });

  it('returns empty page for an unknown cursor', () => {
    const page = paginatePending(pending, { cursor: 'unknown' });
    expect(page.items).toEqual([]);
    expect(page.nextCursor).toBeNull();
  });

  it('limit=0 yields empty page with null nextCursor', () => {
    const page = paginatePending(pending, { limit: 0 });
    expect(page.items).toEqual([]);
    expect(page.nextCursor).toBeNull();
  });

  it('clamps negative limit to 0', () => {
    const page = paginatePending(pending, { limit: -5 });
    expect(page.items).toEqual([]);
    expect(page.nextCursor).toBeNull();
  });

  it('default limit is 50', () => {
    const big: Envelope<JobBody>[] = [];
    for (let i = 0; i < 75; i++) big.push(makeEnv(`m-${i}`, i));
    const page = paginatePending(big);
    expect(page.items).toHaveLength(50);
    expect(page.nextCursor).toBe('m-49');
  });
});

// ---------------------------------------------------------------------------
// peekPending
// ---------------------------------------------------------------------------

describe('peekPending (T13)', () => {
  it('returns the matching entry', () => {
    const pending = [makeEnv('a', 1), makeEnv('b', 2), makeEnv('c', 3)];
    expect(peekPending(pending, 'b')?.id).toBe('b');
  });

  it('returns null on miss', () => {
    expect(peekPending([makeEnv('a', 1)], 'b')).toBeNull();
  });

  it('returns null on empty array', () => {
    expect(peekPending([], 'a')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// findStuckLeases
// ---------------------------------------------------------------------------

describe('findStuckLeases (T13)', () => {
  it('selects leases held >= thresholdMs', () => {
    const leases = [
      makeLease('a', 1_000, 2_000),  // age 5_000 — stuck (>= 4_000)
      makeLease('b', 4_000, 5_000),  // age 2_000 — not stuck
      makeLease('c', 2_000, 3_000),  // age 4_000 — stuck (>= 4_000)
    ];
    const stuck = findStuckLeases(leases, { thresholdMs: 4_000, nowMs: 6_000 });
    expect(stuck.map((l) => l.envelope.id).sort()).toEqual(['a', 'c']);
  });

  it('thresholdMs is inclusive at the boundary', () => {
    const leases = [makeLease('a', 1_000, 2_000)];
    const stuck = findStuckLeases(leases, { thresholdMs: 5_000, nowMs: 6_000 });
    expect(stuck).toHaveLength(1);
  });

  it('returns empty when no leases meet threshold', () => {
    const leases = [makeLease('a', 9_900, 10_000)];
    expect(findStuckLeases(leases, { thresholdMs: 1_000, nowMs: 10_000 })).toHaveLength(0);
  });

  it('does NOT use leaseExpiresAtMs', () => {
    // Past expiration but not stuck (held only 100ms).
    const leases = [makeLease('a', 9_900, 9_950)];
    expect(findStuckLeases(leases, { thresholdMs: 1_000, nowMs: 10_000 })).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// aggregateFailures
// ---------------------------------------------------------------------------

describe('aggregateFailures (T13)', () => {
  it('classifies by leading "Name:" segment', () => {
    const dlq = [
      makeDlq('1', 'TimeoutError: 30s elapsed', 1_000),
      makeDlq('2', 'TimeoutError: handler stalled', 2_000),
      makeDlq('3', 'ValidationError: bad payload', 3_000),
    ];
    const summary = aggregateFailures(dlq);
    expect(summary.total).toBe(3);
    expect(summary.breakdown).toHaveLength(2);
    const timeout = summary.breakdown.find((r) => r.errorClass === 'TimeoutError');
    expect(timeout?.count).toBe(2);
    expect(timeout?.lastSeenMs).toBe(2_000);
  });

  it('falls back to bounded raw message when no colon segment', () => {
    const dlq = [makeDlq('1', 'ECONNREFUSED 127.0.0.1', 1_000)];
    const summary = aggregateFailures(dlq);
    expect(summary.breakdown[0].errorClass).toBe('ECONNREFUSED 127.0.0.1');
  });

  it('truncates very long error strings to 80 chars', () => {
    const long = 'X'.repeat(200);
    const dlq = [makeDlq('1', long, 1_000)];
    const summary = aggregateFailures(dlq);
    expect(summary.breakdown[0].errorClass).toHaveLength(80);
  });

  it('sorts by count desc then errorClass asc', () => {
    const dlq = [
      makeDlq('1', 'B: x', 1),
      makeDlq('2', 'A: x', 2),
      makeDlq('3', 'B: y', 3),
      makeDlq('4', 'C: x', 4),
      makeDlq('5', 'A: y', 5),
      makeDlq('6', 'A: z', 6),
    ];
    const summary = aggregateFailures(dlq);
    expect(summary.breakdown.map((r) => r.errorClass)).toEqual(['A', 'B', 'C']);
    expect(summary.breakdown.map((r) => r.count)).toEqual([3, 2, 1]);
  });

  it('honors sinceMs filter (inclusive)', () => {
    const dlq = [
      makeDlq('1', 'X: 1', 1_000),
      makeDlq('2', 'X: 2', 5_000),
      makeDlq('3', 'X: 3', 10_000),
    ];
    const summary = aggregateFailures(dlq, { sinceMs: 5_000 });
    expect(summary.total).toBe(2);
    expect(summary.windowSinceMs).toBe(5_000);
  });

  it('windowSinceMs is null when no filter supplied', () => {
    const summary = aggregateFailures([makeDlq('1', 'X: 1', 1)]);
    expect(summary.windowSinceMs).toBeNull();
  });

  it('handles empty DLQ', () => {
    const summary = aggregateFailures([]);
    expect(summary.total).toBe(0);
    expect(summary.breakdown).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// summarizeQueue
// ---------------------------------------------------------------------------

describe('summarizeQueue (T13)', () => {
  it('rolls up counts, oldestPendingAgeMs, and breakdown', () => {
    const pending = [makeEnv('p1', 1_000), makeEnv('p2', 500), makeEnv('p3', 2_000)];
    const inflight = [makeLease('i1', 1_500, 2_500)];
    const dlq = [
      makeDlq('d1', 'X: a', 100),
      makeDlq('d2', 'X: b', 200),
      makeDlq('d3', 'Y: a', 300),
    ];
    const summary = summarizeQueue({ pending, inflight, dlq, nowMs: 3_000 });
    expect(summary.pending).toBe(3);
    expect(summary.inflight).toBe(1);
    expect(summary.failed).toBe(3);
    expect(summary.oldestPendingAgeMs).toBe(2_500); // 3000 - 500
    expect(summary.failureBreakdown.map((r) => r.errorClass)).toEqual(['X', 'Y']);
  });

  it('oldestPendingAgeMs is null when pending empty', () => {
    const summary = summarizeQueue({ pending: [], inflight: [], dlq: [], nowMs: 1_000 });
    expect(summary.oldestPendingAgeMs).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// redactPage
// ---------------------------------------------------------------------------

describe('redactPage (T13)', () => {
  it('returns the original page when no redactor is supplied', () => {
    const page = paginatePending([makeEnv('a', 1)]);
    expect(redactPage(page)).toBe(page);
  });

  it('applies the redactor to every item', () => {
    const page = paginatePending([
      makeEnv('a', 1, { payload: 'secret' }),
      makeEnv('b', 2, { payload: 'top-secret' }),
    ]);
    const redacted = redactPage(page, (env) => ({
      ...env,
      body: { ...env.body, payload: '<redacted>' },
    }));
    expect(redacted.items.map((e) => e.body.payload)).toEqual(['<redacted>', '<redacted>']);
    expect(redacted.nextCursor).toBe(page.nextCursor);
  });
});

// ---------------------------------------------------------------------------
// InMemoryQueueInspector
// ---------------------------------------------------------------------------

describe('InMemoryQueueInspector (T13)', () => {
  function makeInspector(state?: {
    pending?: ReadonlyArray<Envelope<JobBody>>;
    inflight?: ReadonlyArray<LeaseLike<JobBody>>;
    dlq?: ReadonlyArray<DLQEntryLike<JobBody>>;
    now?: () => number;
    redactor?: (env: Envelope<JobBody>) => Envelope<JobBody>;
  }) {
    return new InMemoryQueueInspector<JobBody>({
      pending: () => state?.pending ?? [],
      inflight: () => state?.inflight ?? [],
      dlq: () => state?.dlq ?? [],
      now: state?.now,
      redactor: state?.redactor,
    });
  }

  it('listPending walks pages', async () => {
    const pending = [
      makeEnv('a', 1),
      makeEnv('b', 2),
      makeEnv('c', 3),
      makeEnv('d', 4),
    ];
    const insp = makeInspector({ pending });
    const p1 = await insp.listPending({ limit: 2 });
    expect(p1.items.map((e) => e.id)).toEqual(['a', 'b']);
    const p2 = await insp.listPending({ limit: 2, cursor: p1.nextCursor! });
    expect(p2.items.map((e) => e.id)).toEqual(['c', 'd']);
    expect(p2.nextCursor).toBeNull();
  });

  it('listPending applies redactor', async () => {
    const pending = [makeEnv('a', 1, { payload: 'secret' })];
    const insp = makeInspector({
      pending,
      redactor: (e) => ({ ...e, body: { ...e.body, payload: '***' } }),
    });
    const page = await insp.listPending();
    expect(page.items[0].body.payload).toBe('***');
  });

  it('peekPending hits and misses', async () => {
    const insp = makeInspector({ pending: [makeEnv('a', 1)] });
    expect((await insp.peekPending('a'))?.id).toBe('a');
    expect(await insp.peekPending('zzz')).toBeNull();
  });

  it('peekPending applies redactor on hit', async () => {
    const insp = makeInspector({
      pending: [makeEnv('a', 1, { payload: 'secret' })],
      redactor: (e) => ({ ...e, body: { ...e.body, payload: '***' } }),
    });
    expect((await insp.peekPending('a'))?.body.payload).toBe('***');
  });

  it('listInflight applies limit', async () => {
    const inflight = [
      makeLease('i1', 100, 200),
      makeLease('i2', 110, 210),
      makeLease('i3', 120, 220),
    ];
    const insp = makeInspector({ inflight });
    expect((await insp.listInflight({ limit: 2 }))).toHaveLength(2);
    expect((await insp.listInflight({ limit: 0 }))).toHaveLength(0);
    expect((await insp.listInflight())).toHaveLength(3);
  });

  it('stuckLeases uses the injected clock', async () => {
    const inflight = [
      makeLease('i1', 1_000, 2_000),
      makeLease('i2', 5_000, 6_000),
    ];
    const insp = makeInspector({ inflight, now: () => 7_000 });
    const stuck = await insp.stuckLeases({ thresholdMs: 5_000 });
    expect(stuck.map((l) => l.envelope.id)).toEqual(['i1']);
  });

  it('summary stitches pending/inflight/dlq', async () => {
    const insp = makeInspector({
      pending: [makeEnv('p1', 1_000)],
      inflight: [makeLease('i1', 500, 1_500)],
      dlq: [makeDlq('d1', 'X: a', 200)],
      now: () => 5_000,
    });
    const summary = await insp.summary();
    expect(summary.pending).toBe(1);
    expect(summary.inflight).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.oldestPendingAgeMs).toBe(4_000);
    expect(summary.failureBreakdown[0].errorClass).toBe('X');
  });

  it('failureSummary supports sinceMs', async () => {
    const insp = makeInspector({
      dlq: [makeDlq('d1', 'X: a', 1_000), makeDlq('d2', 'X: b', 5_000)],
    });
    const all = await insp.failureSummary();
    expect(all.total).toBe(2);
    const recent = await insp.failureSummary({ sinceMs: 3_000 });
    expect(recent.total).toBe(1);
    expect(recent.windowSinceMs).toBe(3_000);
  });

  it('reads providers fresh on every call', async () => {
    let pending = [makeEnv('a', 1)];
    const insp = new InMemoryQueueInspector<JobBody>({
      pending: () => pending,
      inflight: () => [],
      dlq: () => [],
    });
    expect((await insp.listPending()).items).toHaveLength(1);
    pending = [...pending, makeEnv('b', 2)];
    expect((await insp.listPending()).items).toHaveLength(2);
  });

  it('typecheck: implements QueueInspector<T>', () => {
    const insp: QueueInspector<JobBody> = makeInspector();
    expect(insp).toBeDefined();
  });
});
