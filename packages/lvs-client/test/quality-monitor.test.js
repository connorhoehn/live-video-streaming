/**
 * ConnectionQualityMonitor tests — Wave 7 hub G3.
 *
 * Covers:
 *   1. Initial quality computed on first poll.
 *   2. No event emitted when tier stays the same across polls.
 *   3. Tier transitions emit connectionQualityChanged with correct payload.
 *   4. Tier boundary: values exactly AT the threshold cross to the next tier.
 *   5. Tier boundary: values just BELOW the threshold stay in the higher tier.
 *   6. stop() clears the interval (no further calls after stop).
 *   7. computeQualityTier: all four tiers mapped correctly.
 *   8. extractQualityStats: derives RTT from remote-inbound-rtp correctly.
 *   9. LvsClient emits connectionQualityChanged and updates participant.connectionQuality.
 *  10. LvsClient qualityHz:0 disables quality polling entirely.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ConnectionQualityMonitor,
  computeQualityTier,
  extractQualityStats,
} from '../src/quality-monitor.js';
import { LvsClient } from '../src/client.js';
import {
  FakeRTCPeerConnection,
  FakeWebSocket,
  FakeMediaStreamTrack,
  FakeRTCStatsReport,
  makeFetchMock,
  makeTestJwt,
  fakeAnswerSdp,
} from './_mocks.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal RTCStatsReport with one inbound-rtp and one remote-inbound-rtp. */
/**
 * Cumulative packet counter, shared by every fixture in this file.
 *
 * `packetsReceived` in a real getStats report is CUMULATIVE and only ever
 * grows. This fixture used to compute it as `100 - lost`, which made it shrink
 * as loss rose — harmless while nothing read it, and wrong the moment the
 * monitor started using counter movement to tell "flowing" from "stopped".
 *
 * Advancing it by default means every existing call site models a live stream.
 * A test that wants a STALL passes an explicit `received` and repeats it.
 */
let cumulativePackets = 0;

function makeStatsReport({
  lossRate = 0, jitterMs = 0, rttMs = 0, kind = 'video', ssrc = 1, received: receivedOverride,
} = {}) {
  const lost = Math.round(lossRate * 100);
  const received = receivedOverride ?? (cumulativePackets += 100);
  return new FakeRTCStatsReport([
    {
      type: 'inbound-rtp',
      kind,
      ssrc,
      packetsLost: lost,
      packetsReceived: received,
      bytesReceived: received * 1200,
      jitter: jitterMs / 1000, // spec: seconds
      remoteId: `remote-${ssrc}`,
    },
    {
      type: 'remote-inbound-rtp',
      id: `remote-${ssrc}`,
      ssrc,
      roundTripTime: rttMs / 1000, // spec: seconds
    },
  ]);
}

/** Drive a ConnectionQualityMonitor's internal _poll() directly (no real timer). */
async function drivePoll(monitor) {
  await monitor._poll();
}

// ---------------------------------------------------------------------------
// Test 1: Initial quality computed on first poll
// ---------------------------------------------------------------------------

test('quality-monitor: initial quality emitted on first poll', async () => {
  const pc = new FakeRTCPeerConnection({});
  pc._setStats([
    { type: 'inbound-rtp', kind: 'video', ssrc: 1, packetsLost: 0, packetsReceived: 100, jitter: 0.01, remoteId: 'r1' },
    { type: 'remote-inbound-rtp', id: 'r1', ssrc: 1, roundTripTime: 0.05 },
  ]);

  const events = [];
  const monitor = new ConnectionQualityMonitor({
    pc,
    intervalMs: 60000, // don't fire the real timer in this test
    onChange: (quality, stats) => events.push({ quality, stats }),
  });

  assert.equal(monitor.currentTier, null, 'should be null before first poll');
  await drivePoll(monitor);
  assert.equal(events.length, 1);
  assert.equal(events[0].quality, 'excellent');
  assert.equal(typeof events[0].stats.packetLossRate, 'number');
  assert.equal(typeof events[0].stats.jitter, 'number');
  assert.equal(typeof events[0].stats.rtt, 'number');
  assert.equal(monitor.currentTier, 'excellent');
});

