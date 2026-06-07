'use strict';

// hub#1236 — unit tests for the first-media SLI + fan-out skew helpers
// in src/observability/metrics.js + src/observability/fanoutSnapshot.js.
//
// These tests exercise the metric-helper surface as a contract: arn_hash
// cardinality, kind/role validation, NaN-safety, gauge clear, and the
// fan-out snapshot math. They don't reach into prom-client's internals
// beyond getMetricsAsJSON() which is the public read API.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const metrics = require('../../src/observability/metrics');
const { computeFanoutSnapshot } = require('../../src/observability/fanoutSnapshot');

async function readSeries(metricName) {
  const all = await metrics.register.getMetricsAsJSON();
  return all.find(m => m.name === metricName);
}

test('arnHash returns first 8 hex of sha256(arn) and caches', () => {
  const arn = 'arn:aws:ivs:us-east-1:111:channel/abc';
  const expected = crypto.createHash('sha256').update(arn).digest('hex').slice(0, 8);
  assert.equal(metrics.arnHash(arn), expected);
  // Cached path returns the same value
  assert.equal(metrics.arnHash(arn), expected);
});

test('arnHash returns "unknown" for null/undefined/non-string', () => {
  assert.equal(metrics.arnHash(null), 'unknown');
  assert.equal(metrics.arnHash(undefined), 'unknown');
  assert.equal(metrics.arnHash(42), 'unknown');
  assert.equal(metrics.arnHash(''), 'unknown');
});

test('arnHash distinct ARNs map to distinct hashes (probabilistic at 8 hex)', () => {
  const a = metrics.arnHash('arn:aws:ivs:us-east-1:111:channel/abc');
  const b = metrics.arnHash('arn:aws:ivs:us-east-1:111:channel/xyz');
  assert.notEqual(a, b);
});

test('observeFirstMedia accepts kind=audio|video|screen and role=publisher|subscriber', async () => {
  metrics.observeFirstMedia({ kind: 'audio',  role: 'publisher',  durationSec: 0.3 });
  metrics.observeFirstMedia({ kind: 'video',  role: 'publisher',  durationSec: 0.5 });
  metrics.observeFirstMedia({ kind: 'screen', role: 'publisher',  durationSec: 1.0 });
  metrics.observeFirstMedia({ kind: 'audio',  role: 'subscriber', durationSec: 0.4 });
  metrics.observeFirstMedia({ kind: 'video',  role: 'subscriber', durationSec: 0.6 });
  metrics.observeFirstMedia({ kind: 'screen', role: 'subscriber', durationSec: 1.2 });
  const m = await readSeries('sfu_session_first_media_seconds');
  assert.ok(m, 'histogram is registered');
  const labelSets = new Set(m.values
    .filter(v => v.metricName === 'sfu_session_first_media_seconds_count')
    .map(v => `${v.labels.kind}|${v.labels.role}`));
  assert.ok(labelSets.has('audio|publisher'));
  assert.ok(labelSets.has('screen|publisher'));
  assert.ok(labelSets.has('screen|subscriber'));
});

test('observeFirstMedia collapses invalid kind/role to "unknown" without throwing', async () => {
  metrics.observeFirstMedia({ kind: 'evil-kind', role: 'evil-role', durationSec: 1.0 });
  const m = await readSeries('sfu_session_first_media_seconds');
  const labelSets = new Set(m.values
    .filter(v => v.metricName === 'sfu_session_first_media_seconds_count')
    .map(v => `${v.labels.kind}|${v.labels.role}`));
  assert.ok(labelSets.has('unknown|unknown'));
});

test('observeFirstMedia ignores non-finite/negative durations (no NaN in histogram)', async () => {
  const before = await readSeries('sfu_session_first_media_seconds');
  const beforeCount = before
    ? before.values.filter(v => v.metricName === 'sfu_session_first_media_seconds_count')
        .reduce((s, v) => s + v.value, 0)
    : 0;
  metrics.observeFirstMedia({ kind: 'audio', role: 'publisher', durationSec: NaN });
  metrics.observeFirstMedia({ kind: 'audio', role: 'publisher', durationSec: -1 });
  metrics.observeFirstMedia({ kind: 'audio', role: 'publisher', durationSec: 'string' });
  metrics.observeFirstMedia({ kind: 'audio', role: 'publisher' });
  const after = await readSeries('sfu_session_first_media_seconds');
  const afterCount = after.values
    .filter(v => v.metricName === 'sfu_session_first_media_seconds_count')
    .reduce((s, v) => s + v.value, 0);
  assert.equal(afterCount, beforeCount, 'invalid durations must not increment the histogram count');
});

