import { describe, expect, test } from '@jest/globals';
import { RateTracker } from '../../../src/monitoring/metrics/RateTracker';

describe('RateTracker', () => {
  test('rate() is 0 with no records', () => {
    const r = new RateTracker();
    expect(r.rate()).toBe(0);
  });

  test('records distribute over the window — steady rate', () => {
    const r = new RateTracker(60);
    for (let i = 0; i < 60; i++) r.record();
    // 60 events in 1 instant → averaged over 60s ≈ 1.0 req/s
    expect(r.rate()).toBeCloseTo(1, 5);
  });

  test('rate() reflects only events recorded within the window', () => {
    const r = new RateTracker(60);
    r.record();
    r.record();
    r.record();
    // 3 events / 60s = 0.05
    expect(r.rate()).toBeCloseTo(0.05, 5);
  });

  test('reset() clears all buckets', () => {
    const r = new RateTracker(10);
    for (let i = 0; i < 100; i++) r.record();
    expect(r.rate()).toBeGreaterThan(0);
    r.reset();
    expect(r.rate()).toBe(0);
  });

  test('respects custom windowSeconds', () => {
    const r = new RateTracker(10);
    for (let i = 0; i < 10; i++) r.record();
    // 10 events in instant / 10s window = 1 req/s
    expect(r.rate()).toBeCloseTo(1, 5);
  });

  test('non-integer windowSeconds is floored', () => {
    const r = new RateTracker(5.7);
    for (let i = 0; i < 5; i++) r.record();
    expect(r.rate()).toBeCloseTo(1, 5); // floored to 5
  });

  test('rejects non-positive or non-finite windowSeconds', () => {
    expect(() => new RateTracker(0)).toThrow();
    expect(() => new RateTracker(-1)).toThrow();
    expect(() => new RateTracker(Number.POSITIVE_INFINITY)).toThrow();
    expect(() => new RateTracker(Number.NaN)).toThrow();
  });

  test('aged-out buckets are excluded by rate()', () => {
    const r = new RateTracker(2);
    // Stamp slot 0 with an old timestamp the lazy reset will catch.
    (r as unknown as { buckets: number[]; bucketTs: number[] }).buckets[0] = 100;
    (r as unknown as { buckets: number[]; bucketTs: number[] }).bucketTs[0] = 0; // very old
    // No records into slot 1; rate() should not count the stale bucket.
    expect(r.rate()).toBe(0);
  });
});
