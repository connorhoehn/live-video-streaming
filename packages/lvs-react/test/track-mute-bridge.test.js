/**
 * Regression test for the W3C mute/unmute → SessionTrack.muted bridge
 * (lvs-client v0.4.1 + lvs-react v0.4.1).
 *
 * Scenario: a remote producer is attached → its inbound MediaStreamTrack
 * fires a `mute` event (decoder starvation) → assert that any
 * SessionMember view built from that LvsParticipant carries
 * `tracks[i].muted === true`. Then the producer un-mutes → assert the
 * next view carries `muted: false`.
 *
 * The hook itself (`useLVSHangout`) can't be exercised here without
 * React-DOM, but the integration is verifiable at this layer because:
 *
 *   - `LvsTrack._muted` is now bridged from MediaStreamTrack.mute/unmute
 *     in the constructor (lvs-client v0.4.1).
 *   - `LvsTrack.muted` is a getter returning `_muted`.
 *   - `buildMemberView` in `useLVSHangout.js` reads `Boolean(t.muted)` at
 *     build time, so every refresh produces a fresh SessionTrack with the
 *     current `_muted` value.
 *   - Therefore: dispatching a `mute` event on the MediaStreamTrack and
 *     then re-running the buildMemberView produces a SessionTrack with
 *     `muted: true`.
 *
 * The hook's responsibility is to RE-RUN buildMemberView on every event;
 * that's covered structurally — the hook subscribes to `track.on('mute')`
 * via reconcileTrackSubs and schedules a microtask refresh.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { LvsTrack, LvsParticipant } from '@connorhoehn/lvs-client';
// Reuse the in-memory browser-API mocks from lvs-client's test suite.
// They live outside the package's public exports map (test-only), so we
// import them via a relative path through the file: pin.
import { FakeMediaStreamTrack, FakeRTCPeerConnection } from '../../lvs-client/test/_mocks.js';

// Minimal copy of buildMemberView's track projection — same logic as
// useLVSHangout.js. Locks the contract: SessionTrack.muted reads from
// LvsTrack.muted at build time.
function projectTrackForMember(lvsTrack, memberId) {
  return {
    trackId: lvsTrack.id ?? null,
    kind: lvsTrack.kind,
    memberId,
    mediaStreamTrack: lvsTrack.mediaStreamTrack,
    muted: Boolean(lvsTrack.muted),
  };
}

test('W3C mute event flips SessionTrack.muted to true on next view build', () => {
  const mst = new FakeMediaStreamTrack('video');
  const lvsTrack = new LvsTrack({
    mediaStreamTrack: mst,
    kind: 'video',
    isLocal: false,
    participantId: 'alice',
    pc: new FakeRTCPeerConnection(),
  });
  const participant = new LvsParticipant({ id: 'alice', isLocal: false });
  participant._addTrack(lvsTrack);

  // Build a view BEFORE the mute event. The track starts unmuted.
  const before = projectTrackForMember(lvsTrack, 'alice-member');
  assert.strictEqual(before.muted, false, 'before mute: SessionTrack.muted=false');

  // Browser fires the W3C `mute` event on the MediaStreamTrack.
  mst._dispatch('mute');

  // Build the view again — the hook would do this on the track's `mute`
  // event via reconcileTrackSubs / scheduleRefresh.
  const after = projectTrackForMember(lvsTrack, 'alice-member');
  assert.strictEqual(after.muted, true, 'after mute: SessionTrack.muted=true');
});

test('W3C unmute event flips SessionTrack.muted back to false', () => {
  const mst = new FakeMediaStreamTrack('video');
  mst.muted = true; // arrives starved
  const lvsTrack = new LvsTrack({
    mediaStreamTrack: mst,
    kind: 'video',
    isLocal: false,
    participantId: 'alice',
    pc: new FakeRTCPeerConnection(),
  });

  const before = projectTrackForMember(lvsTrack, 'alice-member');
  assert.strictEqual(before.muted, true, 'starts muted (W3C truth)');

  mst._dispatch('unmute');

  const after = projectTrackForMember(lvsTrack, 'alice-member');
  assert.strictEqual(after.muted, false, 'after unmute: SessionTrack.muted=false');
});

test('mute/unmute fire on LvsTrack so hook can drive refreshParticipants', () => {
  const mst = new FakeMediaStreamTrack('video');
  const lvsTrack = new LvsTrack({
    mediaStreamTrack: mst,
    kind: 'video',
    isLocal: false,
    participantId: 'alice',
    pc: new FakeRTCPeerConnection(),
  });
  let muteFires = 0;
  let unmuteFires = 0;
  lvsTrack.on('mute', () => { muteFires += 1; });
  lvsTrack.on('unmute', () => { unmuteFires += 1; });

  mst._dispatch('mute');
  mst._dispatch('unmute');
  mst._dispatch('mute');

  assert.strictEqual(muteFires, 2);
  assert.strictEqual(unmuteFires, 1);
});

test('useLVSHangout source — subscribes to per-track mute/unmute events', async () => {
  const fs = await import('node:fs');
  const src = await fs.promises.readFile(
    new URL('../src/useLVSHangout.js', import.meta.url),
    'utf8',
  );
  // Lock the integration: the hook MUST attach a 'mute' listener and a
  // 'unmute' listener on each track, and reconcileTrackSubs must be
  // called from refreshParticipants.
  assert.match(src, /track\.on\(\s*['"]mute['"]/m, "subscribes to track 'mute'");
  assert.match(src, /track\.on\(\s*['"]unmute['"]/m, "subscribes to track 'unmute'");
  assert.match(src, /track\.on\(\s*['"]ended['"]/m, "subscribes to track 'ended'");
  assert.match(src, /reconcileTrackSubs\(/m, 'reconcileTrackSubs is invoked');
});
