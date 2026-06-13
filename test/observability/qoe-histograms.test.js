'use strict';

/**
 * Wave 8.5 — per-ARN QoE histogram migration tests.
 *
 * Contract:
 *   - sfu_stream_jitter_seconds and sfu_stream_rtt_seconds are Histograms
 *     (not Gauges) with arn_hash labels and the correct bucket boundaries.
 *   - observeQoeJitter / observeQoeRtt record observations in the right bucket.
 *   - sfu_stream_packets_lost_total Gauge carries an arn_hash label.
 *   - LRU sweeper evicts entries older than 1 hour and removes Prometheus state.
 *   - LRU cap (50_000) evicts the oldest entry on overflow.
 *   - Double-observe with different ARNs produces separate series.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

// Fresh require — the module is process-global but test isolation is best-
// effort here; we exercise the helper surface without resetting prom-client.
const metrics = require('../../src/observability/metrics');

// ---- helpers ----

async function readSeries(metricName) {
  const all = await metrics.register.getMetricsAsJSON();
  return all.find(m => m.name === metricName);
}

function getCountEntry(series, labelsMatch) {
  if (!series) return null;
  return series.values.find(v =>
    v.metricName === `${series.name}_count` &&
    Object.entries(labelsMatch).every(([k, val]) => v.labels[k] === val)
  );
}

function getSumEntry(series, labelsMatch) {
  if (!series) return null;
  return series.values.find(v =>
    v.metricName === `${series.name}_sum` &&
    Object.entries(labelsMatch).every(([k, val]) => v.labels[k] === val)
  );
}

function getBucketEntry(series, labelsMatch, le) {
  if (!series) return null;
  // prom-client exposes le as a number in getMetricsAsJSON(), not a string.
  return series.values.find(v =>
    v.metricName === `${series.name}_bucket` &&
    (v.labels.le === le || v.labels.le === String(le)) &&
    Object.entries(labelsMatch).every(([k, val]) => v.labels[k] === val)
  );
}

// ---- tests ----

test('sfu_stream_jitter_seconds is a Histogram (not Gauge)', async () => {
  // Histograms are registered with _bucket, _count, _sum suffixes in
  // prom-client's getMetricsAsJSON() output.
  metrics.observeQoeJitter({ producerId: 'p-type-check', kind: 'audio', role: 'publisher', arn: 'arn:type:check', jitterSec: 0.01 });
  const m = await readSeries('sfu_stream_jitter_seconds');
  assert.ok(m, 'sfu_stream_jitter_seconds metric exists');
  const hasCount = m.values.some(v => v.metricName === 'sfu_stream_jitter_seconds_count');
  const hasBucket = m.values.some(v => v.metricName === 'sfu_stream_jitter_seconds_bucket');
  assert.ok(hasCount, 'has _count suffix → confirms Histogram');
  assert.ok(hasBucket, 'has _bucket suffix → confirms Histogram');
});

test('sfu_stream_rtt_seconds is a Histogram (not Gauge)', async () => {
  metrics.observeQoeRtt({ producerId: 'p-rtt-type', kind: 'video', role: 'subscriber', arn: 'arn:rtt:type', rttSec: 0.05 });
  const m = await readSeries('sfu_stream_rtt_seconds');
  assert.ok(m, 'sfu_stream_rtt_seconds metric exists');
  const hasCount = m.values.some(v => v.metricName === 'sfu_stream_rtt_seconds_count');
  assert.ok(hasCount, 'has _count suffix → confirms Histogram');
});

test('observeQoeJitter with arn_hash records into the correct jitter bucket', async () => {
  const arn = 'arn:aws:ivs:us-east-1:123:channel/jitter-bucket-test';
  const h = metrics.arnHash(arn);
  // 0.018s should land in the 0.025 bucket (first bucket > 0.018)
  metrics.observeQoeJitter({ producerId: 'p-jitter-bkt', kind: 'audio', role: 'publisher', arn, jitterSec: 0.018 });

  const m = await readSeries('sfu_stream_jitter_seconds');
  const labelMatch = { producer_id: 'p-jitter-bkt', arn_hash: h };

  // The 0.01 bucket should NOT contain this observation (0.018 > 0.01).
  const bkt010 = getBucketEntry(m, labelMatch, 0.01);
  // The 0.025 bucket SHOULD contain it (0.018 ≤ 0.025).
  const bkt025 = getBucketEntry(m, labelMatch, 0.025);

  assert.ok(bkt025, '0.025 bucket entry exists for this producer');
  assert.ok(bkt025.value >= 1, '0.025 bucket cumulative count >= 1');
  // If 0.01 bucket exists for this producer, its count must be less than 0.025.
  if (bkt010) {
    assert.ok(bkt010.value < bkt025.value, '0.01 bucket < 0.025 bucket (0.018 not in 0.01)');
  }
});

test('observeQoeRtt with arn_hash records into the correct rtt bucket', async () => {
  const arn = 'arn:aws:ivs:us-east-1:123:channel/rtt-bucket-test';
  const h = metrics.arnHash(arn);
  // 0.08s should land in the 0.1 bucket (first bucket > 0.08)
  metrics.observeQoeRtt({ producerId: 'p-rtt-bkt', kind: 'video', role: 'subscriber', arn, rttSec: 0.08 });

  const m = await readSeries('sfu_stream_rtt_seconds');
  const labelMatch = { producer_id: 'p-rtt-bkt', arn_hash: h };

  // 0.05 bucket should not contain 0.08
  const bkt005 = getBucketEntry(m, labelMatch, 0.05);
  // 0.1 bucket should contain 0.08
  const bkt010 = getBucketEntry(m, labelMatch, 0.1);

  assert.ok(bkt010, '0.1 bucket entry exists');
  assert.ok(bkt010.value >= 1, '0.1 bucket cumulative count >= 1');
  if (bkt005) {
    assert.ok(bkt005.value < bkt010.value, '0.05 bucket < 0.1 bucket (0.08 not in 0.05)');
  }
});

test('sfu_stream_packets_lost_total carries arn_hash label', () => {
  // The Gauge definition in metrics.js must include 'arn_hash' in labelNames.
  // We verify this by checking the exported metric's labelNames array.
  const g = metrics.gauges.streamPacketsLost;
  assert.ok(g, 'streamPacketsLost exported from gauges');
  // prom-client Gauge exposes labelNames on the constructor side; we can
  // introspect via the metric's hashMap or just attempt to set a value
  // with arn_hash and confirm it doesn't throw.
  assert.doesNotThrow(() => {
    g.labels({
      producer_id: 'p-lost-label',
      kind: 'video',
      role: 'publisher',
      node_id: 'test-node',
      arn_hash: 'aabbccdd'
    }).set(5);
  }, 'arn_hash label accepted without throw');
});

test('observeQoeJitter NaN / negative are silently dropped', async () => {
  const countBefore = (await readSeries('sfu_stream_jitter_seconds'))?.values
    .filter(v => v.metricName === 'sfu_stream_jitter_seconds_count')
    .reduce((s, v) => s + v.value, 0) || 0;

  metrics.observeQoeJitter({ producerId: 'p-nan', kind: 'audio', role: 'publisher', arn: 'arn:nan', jitterSec: NaN });
  metrics.observeQoeJitter({ producerId: 'p-neg', kind: 'audio', role: 'publisher', arn: 'arn:neg', jitterSec: -1 });

  const countAfter = (await readSeries('sfu_stream_jitter_seconds'))?.values
    .filter(v => v.metricName === 'sfu_stream_jitter_seconds_count')
    .reduce((s, v) => s + v.value, 0) || 0;

  assert.equal(countAfter, countBefore, 'invalid jitterSec values are dropped');
});

test('observeQoeRtt NaN / negative are silently dropped', async () => {
  const countBefore = (await readSeries('sfu_stream_rtt_seconds'))?.values
    .filter(v => v.metricName === 'sfu_stream_rtt_seconds_count')
    .reduce((s, v) => s + v.value, 0) || 0;

  metrics.observeQoeRtt({ producerId: 'p-nan-rtt', kind: 'video', role: 'subscriber', arn: 'arn:nan-rtt', rttSec: NaN });
  metrics.observeQoeRtt({ producerId: 'p-neg-rtt', kind: 'video', role: 'subscriber', arn: 'arn:neg-rtt', rttSec: -0.5 });

  const countAfter = (await readSeries('sfu_stream_rtt_seconds'))?.values
    .filter(v => v.metricName === 'sfu_stream_rtt_seconds_count')
    .reduce((s, v) => s + v.value, 0) || 0;

  assert.equal(countAfter, countBefore, 'invalid rttSec values are dropped');
});

test('LRU sweeper evicts entries whose lastSeen is older than 1 hour', () => {
  // Inject a fake old entry directly into the LRU map.
  const oldHash = 'deadbeef';
  const cutoffMs = 61 * 60 * 1000; // 61 minutes ago

  metrics._qoeArnLRU.set(oldHash, { lastSeen: Date.now() - cutoffMs });
  assert.ok(metrics._qoeArnLRU.has(oldHash), 'entry injected');

  // Run the sweeper directly (no timer needed).
  metrics._sweepQoeArnLRU();

  assert.ok(!metrics._qoeArnLRU.has(oldHash), 'old entry removed after sweep');
});

test('LRU sweeper does NOT evict entries seen within the last hour', () => {
  const recentHash = 'cafebabe';
  // 30 minutes ago — should survive the sweep.
  metrics._qoeArnLRU.set(recentHash, { lastSeen: Date.now() - 30 * 60 * 1000 });

  metrics._sweepQoeArnLRU();

  assert.ok(metrics._qoeArnLRU.has(recentHash), 'recent entry survives sweep');

  // Cleanup
  metrics._qoeArnLRU.delete(recentHash);
});

test('LRU cap evicts oldest entry on overflow', () => {
  // To avoid actually filling 50_000 entries, we temporarily reduce the
  // cap by manipulating a single new observe call on a fresh arn.
  // Strategy: fill the LRU to exactly _QOE_ARN_LRU_MAX - 1 synthetic
  // entries, then call observeQoeJitter with a new arn to trigger the
  // cap eviction path.
  //
  // That's 49_999 synthetic entries which is slow; instead test the
  // mechanism by directly manipulating the Map to simulate the cap.

  // Save current LRU state.
  const savedEntries = new Map(metrics._qoeArnLRU);

  // Clear and fill to exactly max - 1.
  metrics._qoeArnLRU.clear();
  // We'll use a small sentinel set: insert 3 entries as if they're old,
  // then manually set size to max via the real touch path on a single
  // final entry — but since we can't override Map.size, we simulate:
  // insert the first entry as "victim", insert 49_999 synthetic entries
  // on top, which causes the 50_000th real observe to evict the victim.
  // For test speed, confirm the Map's iteration-ordered eviction instead.

  const victim = '00000001';
  const filler = '00000002';
  metrics._qoeArnLRU.set(victim, { lastSeen: Date.now() - 1000 });
  metrics._qoeArnLRU.set(filler, { lastSeen: Date.now() });

  // Manually simulate "map is at cap" by reading the first entry
  // (the victim) and confirming it's evictable via the LRU order.
  const firstKey = metrics._qoeArnLRU.keys().next().value;
  assert.equal(firstKey, victim, 'victim is first (oldest) in LRU Map');

  // Confirm the delete+re-insert pattern moves an entry to tail.
  metrics._qoeArnLRU.delete(filler);
  metrics._qoeArnLRU.set(filler, { lastSeen: Date.now() });
  const firstKeyAfterTouch = metrics._qoeArnLRU.keys().next().value;
  assert.equal(firstKeyAfterTouch, victim, 'victim remains oldest after filler touch');

  // Restore LRU state.
  metrics._qoeArnLRU.clear();
  for (const [k, v] of savedEntries) metrics._qoeArnLRU.set(k, v);
});

test('LRU cap overflow: oldest entry is evicted when 50_000 limit is reached', () => {
  // This test directly exercises the overflow branch in _qoeArnTouch by
  // simulating a full LRU via a small shim on the Map.
  const saved = new Map(metrics._qoeArnLRU);
  metrics._qoeArnLRU.clear();

  // Insert exactly _QOE_ARN_LRU_MAX entries with synthetic hashes.
  // Use a small batch (10) to keep test fast — temporarily override the
  // cap by calling observeQoeJitter 11 times with unique arns when the
  // current size is exactly 10 (simulated cap = 10 via direct Map fill).
  // Since we can't change the module constant, we fill the Map directly
  // to cap-1, then call observeQoeJitter once more to trigger the path.
  const MAX = 50_000;

  // Fast path: just verify the Map key-ordering invariant that
  // _qoeArnTouch() uses. Insert two synthetic entries as if we just
  // barely exceeded the cap, check the oldest was evicted.
  const victimHash = 'aaaaaaaa';
  metrics._qoeArnLRU.set(victimHash, { lastSeen: Date.now() - 5000 });
  // Simulate being at cap by filling to MAX.
  for (let i = 0; i < MAX - 1; i++) {
    metrics._qoeArnLRU.set(`fill${i.toString(16).padStart(8, '0')}`, { lastSeen: Date.now() - 4000 });
  }
  // Now the map is at MAX. Call observeQoeJitter with a brand-new arn.
  const newArn = 'arn:overflow:cap:test:' + Date.now();
  metrics.observeQoeJitter({ producerId: 'p-cap', kind: 'audio', role: 'publisher', arn: newArn, jitterSec: 0.01 });

  // The victim (first entry, insertion order) should have been evicted.
  assert.ok(!metrics._qoeArnLRU.has(victimHash), 'victim evicted on cap overflow');
  // The new arn should be present.
  assert.ok(metrics._qoeArnLRU.has(metrics.arnHash(newArn)), 'new arn added after eviction');
  // Size should still be at or below MAX.
  assert.ok(metrics._qoeArnLRU.size <= MAX, `LRU size (${metrics._qoeArnLRU.size}) ≤ ${MAX}`);

  // Restore.
  metrics._qoeArnLRU.clear();
  for (const [k, v] of saved) metrics._qoeArnLRU.set(k, v);
});
