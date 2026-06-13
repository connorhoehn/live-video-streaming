'use strict';

// Phase 2 H2-A — verify that closedSet adoption in metrics.js is
// behaviour-preserving: known values pass through unchanged and unknown
// values collapse to the same fallback the inline guards used.

const test = require('node:test');
const assert = require('node:assert/strict');

const metrics = require('../../src/observability/metrics');

async function readSeries(metricName) {
  const all = await metrics.register.getMetricsAsJSON();
  return all.find(m => m.name === metricName);
}

// ── observeFirstMedia ──────────────────────────────────────────────────────────
// The closed sets here are _FIRST_MEDIA_KINDS (['audio','video','screen','unknown'])
// and _FIRST_MEDIA_ROLES (['publisher','subscriber','unknown']).
// Unknown inputs must collapse to 'unknown' (pre-existing behaviour).

test('observeFirstMedia: known kind+role lands in sfu_session_first_media_seconds', async () => {
  metrics.observeFirstMedia({ kind: 'screen', role: 'publisher', durationSec: 0.8 });
  const series = await readSeries('sfu_session_first_media_seconds');
  assert.ok(series, 'sfu_session_first_media_seconds metric must exist');
  const bucket = series.values.find(v =>
    v.labels.kind === 'screen' && v.labels.role === 'publisher'
  );
  assert.ok(bucket, 'should have a series for kind=screen role=publisher');
});

test('observeFirstMedia: unknown kind collapses to "unknown" not a novel label', async () => {
  metrics.observeFirstMedia({ kind: 'datachannel', role: 'publisher', durationSec: 0.5 });
  const series = await readSeries('sfu_session_first_media_seconds');
  // No series with kind=datachannel should exist
  const bad = series && series.values.find(v => v.labels.kind === 'datachannel');
  assert.equal(bad, undefined, 'unknown kind must not appear as a label value');
  // The collapsed value IS 'unknown'
  const coerced = series && series.values.find(v =>
    v.labels.kind === 'unknown' && v.labels.role === 'publisher'
  );
  assert.ok(coerced, 'unknown kind must be recorded under kind=unknown');
});

test('observeFirstMedia: unknown role collapses to "unknown" not a novel label', async () => {
  metrics.observeFirstMedia({ kind: 'audio', role: 'mixer', durationSec: 0.3 });
  const series = await readSeries('sfu_session_first_media_seconds');
  const bad = series && series.values.find(v => v.labels.role === 'mixer');
  assert.equal(bad, undefined, 'unknown role must not appear as a label value');
  const coerced = series && series.values.find(v =>
    v.labels.kind === 'audio' && v.labels.role === 'unknown'
  );
  assert.ok(coerced, 'unknown role must be recorded under role=unknown');
});

// ── incEgressBytes ─────────────────────────────────────────────────────────────
// _EGRESS_KINDS = closedSet(['audio','video','screen'], { fallback: 'video' })
// Unknown kind must collapse to 'video', not create a novel label.

test('incEgressBytes: unknown kind collapses to "video" (pre-existing behaviour)', async () => {
  metrics.incEgressBytes({ kind: 'data', bytes: 1024 });
  const series = await readSeries('sfu_egress_bytes_total');
  assert.ok(series, 'sfu_egress_bytes_total metric must exist');
  // No series with kind=data
  const bad = series.values.find(v => v.labels.kind === 'data');
  assert.equal(bad, undefined, 'unknown kind must not appear as a label value');
  // 'video' series must exist (may already exist from other test runs)
  const coerced = series.values.find(v => v.labels.kind === 'video');
  assert.ok(coerced, 'unknown egress kind must be recorded under kind=video');
});

// ── incComposeTotal ────────────────────────────────────────────────────────────
// _COMPOSE_OUTCOMES = closedSet(['ok','failed','skipped','degraded'], { fallback: 'failed' })

test('incComposeTotal: unknown outcome collapses to "failed"', async () => {
  metrics.incComposeTotal('unexpected_outcome');
  const series = await readSeries('lvs_compose_total');
  assert.ok(series, 'lvs_compose_total metric must exist');
  const bad = series.values.find(v => v.labels.outcome === 'unexpected_outcome');
  assert.equal(bad, undefined, 'unknown outcome must not appear as a label value');
  const coerced = series.values.find(v => v.labels.outcome === 'failed');
  assert.ok(coerced, 'unknown compose outcome must fall back to "failed"');
});