test('setFanoutCounts emits expected/actual/skew triple with arn_hash label', async () => {
  const arn = 'arn:test:fanout:ratio';
  metrics.setFanoutCounts(arn, 10, 8);
  const h = metrics.arnHash(arn);
  const exp = await readSeries('sfu_session_fanout_expected_consumers');
  const act = await readSeries('sfu_session_fanout_actual_consumers');
  const skew = await readSeries('sfu_session_consumer_wiring_skew');
  const findValue = (s) => s.values.find(v => v.labels.arn_hash === h);
  assert.equal(findValue(exp).value, 10);
  assert.equal(findValue(act).value, 8);
  assert.equal(findValue(skew).value, 0.8);
});

test('setFanoutCounts defaults skew to 1.0 when expected is 0 (quiet room)', async () => {
  const arn = 'arn:test:fanout:quiet';
  metrics.setFanoutCounts(arn, 0, 0);
  const h = metrics.arnHash(arn);
  const skew = await readSeries('sfu_session_consumer_wiring_skew');
  const v = skew.values.find(x => x.labels.arn_hash === h);
  assert.equal(v.value, 1.0);
});

test('setFanoutCounts clamps negatives to zero', async () => {
  const arn = 'arn:test:fanout:negative';
  metrics.setFanoutCounts(arn, -5, -3);
  const h = metrics.arnHash(arn);
  const exp = await readSeries('sfu_session_fanout_expected_consumers');
  const act = await readSeries('sfu_session_fanout_actual_consumers');
  const v = (s) => s.values.find(x => x.labels.arn_hash === h);
  assert.equal(v(exp).value, 0);
  assert.equal(v(act).value, 0);
});

test('clearFanoutCounts removes the per-arn series so the alert does not latch', async () => {
  const arn = 'arn:test:fanout:clear';
  metrics.setFanoutCounts(arn, 5, 5);
  const h = metrics.arnHash(arn);
  let exp = await readSeries('sfu_session_fanout_expected_consumers');
  assert.ok(exp.values.some(v => v.labels.arn_hash === h), 'pre-clear series exists');
  metrics.clearFanoutCounts(arn);
  exp = await readSeries('sfu_session_fanout_expected_consumers');
  assert.ok(!exp.values.some(v => v.labels.arn_hash === h), 'post-clear series is gone');
});

// ---- computeFanoutSnapshot --------------------------------------------------

function fakeRoom({ participants }) {
  return { participants: new Map(Object.entries(participants)) };
}

test('computeFanoutSnapshot returns zeros for an unknown arn', () => {
  const roomManager = { getRoom: () => null };
  const transportManager = { transports: new Map() };
  const snap = computeFanoutSnapshot({ roomManager, transportManager, arn: 'missing' });
  assert.deepEqual(snap, {
    expected: 0, actual: 0, participants: 0, producers: 0,
    byKind: { audio: 0, video: 0, screen: 0 }
  });
});

test('computeFanoutSnapshot: single participant → expected 0 (no fan-out targets)', () => {
  const room = fakeRoom({
    participants: {
      alice: { producers: new Map([['p1', {}], ['p2', {}]]) }
    }
  });
  const roomManager = { getRoom: () => room };
  const transportManager = { transports: new Map() };
  const snap = computeFanoutSnapshot({ roomManager, transportManager, arn: 'arn:x' });
  assert.equal(snap.participants, 1);
  assert.equal(snap.producers, 2);
  assert.equal(snap.expected, 0); // producers * (participants - 1) = 2 * 0
  assert.equal(snap.actual, 0);
});

test('computeFanoutSnapshot: symmetric 2-peer A/V room → expected 4, actual matches transport state', () => {
  // 2 participants, 2 producers each (audio + video) = 4 producers, each
  // expected to be consumed by 1 other peer → expected = 4
  const room = fakeRoom({
    participants: {
      alice: { producers: new Map([['a1', {}], ['v1', {}]]) },
      bob:   { producers: new Map([['a2', {}], ['v2', {}]]) }
    }
  });
  const roomManager = { getRoom: () => room };
  // 2 consumer transports, each with 2 consumers (audio + video of the
  // other peer). Total wired consumers = 4 → actual matches expected.
  const transportManager = {
    transports: new Map([
      ['t-alice-sub', { roomId: 'arn:x', transport: { appData: { consumers: new Map([['c1',{}], ['c2',{}]]) } } }],
      ['t-bob-sub',   { roomId: 'arn:x', transport: { appData: { consumers: new Map([['c3',{}], ['c4',{}]]) } } }],
      // A transport for a different room should NOT count
      ['t-other',     { roomId: 'arn:other', transport: { appData: { consumers: new Map([['c5',{}]]) } } }]
    ])
  };
  const snap = computeFanoutSnapshot({ roomManager, transportManager, arn: 'arn:x' });
  assert.equal(snap.participants, 2);
  assert.equal(snap.producers, 4);
  assert.equal(snap.expected, 4);
  assert.equal(snap.actual, 4);
});