// ---------------------------------------------------------------------------
// Test 2: No event when tier stays the same across polls
// ---------------------------------------------------------------------------

test('quality-monitor: no event emitted when tier stays the same', async () => {
  const pc = new FakeRTCPeerConnection({});
  // Seed excellent stats
  pc._setStats([
    { type: 'inbound-rtp', kind: 'video', ssrc: 1, packetsLost: 0, packetsReceived: 100, jitter: 0.02, remoteId: 'r1' },
    { type: 'remote-inbound-rtp', id: 'r1', ssrc: 1, roundTripTime: 0.1 },
  ]);

  const events = [];
  const monitor = new ConnectionQualityMonitor({
    pc,
    intervalMs: 60000,
    onChange: (quality, stats) => events.push({ quality, stats }),
  });

  await drivePoll(monitor); // first poll — emits excellent
  assert.equal(events.length, 1);

  // Second poll with same excellent stats — should NOT emit
  await drivePoll(monitor);
  assert.equal(events.length, 1, 'second identical-tier poll must not emit');
});

// ---------------------------------------------------------------------------
// Test 3: Tier transitions emit event with correct quality
// ---------------------------------------------------------------------------

test('quality-monitor: emits event on tier transition (excellent → good → fair → poor)', async () => {
  const pc = new FakeRTCPeerConnection({});
  const events = [];
  const monitor = new ConnectionQualityMonitor({
    pc,
    intervalMs: 60000,
    onChange: (quality, stats) => events.push({ quality, stats }),
  });

  // excellent — use 0% loss to guarantee well below the 1% threshold
  pc._setStats(makeStatsReport({ lossRate: 0, jitterMs: 20, rttMs: 100 })._entries);
  await drivePoll(monitor);
  assert.equal(events.at(-1).quality, 'excellent');

  // transition to good
  pc._setStats(makeStatsReport({ lossRate: 0.02, jitterMs: 50, rttMs: 250 })._entries);
  await drivePoll(monitor);
  assert.equal(events.at(-1).quality, 'good');

  // transition to fair
  pc._setStats(makeStatsReport({ lossRate: 0.05, jitterMs: 80, rttMs: 400 })._entries);
  await drivePoll(monitor);
  assert.equal(events.at(-1).quality, 'fair');

  // transition to poor
  pc._setStats(makeStatsReport({ lossRate: 0.1, jitterMs: 200, rttMs: 600 })._entries);
  await drivePoll(monitor);
  assert.equal(events.at(-1).quality, 'poor');

  assert.equal(events.length, 4);
});

// ---------------------------------------------------------------------------
// Test 4: Tier boundary — value exactly AT threshold crosses to lower tier
// ---------------------------------------------------------------------------

test('quality-monitor: tier boundary — value at threshold crosses to next tier', () => {
  // excellent threshold: lossRate < 0.01, jitter < 30ms, rtt < 150ms
  // Exactly at lossRate=0.01 (not strictly less) → falls to 'good'
  assert.equal(computeQualityTier({ packetLossRate: 0.01, jitter: 20, rtt: 100 }), 'good');
  // Exactly at jitter=30ms → falls to 'good'
  assert.equal(computeQualityTier({ packetLossRate: 0.005, jitter: 30, rtt: 100 }), 'good');
  // Exactly at rtt=150ms → falls to 'good'
  assert.equal(computeQualityTier({ packetLossRate: 0.005, jitter: 20, rtt: 150 }), 'good');

  // good threshold: lossRate < 0.03 → at 0.03 falls to 'fair'
  assert.equal(computeQualityTier({ packetLossRate: 0.03, jitter: 50, rtt: 200 }), 'fair');
  // fair threshold: lossRate < 0.08 → at 0.08 falls to 'poor'
  assert.equal(computeQualityTier({ packetLossRate: 0.08, jitter: 80, rtt: 400 }), 'poor');
});

