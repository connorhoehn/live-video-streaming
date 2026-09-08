/**
 * rtcStats — the delta arithmetic behind useLVSPublisher / useLVSSubscriber
 * `stats`, and the reason `netq` can now say 'dead'.
 *
 * Both hooks previously declared
 *
 *   const [stats] = useState({ bitrateBps: null, lossPct: 0, fps: null, netq: 'good' })
 *
 * — a useState whose setter was never destructured. `netq` was therefore
 * permanently 'good', and `classifyNetQ`, which CAN return 'dead', had no
 * caller in the package. These tests pin the two claims that fix rests on:
 *
 *   1. A stopped packet counter produces `hasRecentPackets: false`, which is
 *      the only input by which classifyNetQ reaches 'dead'.
 *   2. A flowing stream never does (the negative control — without it the
 *      "fix" could be `hasRecentPackets: false` always, which would satisfy
 *      (1) and be worthless).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { reduceRtpReport, toSample, EMPTY_SAMPLE } from '../src/rtcStats.js';
import { classifyNetQ } from '../src/sdp.js';

/** Minimal RTCStatsReport stand-in — forEach is the whole contract used. */
function report(entries) {
  return { forEach: (fn) => entries.forEach((e) => fn(e)) };
}

function outboundReport({ sent, bytes, lost = 0, fps = 30 }) {
  return report([
    {
      type: 'outbound-rtp', kind: 'video', ssrc: 7,
      packetsSent: sent, bytesSent: bytes, framesPerSecond: fps, remoteId: 'r7',
    },
    { type: 'remote-inbound-rtp', id: 'r7', ssrc: 7, packetsLost: lost },
  ]);
}

function inboundReport({ received, bytes, lost = 0 }) {
  return report([
    {
      type: 'inbound-rtp', kind: 'video', ssrc: 3,
      packetsReceived: received, bytesReceived: bytes, packetsLost: lost,
    },
  ]);
}

test('reduceRtpReport: reads the outbound leg, sourcing loss from the receiver report', () => {
  const raw = reduceRtpReport(outboundReport({ sent: 950, bytes: 120000, lost: 50 }), 'outbound');
  assert.ok(raw);
  assert.equal(raw.packetsTotal, 950);
  assert.equal(raw.bytesTotal, 120000);
  // A publisher has no local view of its own loss; remote-inbound-rtp is it.
  assert.equal(raw.packetsLost, 50);
  assert.equal(raw.framesPerSecond, 30);
});

test('reduceRtpReport: reads the inbound leg', () => {
  const raw = reduceRtpReport(inboundReport({ received: 400, bytes: 48000, lost: 0 }), 'inbound');
  assert.ok(raw);
  assert.equal(raw.packetsTotal, 400);
});

test('reduceRtpReport: the wrong direction yields null, not a healthy zero', () => {
  assert.equal(reduceRtpReport(outboundReport({ sent: 10, bytes: 100 }), 'inbound'), null);
  assert.equal(reduceRtpReport(inboundReport({ received: 10, bytes: 100 }), 'outbound'), null);
  assert.equal(reduceRtpReport(null, 'outbound'), null);
});

test('toSample: bitrate comes from the byte DELTA, not the cumulative counter', () => {
  const first = toSample(reduceRtpReport(outboundReport({ sent: 100, bytes: 100000 }), 'outbound'), null, 1000);
  assert.equal(first.bitrateBps, null, 'the first sample has no history to difference against');

  const second = toSample(
    reduceRtpReport(outboundReport({ sent: 200, bytes: 200000 }), 'outbound'),
    first,
    3000,
  );
  // 100000 bytes over 2s = 400_000 bps.
  assert.equal(second.bitrateBps, 400000);
});

test('a frozen packet counter is what makes netq reachable as dead', () => {
  const flowing = outboundReport({ sent: 900, bytes: 1080000 });
  let sample = toSample(reduceRtpReport(flowing, 'outbound'), null, 1000);
  assert.equal(sample.hasRecentPackets, true);
  assert.equal(classifyNetQ(sample.lossPct, sample.hasRecentPackets), 'good');

  // Upload dies. Loss is still 0% — the rate did not worsen, it froze — so
  // loss alone would keep saying 'good' forever. Only the unmoving counter
  // tells the truth.
  const frozen = outboundReport({ sent: 900, bytes: 1080000 });
  sample = toSample(reduceRtpReport(frozen, 'outbound'), sample, 3000);
  assert.equal(sample.lossPct, 0, 'loss is unchanged — this is the trap');
  assert.equal(sample.hasRecentPackets, false);
  assert.equal(classifyNetQ(sample.lossPct, sample.hasRecentPackets), 'dead');
});

test('a flowing stream is never called dead', () => {
  // Negative control.
  let sample = null;
  let sent = 0;
  let bytes = 0;
  const verdicts = [];
  for (let i = 0; i < 6; i += 1) {
    sent += 100;
    bytes += 120000;
    sample = toSample(reduceRtpReport(outboundReport({ sent, bytes }), 'outbound'), sample, 1000 + i * 2000);
    verdicts.push(classifyNetQ(sample.lossPct, sample.hasRecentPackets));
  }
  assert.ok(!verdicts.includes('dead'), `no 'dead' on a flowing upload, got ${verdicts.join(',')}`);
});

test('no RTP stream at all is treated as stopped, not as healthy', () => {
  // A getStats() that threw, a PC that went away, or a report with nothing
  // in our direction. The old hooks returned early on all three and left the
  // last reading standing; that is the same lie in a different place.
  const prior = toSample(reduceRtpReport(outboundReport({ sent: 500, bytes: 600000 }), 'outbound'), null, 1000);
  const gone = toSample(null, prior, 3000);
  assert.equal(gone.hasRecentPackets, false);
  assert.equal(classifyNetQ(gone.lossPct, gone.hasRecentPackets), 'dead');
  assert.equal(gone.bitrateBps, null, 'no throughput claim when there is no report');
});

test('EMPTY_SAMPLE claims nothing', () => {
  assert.equal(EMPTY_SAMPLE.hasRecentPackets, false);
  assert.equal(EMPTY_SAMPLE.bitrateBps, null);
});