test('computeFanoutSnapshot: 3-peer asymmetric room — only one peer publishes', () => {
  const room = fakeRoom({
    participants: {
      alice: { producers: new Map([['a1', {}], ['v1', {}]]) },
      bob:   { producers: new Map() },
      cara:  { producers: new Map() }
    }
  });
  const roomManager = { getRoom: () => room };
  // bob and cara each have a WHEP transport with both of alice's producers wired
  const transportManager = {
    transports: new Map([
      ['t-bob-sub',  { roomId: 'arn:x', transport: { appData: { consumers: new Map([['c1',{}], ['c2',{}]]) } } }],
      ['t-cara-sub', { roomId: 'arn:x', transport: { appData: { consumers: new Map([['c3',{}], ['c4',{}]]) } } }]
    ])
  };
  const snap = computeFanoutSnapshot({ roomManager, transportManager, arn: 'arn:x' });
  assert.equal(snap.participants, 3);
  assert.equal(snap.producers, 2);
  // alice's 2 producers, each expected to reach 2 peers → 4 expected
  assert.equal(snap.expected, 4);
  assert.equal(snap.actual, 4);
});

test('computeFanoutSnapshot: missing fan-out hop shows actual < expected', () => {
  const room = fakeRoom({
    participants: {
      alice: { producers: new Map([['v1', {}]]) },
      bob:   { producers: new Map() },
      cara:  { producers: new Map() }
    }
  });
  const roomManager = { getRoom: () => room };
  // bob is wired; cara never POSTed WHEP → skew shows up
  const transportManager = {
    transports: new Map([
      ['t-bob-sub', { roomId: 'arn:x', transport: { appData: { consumers: new Map([['c1',{}]]) } } }]
    ])
  };
  const snap = computeFanoutSnapshot({ roomManager, transportManager, arn: 'arn:x' });
  assert.equal(snap.expected, 2); // 1 producer × 2 peers
  assert.equal(snap.actual, 1);
  // The metric helper would set skew=0.5 here, which trips the alert.
});

test('computeFanoutSnapshot defends against missing transport.appData', () => {
  const room = fakeRoom({
    participants: {
      alice: { producers: new Map([['v1', {}]]) },
      bob:   { producers: new Map() }
    }
  });
  const roomManager = { getRoom: () => room };
  const transportManager = {
    transports: new Map([
      // appData missing entirely
      ['t-bob-sub', { roomId: 'arn:x', transport: {} }],
      // consumers missing
      ['t-cara-sub', { roomId: 'arn:x', transport: { appData: {} } }]
    ])
  };
  const snap = computeFanoutSnapshot({ roomManager, transportManager, arn: 'arn:x' });
  assert.equal(snap.actual, 0);
  assert.equal(snap.expected, 1);
});

test('computeFanoutSnapshot handles null roomManager/transportManager gracefully', () => {
  const snap = computeFanoutSnapshot({ roomManager: null, transportManager: null, arn: 'arn:x' });
  assert.deepEqual(snap, {
    expected: 0, actual: 0, participants: 0, producers: 0,
    byKind: { audio: 0, video: 0, screen: 0 }
  });
});

// ---- hub#1255 — observeRecordingFinalize ------------------------------------

test('observeRecordingFinalize records ok/fail × s3/local/gcs/azure', async () => {
  metrics.observeRecordingFinalize({ destination: 's3',    outcome: 'ok',   durationSec: 2.5 });
  metrics.observeRecordingFinalize({ destination: 'local', outcome: 'ok',   durationSec: 0.7 });
  metrics.observeRecordingFinalize({ destination: 'gcs',   outcome: 'fail', durationSec: 130 });
  metrics.observeRecordingFinalize({ destination: 'azure', outcome: 'ok',   durationSec: 4.0 });
  const m = await readSeries('sfu_recording_finalize_seconds');
  assert.ok(m, 'histogram registered');
  const labelSets = new Set(m.values
    .filter(v => v.metricName === 'sfu_recording_finalize_seconds_count')
    .map(v => `${v.labels.destination}|${v.labels.outcome}`));
  assert.ok(labelSets.has('s3|ok'));
  assert.ok(labelSets.has('gcs|fail'));
  assert.ok(labelSets.has('azure|ok'));
});