// ---------------------------------------------------------------------------
// Test 5: Tier boundary — value just below threshold stays in higher tier
// ---------------------------------------------------------------------------

test('quality-monitor: tier boundary — value just below threshold stays in tier', () => {
  // Just below excellent thresholds → excellent
  assert.equal(computeQualityTier({ packetLossRate: 0.0099, jitter: 29.9, rtt: 149.9 }), 'excellent');
  // Just below good thresholds → good
  assert.equal(computeQualityTier({ packetLossRate: 0.0299, jitter: 59.9, rtt: 299.9 }), 'good');
  // Just below fair thresholds → fair
  assert.equal(computeQualityTier({ packetLossRate: 0.0799, jitter: 99.9, rtt: 499.9 }), 'fair');
});

// ---------------------------------------------------------------------------
// Test 6: stop() clears the interval — no further onChange calls
// ---------------------------------------------------------------------------

test('quality-monitor: stop() clears interval and no further onChange calls', async () => {
  const pc = new FakeRTCPeerConnection({});
  pc._setStats(makeStatsReport({ lossRate: 0, jitterMs: 5, rttMs: 50 })._entries);

  const events = [];
  const monitor = new ConnectionQualityMonitor({
    pc,
    intervalMs: 60000,
    onChange: (quality) => events.push(quality),
  });

  await drivePoll(monitor); // first poll — excellent
  assert.equal(events.length, 1);

  monitor.stop();
  assert.equal(monitor._timer, null, 'timer handle should be null after stop()');

  // Manually change stats to poor and call _poll() — after stop(), the timer is
  // gone (no further automatic fires). Verify the timer is cleared; we don't
  // test that _poll() was NOT called (we already cleared the handle).
  pc._setStats(makeStatsReport({ lossRate: 0.5, jitterMs: 300, rttMs: 800 })._entries);
  // Calling _poll() directly still works (the method itself is stateless
  // with respect to the timer), but the timer won't fire again:
  assert.equal(monitor._timer, null);

  // Safe to call stop() again — idempotent.
  monitor.stop();
  assert.equal(monitor._timer, null);
});

// ---------------------------------------------------------------------------
// Test 7: computeQualityTier covers all four tiers
// ---------------------------------------------------------------------------

test('computeQualityTier: all four tiers', () => {
  assert.equal(computeQualityTier({ packetLossRate: 0, jitter: 0, rtt: 0 }), 'excellent');
  assert.equal(computeQualityTier({ packetLossRate: 0.02, jitter: 50, rtt: 200 }), 'good');
  assert.equal(computeQualityTier({ packetLossRate: 0.05, jitter: 80, rtt: 400 }), 'fair');
  assert.equal(computeQualityTier({ packetLossRate: 0.15, jitter: 200, rtt: 600 }), 'poor');
  // Mixed — one dimension crosses: jitter good but lossRate at poor
  assert.equal(computeQualityTier({ packetLossRate: 0.1, jitter: 10, rtt: 50 }), 'poor');
});

// ---------------------------------------------------------------------------
// Test 8: extractQualityStats — derives RTT from remote-inbound-rtp
// ---------------------------------------------------------------------------

test('extractQualityStats: derives RTT, jitter, loss correctly', () => {
  // `received` is pinned because this test is about the arithmetic, not about
  // liveness: with the shared cumulative counter the denominator would be
  // whatever earlier tests had run up to.
  const report = makeStatsReport({ lossRate: 0.05, jitterMs: 40, rttMs: 120, received: 95 });
  const stats = extractQualityStats(report);
  assert.ok(stats, 'should return stats');
  // packetLossRate: 5/100 = 0.05
  assert.ok(Math.abs(stats.packetLossRate - 0.05) < 0.001, `loss rate should be ~0.05, got ${stats.packetLossRate}`);
  // jitter: 40ms (reported as 0.04s in spec)
  assert.ok(Math.abs(stats.jitter - 40) < 0.1, `jitter should be ~40ms, got ${stats.jitter}`);
  // rtt: 120ms (reported as 0.12s in spec)
  assert.ok(Math.abs(stats.rtt - 120) < 0.1, `rtt should be ~120ms, got ${stats.rtt}`);
});

