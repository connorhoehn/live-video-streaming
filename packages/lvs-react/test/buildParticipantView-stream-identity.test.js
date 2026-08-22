/**
 * J3 (2026-08-22) — stream identity must be STABLE across refreshes.
 *
 * The hand-built fallback (used whenever the remote tracks don't agree on a
 * single receiver `inboundStream` — notably during WHEP warm-up) used to do
 * `new MediaStream()` on every buildMemberView call. The hook refreshes on
 * each W3C mute/unmute, which is exactly what warm-up produces as frames
 * start and stall, so consumers got a fresh stream object every time, React
 * re-assigned `video.srcObject`, and the decoder restarted — the
 * play/pause/play choppiness in the first seconds of a call. It was
 * self-reinforcing: each restart caused another stall, another mute event,
 * another rebuild.
 *
 * Contract: same tracks => same MediaStream object.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { LvsTrack, LvsParticipant } from '@connorhoehn/lvs-client';
import { FakeMediaStreamTrack, FakeRTCPeerConnection } from '../../lvs-client/test/_mocks.js';
import { buildParticipantView } from '../src/useLVSHangout.js';

class FakeMediaStream {
  constructor(tracks = []) { this._tracks = []; for (const t of tracks) this.addTrack(t); }
  addTrack(t) { if (!this._tracks.includes(t)) this._tracks.push(t); }
  getTracks() { return [...this._tracks]; }
  getAudioTracks() { return this._tracks.filter((t) => t.kind === 'audio'); }
  getVideoTracks() { return this._tracks.filter((t) => t.kind === 'video'); }
}

function remoteParticipantNoInboundStream() {
  // No inboundStream on the tracks => buildMemberView takes the
  // hand-built fallback, which is the path that used to churn.
  const pc = new FakeRTCPeerConnection();
  const participant = new LvsParticipant({ id: 'bob', isLocal: false, channelArn: 'arn:c1' });
  for (const kind of ['audio', 'video']) {
    participant._addTrack(new LvsTrack({
      mediaStreamTrack: new FakeMediaStreamTrack(kind),
      kind, isLocal: false, participantId: 'bob', pc,
    }));
  }
  return participant;
}

function build(participant) {
  // buildParticipantView is where the stream objects are CONSTRUCTED;
  // buildMemberView just receives them.
  return buildParticipantView({
    lvsParticipant: participant,
    displayName: 'Bob',
    localScreenStream: undefined,
    firstSeenAt: 0, now: 0,
  });
}

test('buildParticipantView returns the SAME stream object across refreshes for unchanged tracks', () => {
  globalThis.MediaStream = globalThis.MediaStream || FakeMediaStream;
  const participant = remoteParticipantNoInboundStream();

  const first = build(participant);
  const second = build(participant);
  const third = build(participant);

  const s1 = first.streams[0];
  assert.ok(s1, 'a camera stream is produced');
  assert.strictEqual(second.streams[0], s1, 'refresh 2 reuses the stream object');
  assert.strictEqual(third.streams[0], s1, 'refresh 3 reuses the stream object');
});

test('a track-set change DOES produce a new stream object', () => {
  globalThis.MediaStream = globalThis.MediaStream || FakeMediaStream;
  const pc = new FakeRTCPeerConnection();
  const participant = remoteParticipantNoInboundStream();
  const before = build(participant).streams[0];

  // Camera comes back on as a NEW track — identity must change so the
  // consumer rebinds to the new media.
  participant._addTrack(new LvsTrack({
    mediaStreamTrack: new FakeMediaStreamTrack('video'),
    kind: 'video', isLocal: false, participantId: 'bob', pc,
  }));
  const after = build(participant).streams[0];

  assert.notStrictEqual(after, before, 'new track set => new stream object');
});