test('observeRecordingFinalize collapses unknown destination → local, unknown outcome → fail', async () => {
  const before = await readSeries('sfu_recording_finalize_seconds');
  const localFailBefore = before.values
    .filter(v => v.metricName === 'sfu_recording_finalize_seconds_count'
            && v.labels.destination === 'local'
            && v.labels.outcome === 'fail')
    .reduce((s, v) => s + v.value, 0);
  metrics.observeRecordingFinalize({ destination: 'mars', outcome: 'maybe', durationSec: 1.0 });
  const after = await readSeries('sfu_recording_finalize_seconds');
  const localFailAfter = after.values
    .filter(v => v.metricName === 'sfu_recording_finalize_seconds_count'
            && v.labels.destination === 'local'
            && v.labels.outcome === 'fail')
    .reduce((s, v) => s + v.value, 0);
  assert.equal(localFailAfter, localFailBefore + 1, 'invalid labels collapse to local|fail');
});

test('observeRecordingFinalize drops NaN/negative/missing durations', async () => {
  const before = await readSeries('sfu_recording_finalize_seconds');
  const beforeCount = before.values
    .filter(v => v.metricName === 'sfu_recording_finalize_seconds_count')
    .reduce((s, v) => s + v.value, 0);
  metrics.observeRecordingFinalize({ destination: 's3', outcome: 'ok', durationSec: NaN });
  metrics.observeRecordingFinalize({ destination: 's3', outcome: 'ok', durationSec: -1 });
  metrics.observeRecordingFinalize({ destination: 's3', outcome: 'ok' });
  metrics.observeRecordingFinalize({ destination: 's3', outcome: 'ok', durationSec: 'string' });
  const after = await readSeries('sfu_recording_finalize_seconds');
  const afterCount = after.values
    .filter(v => v.metricName === 'sfu_recording_finalize_seconds_count')
    .reduce((s, v) => s + v.value, 0);
  assert.equal(afterCount, beforeCount, 'invalid durations must not increment the histogram count');
});

// ---- sfu_session_consumers_per_pod ------------------------------------------

test('setConsumersPerPod emits per-(arn × kind) series for non-zero counts', async () => {
  const arn = 'arn:test:per-pod:emit';
  metrics.setConsumersPerPod(arn, { audio: 3, video: 5, screen: 1 });
  const h = metrics.arnHash(arn);
  const series = await readSeries('sfu_session_consumers_per_pod');
  assert.ok(series, 'gauge is registered');
  const get = (kind) => {
    const v = series.values.find(x => x.labels.arn_hash === h && x.labels.kind === kind);
    return v ? v.value : null;
  };
  assert.equal(get('audio'), 3);
  assert.equal(get('video'), 5);
  assert.equal(get('screen'), 1);
});

test('setConsumersPerPod removes the series when a kind drops to zero (dead-arn cleanup)', async () => {
  const arn = 'arn:test:per-pod:drop-to-zero';
  metrics.setConsumersPerPod(arn, { audio: 2, video: 2, screen: 1 });
  const h = metrics.arnHash(arn);
  let series = await readSeries('sfu_session_consumers_per_pod');
  assert.ok(series.values.some(v => v.labels.arn_hash === h && v.labels.kind === 'screen'), 'pre-drop screen series exists');
  metrics.setConsumersPerPod(arn, { audio: 2, video: 2, screen: 0 });
  series = await readSeries('sfu_session_consumers_per_pod');
  assert.ok(!series.values.some(v => v.labels.arn_hash === h && v.labels.kind === 'screen'), 'screen series is gone after dropping to 0');
  // audio + video still live
  assert.equal(series.values.find(v => v.labels.arn_hash === h && v.labels.kind === 'audio').value, 2);
});

test('setConsumersPerPod collapses unknown kinds to "other" and bumps sfu_metric_label_dropped_total', async () => {
  const arn = 'arn:test:per-pod:unknown-kind';
  const droppedBefore = await readSeries('sfu_metric_label_dropped_total');
  const beforeCount = droppedBefore
    ? droppedBefore.values
        .filter(v => v.labels.metric === 'consumers_per_pod' && v.labels.label === 'kind')
        .reduce((s, v) => s + v.value, 0)
    : 0;
  metrics.setConsumersPerPod(arn, { audio: 1, weird: 4, evil: 2 });
  const h = metrics.arnHash(arn);
  const series = await readSeries('sfu_session_consumers_per_pod');
  const other = series.values.find(v => v.labels.arn_hash === h && v.labels.kind === 'other');
  assert.ok(other, 'unknown kinds collapse into the "other" bucket');
  assert.equal(other.value, 6); // 4 + 2
  const droppedAfter = await readSeries('sfu_metric_label_dropped_total');
  const afterCount = droppedAfter.values
    .filter(v => v.labels.metric === 'consumers_per_pod' && v.labels.label === 'kind')
    .reduce((s, v) => s + v.value, 0);
  assert.equal(afterCount - beforeCount, 2, 'one dropped-label inc per offending kind');
});