// ---------------------------------------------------------------------------
// Test 9: LvsClient emits connectionQualityChanged + updates participant.connectionQuality
// ---------------------------------------------------------------------------

test('LvsClient: connectionQualityChanged event wired into subscriber pipeline', async () => {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();

  const fetch = makeFetchMock([
    {
      url: /\/whep\?/,
      method: 'POST',
      status: 201,
      body: fakeAnswerSdp(['audio', 'video']),
      headers: { Location: '/api/channels/arn:c1/whep/sub-q1' },
    },
    {
      url: /\/whep\//,
      method: 'DELETE',
      status: 204,
      body: '',
    },
  ]);

  const token = makeTestJwt({ participantId: 'alice', channelArn: 'arn:c1' });
  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token,
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetch,
    audioLevelHz: 0,
    qualityHz: 0.5, // enable quality polling (2s interval)
  });

  await client.connect();

  const qualityEvents = [];
  client.on('connectionQualityChanged', (e) => qualityEvents.push(e));

  // Simulate a remote producer joining via WS
  const ws = FakeWebSocket.instances[0];
  ws._deliver({
    type: 'producer.added',
    participantId: 'bob',
    kind: 'video',
    producerId: 'prod-b1',
  });
  // Let the async _handleProducerAdded + _subscribeTo run
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // Find bob's subscriber entry and its monitor
  const subEntry = [...client._subscribers.values()].find((e) => e.participant.id === 'bob');
  assert.ok(subEntry, 'subscriber entry for bob should exist');
  assert.ok(subEntry.qualityMonitor, 'qualityMonitor should be attached');

  // Seed excellent stats on bob's pc
  const bobPc = subEntry.whep.pc;
  bobPc._setStats(makeStatsReport({ lossRate: 0, jitterMs: 10, rttMs: 50 })._entries);

  // Drive the first poll — should emit excellent
  await subEntry.qualityMonitor._poll();
  assert.equal(qualityEvents.length, 1, 'should have emitted one event');
  assert.equal(qualityEvents[0].connectionQuality, 'excellent');
  assert.equal(qualityEvents[0].participant.id, 'bob');
  assert.equal(qualityEvents[0].participant.connectionQuality, 'excellent', 'participant.connectionQuality should be updated');
  assert.ok(qualityEvents[0].stats, 'event should carry raw stats');

  // Seed poor stats — should emit poor
  bobPc._setStats(makeStatsReport({ lossRate: 0.2, jitterMs: 200, rttMs: 700 })._entries);
  await subEntry.qualityMonitor._poll();
  assert.equal(qualityEvents.length, 2);
  assert.equal(qualityEvents[1].connectionQuality, 'poor');

  await client.leave();
  // After leave, qualityMonitor should be stopped (timer cleared)
  assert.equal(subEntry.qualityMonitor, null, 'qualityMonitor should be null after teardown');
});

// ---------------------------------------------------------------------------
// Test 10: qualityHz:0 disables quality polling entirely
// ---------------------------------------------------------------------------

