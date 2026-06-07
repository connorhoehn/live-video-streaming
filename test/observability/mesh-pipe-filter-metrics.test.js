'use strict';

// Unit tests for the fan-out filter observability helpers in
// src/observability/metrics.js — incMeshPipeOpen() and
// setPipeOrphanTargets().
//
// Same style as test/observability/first-media-fanout.test.js: node --test,
// plain assert, reads metric state through register.getMetricsAsJSON()
// rather than poking prom-client internals.

const test = require('node:test');
const assert = require('node:assert/strict');

const metrics = require('../../src/observability/metrics');

async function readSeries(metricName) {
  const all = await metrics.register.getMetricsAsJSON();
  return all.find(m => m.name === metricName);
}

function sumReasonCount(series, reason) {
  if (!series) return 0;
  return series.values
    .filter(v => v.labels.reason === reason)
    .reduce((s, v) => s + v.value, 0);
}

function sumLabelDropped(series, metric, label) {
  if (!series) return 0;
  return series.values
    .filter(v => v.labels.metric === metric && v.labels.label === label)
    .reduce((s, v) => s + v.value, 0);
}

function findOrphanTargetsValue(series) {
  if (!series || !series.values || series.values.length === 0) return null;
  // Single gauge labelled only by node_id — pick the one matching the
  // configured node label, fall back to first.
  const nodeId = process.env.NODE_ID || 'unknown';
  const match = series.values.find(v => v.labels.node_id === nodeId);
  return (match || series.values[0]).value;
}

// ---- incMeshPipeOpen -------------------------------------------------------

test('incMeshPipeOpen("viewer_bound") increments sfu_mesh_pipe_open_total{reason=viewer_bound}', async () => {
  const before = await readSeries('sfu_mesh_pipe_open_total');
  const beforeCount = sumReasonCount(before, 'viewer_bound');
  metrics.incMeshPipeOpen('viewer_bound');
  const after = await readSeries('sfu_mesh_pipe_open_total');
  const afterCount = sumReasonCount(after, 'viewer_bound');
  assert.equal(afterCount, beforeCount + 1, 'viewer_bound counter incremented by 1');
});

test('incMeshPipeOpen("fallback_all") increments and is readable via register', async () => {
  const before = await readSeries('sfu_mesh_pipe_open_total');
  const beforeCount = sumReasonCount(before, 'fallback_all');
  metrics.incMeshPipeOpen('fallback_all');
  const after = await readSeries('sfu_mesh_pipe_open_total');
  assert.ok(after, 'counter is registered and read-back via register');
  const afterCount = sumReasonCount(after, 'fallback_all');
  assert.equal(afterCount, beforeCount + 1, 'fallback_all counter incremented by 1');
});

test('incMeshPipeOpen("membership_unknown") increments {reason=membership_unknown}', async () => {
  const before = await readSeries('sfu_mesh_pipe_open_total');
  const beforeCount = sumReasonCount(before, 'membership_unknown');
  metrics.incMeshPipeOpen('membership_unknown');
  const after = await readSeries('sfu_mesh_pipe_open_total');
  const afterCount = sumReasonCount(after, 'membership_unknown');
  assert.equal(afterCount, beforeCount + 1, 'membership_unknown counter incremented by 1');
});

test('incMeshPipeOpen("no_filter") increments {reason=no_filter}', async () => {
  const before = await readSeries('sfu_mesh_pipe_open_total');
  const beforeCount = sumReasonCount(before, 'no_filter');
  metrics.incMeshPipeOpen('no_filter');
  const after = await readSeries('sfu_mesh_pipe_open_total');
  const afterCount = sumReasonCount(after, 'no_filter');
  assert.equal(afterCount, beforeCount + 1, 'no_filter counter incremented by 1');
});

