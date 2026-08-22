/**
 * Debug-seam test: useLVSHangout exposes `window.__hangoutDebug
 * .stopLocalVideoTrack()` so a Playwright spec can simulate the
 * "browser stopped my track" scenario without DOM walking.
 *
 * Tests the pure helper `_stopLocalVideoTrack(clientRef, localStreamRef)`
 * — the useEffect wrapper is structural (window guard + cleanup) and
 * trivial. Helper covers the decision logic that actually matters:
 *
 *   - Stops the PUBLISHED track when client.localParticipant exposes
 *     a live video track (the primary path; this track shares identity
 *     with the <video>'s srcObject so Playwright's pixel-variance gate
 *     observes the stop).
 *   - Falls back to localStreamRef tracks when no client is mounted yet
 *     (cold-start race: gUM resolved but client.publishCamera() hasn't
 *     wired the track into localParticipant yet).
 *   - Skips already-ended tracks (idempotent — a second call after stop
 *     returns false instead of throwing).
 *   - Returns false when nothing live is available.
 *   - Survives a published track whose .stop() throws (e.g. closed
 *     RTCRtpSender on lvs-client teardown) and falls back to the stream.
 *
 * Unparks: ../../realtime-examples/e2e/tests/calls/
 * setCameraEnabled-stopped-track-recovery.spec.ts (`.fixme` at line 129).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { _stopLocalVideoTrack } from '../src/useLVSHangout.js';

function makeTrack({ readyState = 'live', throwOnStop = false } = {}) {
  return {
    kind: 'video',
    readyState,
    stop() {
      if (throwOnStop) throw new Error('stop refused (closed sender)');
      this.readyState = 'ended';
    },
  };
}
function makeStream(tracks) {
  return { getVideoTracks: () => tracks };
}
function makeClient(publishedTrack) {
  return {
    localParticipant: {
      getTrack(kind) {
        if (kind !== 'video') return null;
        if (!publishedTrack) return null;
        return { mediaStreamTrack: publishedTrack };
      },
    },
  };
}

test('stops the published track when client holds a live one', () => {
  const published = makeTrack();
  const streamTrack = makeTrack();
  const ok = _stopLocalVideoTrack(
    { current: makeClient(published) },
    { current: makeStream([streamTrack]) },
  );
  assert.equal(ok, true);
  assert.equal(published.readyState, 'ended', 'published track stopped');
  assert.equal(streamTrack.readyState, 'live', 'stream track left alone — primary path stops only one');
});

test('falls back to stream when client has no localParticipant yet', () => {
  const streamTrack = makeTrack();
  const ok = _stopLocalVideoTrack(
    { current: null },
    { current: makeStream([streamTrack]) },
  );
  assert.equal(ok, true);
  assert.equal(streamTrack.readyState, 'ended');
});

test('falls back to stream when client.localParticipant.getTrack returns null', () => {
  const streamTrack = makeTrack();
  const ok = _stopLocalVideoTrack(
    { current: makeClient(null) },
    { current: makeStream([streamTrack]) },
  );
  assert.equal(ok, true);
  assert.equal(streamTrack.readyState, 'ended');
});

test('falls back to stream when published track is already ended', () => {
  const published = makeTrack({ readyState: 'ended' });
  const streamTrack = makeTrack();
  const ok = _stopLocalVideoTrack(
    { current: makeClient(published) },
    { current: makeStream([streamTrack]) },
  );
  assert.equal(ok, true);
  assert.equal(streamTrack.readyState, 'ended', 'stream-ref path picked up the live track');
});

test('falls back to stream when published .stop() throws', () => {
  const published = makeTrack({ throwOnStop: true });
  const streamTrack = makeTrack();
  const ok = _stopLocalVideoTrack(
    { current: makeClient(published) },
    { current: makeStream([streamTrack]) },
  );
  assert.equal(ok, true, 'returns true because stream-ref fallback succeeded');
  assert.equal(streamTrack.readyState, 'ended');
});

test('returns false when nothing is live', () => {
  const ok = _stopLocalVideoTrack({ current: null }, { current: null });
  assert.equal(ok, false);
});

test('returns false when only ended tracks are available', () => {
  const ok = _stopLocalVideoTrack(
    { current: makeClient(makeTrack({ readyState: 'ended' })) },
    { current: makeStream([makeTrack({ readyState: 'ended' })]) },
  );
  assert.equal(ok, false);
});

test('idempotent — a second call after a stop returns false', () => {
  const published = makeTrack();
  const streamTrack = makeTrack();
  const clientRef = { current: makeClient(published) };
  const streamRef = { current: makeStream([streamTrack]) };
  assert.equal(_stopLocalVideoTrack(clientRef, streamRef), true);
  // Published track is now 'ended'. Second call falls to stream, which
  // is also still live (the primary path only stops one track).
  assert.equal(_stopLocalVideoTrack(clientRef, streamRef), true);
  // Now both are ended → third call finds nothing live.
  assert.equal(_stopLocalVideoTrack(clientRef, streamRef), false);
});

test('handles falsy refs (defensive — never throws)', () => {
  assert.doesNotThrow(() => _stopLocalVideoTrack(undefined, undefined));
  assert.doesNotThrow(() => _stopLocalVideoTrack({}, {}));
  assert.equal(_stopLocalVideoTrack({}, {}), false);
});

test('stops every live track in the fallback stream', () => {
  // Edge case: gUM stream with both a camera track AND a screen-share
  // track-by-accident (test harness might add multiple). Fallback path
  // should stop all live ones.
  const t1 = makeTrack();
  const t2 = makeTrack();
  const t3 = makeTrack({ readyState: 'ended' }); // already ended
  const ok = _stopLocalVideoTrack(
    { current: null },
    { current: makeStream([t1, t2, t3]) },
  );
  assert.equal(ok, true);
  assert.equal(t1.readyState, 'ended');
  assert.equal(t2.readyState, 'ended');
});