test('LvsClient: qualityHz:0 disables quality monitor', async () => {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();

  const fetch = makeFetchMock([
    {
      url: /\/whep\?/,
      method: 'POST',
      status: 201,
      body: fakeAnswerSdp(['audio', 'video']),
      headers: { Location: '/api/channels/arn:c1/whep/sub-q2' },
    },
    {
      url: /\/whep\//,
      method: 'DELETE',
      status: 204,
      body: '',
    },
  ]);

  const token = makeTestJwt({ participantId: 'alice', channelArn: 'arn:c1' });
  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token,
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetch,
    audioLevelHz: 0,
    qualityHz: 0, // explicitly disabled
  });

  await client.connect();

  client.on('connectionQualityChanged', () => {
    assert.fail('connectionQualityChanged should not fire when qualityHz:0');
  });

  const ws = FakeWebSocket.instances[0];
  ws._deliver({
    type: 'producer.added',
    participantId: 'carol',
    kind: 'video',
    producerId: 'prod-c1',
  });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const subEntry = [...client._subscribers.values()].find((e) => e.participant.id === 'carol');
  assert.ok(subEntry, 'subscriber entry for carol should exist');
  assert.equal(subEntry.qualityMonitor, null, 'qualityMonitor should be null when qualityHz:0');

  await client.leave();
});

// ---------------------------------------------------------------------------
// Stall detection: telling "healthy" from "stopped"
// ---------------------------------------------------------------------------
//
// The four quality tiers are computed from RATES — loss, jitter, rtt — and
// when packets stop arriving those rates do not worsen, they FREEZE. So a
// transport that dies mid-broadcast kept reporting `excellent`, and a
// broadcaster was told their stream was healthy while nothing flowed.

test('quality-monitor: a frozen counter reports stalled, not the last good tier', async () => {
  const pc = new FakeRTCPeerConnection({});
  const events = [];
  const monitor = new ConnectionQualityMonitor({
    pc, intervalMs: 60000, onChange: (quality) => events.push(quality),
  });

  // Healthy first, so there is a good tier to freeze at.
  pc._setStats(makeStatsReport({ lossRate: 0, jitterMs: 20, rttMs: 100 })._entries);
  await drivePoll(monitor);
  assert.equal(events.at(-1), 'excellent');

  // Media stops: identical report every poll. Loss, jitter and rtt all still
  // say "excellent" — only the unmoving counter says otherwise.
  const frozen = makeStatsReport({ lossRate: 0, jitterMs: 20, rttMs: 100, received: 500 })._entries;
  pc._setStats(frozen);
  await drivePoll(monitor);
  assert.equal(events.at(-1), 'excellent', 'one quiet poll must not cry stalled');

  pc._setStats(frozen);
  await drivePoll(monitor);
  assert.equal(events.at(-1), 'stalled');
});

test('quality-monitor: a live stream is never called stalled', async () => {
  // The negative control. Without this the fix could be "always report
  // stalled", which would pass the test above and be worthless.
  const pc = new FakeRTCPeerConnection({});
  const events = [];
  const monitor = new ConnectionQualityMonitor({
    pc, intervalMs: 60000, onChange: (quality) => events.push(quality),
  });

  for (let i = 0; i < 6; i += 1) {
    pc._setStats(makeStatsReport({ lossRate: 0, jitterMs: 20, rttMs: 100 })._entries);
    await drivePoll(monitor);
  }
  assert.ok(!events.includes('stalled'), `no stall on a flowing stream, got ${events.join(',')}`);
  assert.equal(events.length, 1, 'and still only one event — the initial tier');
});

test('quality-monitor: recovers out of stalled when packets resume', async () => {
  const pc = new FakeRTCPeerConnection({});
  const events = [];
  const monitor = new ConnectionQualityMonitor({
    pc, intervalMs: 60000, onChange: (quality) => events.push(quality),
  });

  const frozen = makeStatsReport({ lossRate: 0, jitterMs: 20, rttMs: 100, received: 500 })._entries;
  pc._setStats(frozen); await drivePoll(monitor);
  pc._setStats(frozen); await drivePoll(monitor);
  pc._setStats(frozen); await drivePoll(monitor);
  assert.equal(events.at(-1), 'stalled');

  // Packets resume. A stall that cannot clear is a stuck warning, which is
  // how a warning stops being read.
  pc._setStats(makeStatsReport({ lossRate: 0, jitterMs: 20, rttMs: 100 })._entries);
  await drivePoll(monitor);
  assert.equal(events.at(-1), 'excellent');
});