test('incMeshPipeOpen("garbage") collapses to "other" AND bumps sfu_metric_label_dropped_total', async () => {
  const beforeMesh = await readSeries('sfu_mesh_pipe_open_total');
  const beforeOther = sumReasonCount(beforeMesh, 'other');
  const beforeDropped = await readSeries('sfu_metric_label_dropped_total');
  const beforeDroppedCount = sumLabelDropped(beforeDropped, 'mesh_pipe_open', 'reason');

  metrics.incMeshPipeOpen('garbage');

  const afterMesh = await readSeries('sfu_mesh_pipe_open_total');
  const afterOther = sumReasonCount(afterMesh, 'other');
  assert.equal(afterOther, beforeOther + 1, 'unknown reason lands in "other" bucket');

  const afterDropped = await readSeries('sfu_metric_label_dropped_total');
  const afterDroppedCount = sumLabelDropped(afterDropped, 'mesh_pipe_open', 'reason');
  assert.equal(
    afterDroppedCount,
    beforeDroppedCount + 1,
    'label-drop counter bumped with metric=mesh_pipe_open, label=reason'
  );
});

test('incMeshPipeOpen(undefined) does not throw and collapses to "other"', async () => {
  const before = await readSeries('sfu_mesh_pipe_open_total');
  const beforeOther = sumReasonCount(before, 'other');
  assert.doesNotThrow(() => metrics.incMeshPipeOpen(undefined));
  const after = await readSeries('sfu_mesh_pipe_open_total');
  const afterOther = sumReasonCount(after, 'other');
  assert.equal(afterOther, beforeOther + 1, 'undefined reason collapses to "other"');
});

// ---- setPipeOrphanTargets --------------------------------------------------

test('setPipeOrphanTargets(5) sets sfu_pipe_orphan_targets gauge to 5', async () => {
  metrics.setPipeOrphanTargets(5);
  const series = await readSeries('sfu_pipe_orphan_targets');
  assert.ok(series, 'gauge is registered');
  assert.equal(findOrphanTargetsValue(series), 5);
});

test('setPipeOrphanTargets(0) sets gauge to 0 (zero is a valid observation)', async () => {
  // Start with a non-zero value so the assertion proves the set went
  // through rather than being a stale 0 from registration.
  metrics.setPipeOrphanTargets(7);
  metrics.setPipeOrphanTargets(0);
  const series = await readSeries('sfu_pipe_orphan_targets');
  assert.equal(findOrphanTargetsValue(series), 0, 'zero is recorded, not silently dropped');
});

test('setPipeOrphanTargets(-1) does NOT update the gauge (defensive against negatives)', async () => {
  metrics.setPipeOrphanTargets(3);
  metrics.setPipeOrphanTargets(-1);
  const series = await readSeries('sfu_pipe_orphan_targets');
  assert.equal(findOrphanTargetsValue(series), 3, 'gauge unchanged after negative input');
});

test('setPipeOrphanTargets("x") does NOT update the gauge (non-number guard)', async () => {
  metrics.setPipeOrphanTargets(4);
  metrics.setPipeOrphanTargets('x');
  const series = await readSeries('sfu_pipe_orphan_targets');
  assert.equal(findOrphanTargetsValue(series), 4, 'gauge unchanged after non-number input');
});

test('setPipeOrphanTargets(NaN) and setPipeOrphanTargets(Infinity) are no-ops', async () => {
  metrics.setPipeOrphanTargets(9);
  metrics.setPipeOrphanTargets(NaN);
  let series = await readSeries('sfu_pipe_orphan_targets');
  assert.equal(findOrphanTargetsValue(series), 9, 'NaN does not update gauge');

  metrics.setPipeOrphanTargets(Infinity);
  series = await readSeries('sfu_pipe_orphan_targets');
  assert.equal(findOrphanTargetsValue(series), 9, 'Infinity does not update gauge');

  metrics.setPipeOrphanTargets(-Infinity);
  series = await readSeries('sfu_pipe_orphan_targets');
  assert.equal(findOrphanTargetsValue(series), 9, '-Infinity does not update gauge');
});