test('clearConsumersPerPod removes every kind series for an arn', async () => {
  const arn = 'arn:test:per-pod:clear';
  metrics.setConsumersPerPod(arn, { audio: 1, video: 2, screen: 3 });
  const h = metrics.arnHash(arn);
  let series = await readSeries('sfu_session_consumers_per_pod');
  assert.ok(series.values.some(v => v.labels.arn_hash === h), 'pre-clear series exists');
  metrics.clearConsumersPerPod(arn);
  series = await readSeries('sfu_session_consumers_per_pod');
  assert.ok(!series.values.some(v => v.labels.arn_hash === h), 'post-clear all kinds gone');
});

test('setConsumersPerPod is no-op for falsy arn / non-object counts (defensive)', async () => {
  // None of these should throw or pollute the series.
  metrics.setConsumersPerPod('', { audio: 1 });
  metrics.setConsumersPerPod(null, { audio: 1 });
  metrics.setConsumersPerPod('arn:test:per-pod:bad-arg', null);
  metrics.setConsumersPerPod('arn:test:per-pod:bad-arg', 'not-an-object');
  // No assertion failure means the defensive guards held; spot-check the
  // arn whose counts arg was bad doesn't appear in the series.
  const h = metrics.arnHash('arn:test:per-pod:bad-arg');
  const series = await readSeries('sfu_session_consumers_per_pod');
  assert.ok(!series.values.some(v => v.labels.arn_hash === h), 'bad-arg arn produced no series');
});

test('computeFanoutSnapshot.byKind: separates screen from camera video via :screen sub-pid', () => {
  // alice publishes camera (audio + video). alice:screen publishes a screen-
  // share video. bob is a viewer with all three consumers wired.
  const room = fakeRoom({
    participants: {
      alice:          { producers: new Map([['p-a-audio', { kind: 'audio' }], ['p-a-video', { kind: 'video' }]]) },
      'alice:screen': { producers: new Map([['p-s-video', { kind: 'video' }]]) },
      bob:            { producers: new Map() }
    }
  });
  const roomManager = { getRoom: () => room };
  // bob's WHEP transport has 3 consumers: alice's audio + video, alice:screen's video.
  const transportManager = {
    transports: new Map([
      ['t-bob-sub', { roomId: 'arn:x', transport: { appData: { consumers: new Map([
        ['c-audio',  { id: 'c-audio',  kind: 'audio', producerId: 'p-a-audio' }],
        ['c-video',  { id: 'c-video',  kind: 'video', producerId: 'p-a-video' }],
        ['c-screen', { id: 'c-screen', kind: 'video', producerId: 'p-s-video' }],
      ]) } } }]
    ])
  };
  const snap = computeFanoutSnapshot({ roomManager, transportManager, arn: 'arn:x' });
  assert.equal(snap.byKind.audio, 1);
  assert.equal(snap.byKind.video, 1);
  assert.equal(snap.byKind.screen, 1);
});

test('computeFanoutSnapshot.byKind: consumer for unknown producer falls back to consumer.kind', () => {
  // A consumer references a producerId that's not in the room index (race
  // between mesh-pipe fan-in and room state). The classifier still has
  // consumer.kind available — video without a known producer participant
  // is treated as plain 'video' (we can't prove it's screen).
  const room = fakeRoom({
    participants: {
      alice: { producers: new Map([['p-known', { kind: 'audio' }]]) }
    }
  });
  const roomManager = { getRoom: () => room };
  const transportManager = {
    transports: new Map([
      ['t-sub', { roomId: 'arn:x', transport: { appData: { consumers: new Map([
        ['c-1', { id: 'c-1', kind: 'video', producerId: 'p-unknown' }],
      ]) } } }]
    ])
  };
  const snap = computeFanoutSnapshot({ roomManager, transportManager, arn: 'arn:x' });
  assert.equal(snap.byKind.video, 1);
  assert.equal(snap.byKind.screen, 0);
});