test('quality-monitor: getStats throwing counts toward a stall rather than holding a lie', async () => {
  const pc = new FakeRTCPeerConnection({});
  const events = [];
  const monitor = new ConnectionQualityMonitor({
    pc, intervalMs: 60000, onChange: (quality) => events.push(quality),
  });

  pc._setStats(makeStatsReport({ lossRate: 0, jitterMs: 20, rttMs: 100 })._entries);
  await drivePoll(monitor);
  assert.equal(events.at(-1), 'excellent');

  // A connection that has gone away. This used to `return` and leave
  // "excellent" standing indefinitely.
  pc.getStats = async () => { throw new Error('connection closed'); };
  await drivePoll(monitor);
  assert.equal(events.at(-1), 'stalled');
});

// ---------------------------------------------------------------------------
// The publisher's own leg
// ---------------------------------------------------------------------------
//
// The stall state was worth nothing to a broadcaster while the extractor read
// `inbound-rtp` only: on the PC that is UPLOADING there is no inbound report,
// so extractQualityStats returned null and the monitor was never attached to
// that PC in the first place. The whole point of the warning is to reach the
// person whose upload died.

/** An outbound-rtp report plus the receiver's own remote-inbound-rtp report. */
function makeOutboundStatsReport({
  lossPackets = 0, jitterMs = 0, rttMs = 0, kind = 'video', ssrc = 7, sent: sentOverride,
} = {}) {
  const sent = sentOverride ?? (cumulativePackets += 100);
  return new FakeRTCStatsReport([
    {
      type: 'outbound-rtp',
      kind,
      ssrc,
      packetsSent: sent,
      bytesSent: sent * 1200,
      remoteId: `remote-${ssrc}`,
    },
    {
      type: 'remote-inbound-rtp',
      id: `remote-${ssrc}`,
      ssrc,
      packetsLost: lossPackets,
      jitter: jitterMs / 1000,     // spec: seconds
      roundTripTime: rttMs / 1000, // spec: seconds
    },
  ]);
}

test('extractQualityStats: reads the publisher leg from outbound-rtp', () => {
  const stats = extractQualityStats(
    makeOutboundStatsReport({ lossPackets: 5, jitterMs: 40, rttMs: 120, sent: 95 }),
  );
  assert.ok(stats, 'a publisher PC must produce stats, not null');
  assert.equal(stats.direction, 'outbound');
  assert.ok(Math.abs(stats.packetLossRate - 0.05) < 0.001, `loss ~0.05, got ${stats.packetLossRate}`);
  assert.ok(Math.abs(stats.jitter - 40) < 0.1, `jitter ~40ms, got ${stats.jitter}`);
  assert.ok(Math.abs(stats.rtt - 120) < 0.1, `rtt ~120ms, got ${stats.rtt}`);
  // The counter travels under the inbound field name so the monitor above
  // stays direction-blind.
  assert.equal(stats.packetsReceived, 95);
});

test('quality-monitor: a publisher whose upload freezes reports stalled', async () => {
  const pc = new FakeRTCPeerConnection({});
  const events = [];
  const monitor = new ConnectionQualityMonitor({
    pc, intervalMs: 60000, onChange: (quality) => events.push(quality),
  });

  // Counters are pinned rather than auto-incremented: this test is about
  // whether they MOVE, so the numbers have to be the thing under control.
  pc._setStats(makeOutboundStatsReport({ rttMs: 50, sent: 900 })._entries);
  await drivePoll(monitor);
  assert.equal(events.at(-1), 'excellent', 'a healthy upload is excellent');

  // Upload dies. packetsSent stops moving; loss/jitter/rtt still read fine
  // because they are rates and rates freeze.
  const frozen = makeOutboundStatsReport({ rttMs: 50, sent: 900 })._entries;
  pc._setStats(frozen); await drivePoll(monitor);
  assert.equal(events.at(-1), 'excellent', 'one quiet poll must not cry stalled');
  pc._setStats(frozen); await drivePoll(monitor);
  assert.equal(events.at(-1), 'stalled');

  // And it clears when the upload resumes — a warning that cannot clear is
  // a warning nobody reads.
  pc._setStats(makeOutboundStatsReport({ rttMs: 50, sent: 1000 })._entries);
  await drivePoll(monitor);
  assert.equal(events.at(-1), 'excellent');
});

test('quality-monitor: a live publisher is never called stalled', async () => {
  // Negative control for the test above.
  const pc = new FakeRTCPeerConnection({});
  const events = [];
  const monitor = new ConnectionQualityMonitor({
    pc, intervalMs: 60000, onChange: (quality) => events.push(quality),
  });
  for (let i = 0; i < 6; i += 1) {
    pc._setStats(makeOutboundStatsReport({ rttMs: 50 })._entries);
    await drivePoll(monitor);
  }
  assert.ok(!events.includes('stalled'), `no stall on a flowing upload, got ${events.join(',')}`);
});

test('LvsClient: publishCamera attaches a quality monitor to the LOCAL participant', async () => {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();

  const fetch = makeFetchMock([
    {
      url: /\/whip(\?|$)/,
      method: 'POST',
      status: 201,
      body: fakeAnswerSdp(['audio', 'video']),
      headers: { Location: '/api/channels/arn:c1/whip/pub-1' },
    },
    { url: /\/whip\//, method: 'DELETE', status: 204, body: '' },
  ]);

  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token: makeTestJwt({ participantId: 'alice', channelArn: 'arn:c1' }),
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetch,
    audioLevelHz: 0,
    qualityHz: 0.5,
  });
  await client.connect();

  const events = [];
  client.on('connectionQualityChanged', (e) => events.push(e));

  await client.publishCamera({
    audio: new FakeMediaStreamTrack('audio'),
    video: new FakeMediaStreamTrack('video'),
  });

  const monitor = client._publishQualityMonitor;
  assert.ok(monitor, 'publishCamera must start an outbound quality monitor');

  const pubPc = client._cameraPublisher.pc;
  pubPc._setStats(makeOutboundStatsReport({ rttMs: 50, sent: 4242 })._entries);
  await monitor._poll();
  assert.equal(events.length, 1);
  assert.equal(events[0].connectionQuality, 'excellent');
  assert.equal(events[0].participant.isLocal, true, 'the event must be attributed to the local participant');
  assert.equal(client.localParticipant.connectionQuality, 'excellent');

  // Now the upload freezes.
  const frozen = makeOutboundStatsReport({ rttMs: 50, sent: 4242 })._entries;
  pubPc._setStats(frozen); await monitor._poll();
  pubPc._setStats(frozen); await monitor._poll();
  assert.equal(client.localParticipant.connectionQuality, 'stalled');
  assert.equal(events.at(-1).connectionQuality, 'stalled');

  // Unpublishing resets the reading — otherwise the stall warning outlives
  // the publisher it described.
  await client.unpublishCamera();
  assert.equal(client._publishQualityMonitor, null);
  assert.equal(client.localParticipant.connectionQuality, 'unknown');
  assert.equal(events.at(-1).connectionQuality, 'unknown');

  await client.leave();
});

test('LvsClient: qualityHz:0 leaves the publisher leg unmonitored too', async () => {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  const fetch = makeFetchMock([
    {
      url: /\/whip(\?|$)/,
      method: 'POST',
      status: 201,
      body: fakeAnswerSdp(['audio']),
      headers: { Location: '/api/channels/arn:c1/whip/pub-2' },
    },
    { url: /\/whip\//, method: 'DELETE', status: 204, body: '' },
  ]);
  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token: makeTestJwt({ participantId: 'alice', channelArn: 'arn:c1' }),
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetch,
    audioLevelHz: 0,
    qualityHz: 0,
  });
  await client.connect();
  await client.publishCamera({ audio: new FakeMediaStreamTrack('audio') });
  assert.equal(client._publishQualityMonitor, null);
  await client.leave();
});
