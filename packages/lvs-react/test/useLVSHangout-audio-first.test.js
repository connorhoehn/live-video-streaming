/**
 * Audio-before-video contract — evidence for blocker #58 bug class #3.
 *
 * The 2026-06-05 revert cited "~10s silence before audio plays" as one
 * of three runtime bug classes. Websocket-gateway commit a923d6b
 * patched it consumer-side: RemoteTileSlot was rendering an Avatar
 * <div> with NO srcObject during the cold-WHEP window, so even when
 * an audio track had landed it had nowhere to play through.
 *
 * The operator's open question: was that a render-gating bug in the
 * consumer, or did lvs-react fail to populate `member.streams[0]`
 * with the audio track from t=0? If the latter, every future consumer
 * (VideoCallPanel, HangoutDemoPage, anything new) would have to repeat
 * the WSG fix. If the former (the SDK contract is sound), the WSG fix
 * is the canonical solution and a re-attempt of the lvs-react
 * migration won't reproduce class #3.
 *
 * This file proves the SDK contract: when only an audio LvsTrack is
 * present on an LvsParticipant (video hasn't arrived yet — typical
 * cold-WHEP window because audio is forwarded first), both the
 * SessionMember view (`tracks` + `streams`) and the legacy
 * HangoutParticipant view (`streams[0]`, `hasAudio`, `hasVideo`)
 * already carry a usable MediaStream containing the audio track. No
 * render-gating excuse needed at the SDK layer.
 *
 * If these pass: bug class #3 is consumer-side. The WSG fix at
 * a923d6b is the canonical solution. Re-attempting the WSG lvs-react
 * migration will not reproduce class #3 from the SDK side.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { LvsTrack, LvsParticipant } from '@connorhoehn/lvs-client';
import { FakeMediaStreamTrack, FakeRTCPeerConnection } from '../../lvs-client/test/_mocks.js';
import {
  buildMemberView,
  buildParticipantView,
} from '../src/useLVSHangout.js';

// ── Minimal MediaStream stand-in ────────────────────────────────────────
//
// Mirrors the surface buildParticipantView touches:
//   - addTrack(t)         — idempotent (no-op if already present)
//   - getTracks()         — flat list (audio + video)
//   - getAudioTracks()    — kind=audio filter
//   - getVideoTracks()    — kind=video filter
//
// We DO NOT polyfill globalThis.MediaStream because the inboundStream
// code-path (the one lvs-client v0.3.3+ takes for remote producers)
// uses the receiver-supplied stream directly without ever constructing
// a fresh one.
class FakeMediaStream {
  constructor(tracks = []) {
    this._tracks = [];
    for (const t of tracks) this.addTrack(t);
  }
  addTrack(t) {
    if (this._tracks.includes(t)) return;
    this._tracks.push(t);
  }
  getTracks() { return [...this._tracks]; }
  getAudioTracks() { return this._tracks.filter((t) => t.kind === 'audio'); }
  getVideoTracks() { return this._tracks.filter((t) => t.kind === 'video'); }
}

// ── Test fixtures ──────────────────────────────────────────────────────

/** Construct a remote LvsParticipant with one audio LvsTrack on a
 *  shared inbound MediaStream (the v0.3.3+ contract). */
function makeAudioOnlyParticipant() {
  const audioMst = new FakeMediaStreamTrack('audio');
  const inbound = new FakeMediaStream([audioMst]);
  const audioLvs = new LvsTrack({
    mediaStreamTrack: audioMst,
    kind: 'audio',
    isLocal: false,
    participantId: 'alice',
    pc: new FakeRTCPeerConnection(),
    inboundStream: inbound,
  });
  const participant = new LvsParticipant({
    id: 'alice',
    isLocal: false,
    channelArn: 'arn:test:audio-first',
  });
  participant._addTrack(audioLvs);
  return { participant, audioMst, audioLvs, inbound };
}

// ── Tests ───────────────────────────────────────────────────────────────

test('SessionMember.tracks[] carries the audio track from t=0 (no video required)', () => {
  const { participant, audioMst } = makeAudioOnlyParticipant();
  const view = buildMemberView({
    lvsParticipant: participant,
    displayName: 'Alice',
    memberId: 'alice-member',
    userId: 'alice',
    isOwner: false,
    firstSeenAt: 0,
    now: 1000,
    streams: [],
  });
  assert.equal(view.tracks.length, 1, 'exactly one SessionTrack');
  assert.equal(view.tracks[0].kind, 'audio', 'kind=audio preserved');
  assert.equal(view.tracks[0].mediaStreamTrack, audioMst,
    'mediaStreamTrack identity preserved — consumer can bind srcObject directly');
});

test('HangoutParticipant.streams[0] carries the inbound MediaStream with audio track', () => {
  const { participant, audioMst, inbound } = makeAudioOnlyParticipant();
  const partView = buildParticipantView({
    lvsParticipant: participant,
    displayName: 'Alice',
    localScreenStream: null,
    firstSeenAt: 0,
    now: 1000,
  });

  assert.equal(partView.streams.length, 1,
    'streams[0] populated — consumer has somewhere to set srcObject');
  assert.strictEqual(partView.streams[0], inbound,
    'preserves the inbound receiver-stream identity (not a hand-built wrapper)');
  assert.equal(partView.streams[0].getAudioTracks().length, 1,
    'audio track is in the stream — playback works at t=0');
  assert.strictEqual(partView.streams[0].getAudioTracks()[0], audioMst);
  assert.equal(partView.streams[0].getVideoTracks().length, 0,
    'no video yet — that is the contract we are proving');
});

test('hasAudio = true, hasVideo = false in the cold-WHEP audio-only window', () => {
  // The flags drive consumer-side render decisions (Avatar vs <video>).
  // bug class #3 is what happens when these flags say "yes audio" but
  // the consumer hasn't wired srcObject. The SDK contract here MUST
  // be: hasAudio=true when an enabled+live audio track is present.
  const { participant } = makeAudioOnlyParticipant();
  const partView = buildParticipantView({
    lvsParticipant: participant,
    displayName: 'Alice',
    localScreenStream: null,
    firstSeenAt: 0,
    now: 1000,
  });
  assert.equal(partView.hasAudio, true, 'hasAudio reads true from t=0');
  assert.equal(partView.hasVideo, false);
});

test('SessionMember view receives the streams array from the participant view (Wave 6 plumbing)', () => {
  // useLVSHangout builds the participant view first, then passes its
  // `streams` into buildMemberView. Proves the plumbing carries the
  // audio-only stream through to the canonical SessionMember surface.
  const { participant, inbound } = makeAudioOnlyParticipant();
  const partView = buildParticipantView({
    lvsParticipant: participant,
    displayName: 'Alice',
    localScreenStream: null,
    firstSeenAt: 0,
    now: 1000,
  });
  const memberView = buildMemberView({
    lvsParticipant: participant,
    displayName: 'Alice',
    memberId: 'alice-member',
    userId: 'alice',
    isOwner: false,
    firstSeenAt: 0,
    now: 1000,
    streams: partView.streams,
  });
  assert.equal(memberView.streams.length, 1);
  assert.strictEqual(memberView.streams[0], inbound,
    'SessionMember.streams[0] === the participant view stream (no re-wrap)');
});

test('VIDEO ARRIVES LATER — same inbound stream gains the video track (no new srcObject needed)', () => {
  // Locks the contract: a participant that started audio-only and
  // later receives a video producer ends up with BOTH tracks on the
  // same inbound stream. Consumers that already set srcObject on the
  // audio-only stream do NOT need to re-bind — the new track flows
  // through the existing receiver stream automatically.
  //
  // This is why the receiver-stream preference in buildParticipantView
  // matters — a hand-built wrapper would force the consumer to re-bind
  // srcObject every time a new kind arrives, which is exactly the
  // class of bug that a923d6b had to defend against.
  const { participant, inbound } = makeAudioOnlyParticipant();
  const partViewBefore = buildParticipantView({
    lvsParticipant: participant,
    displayName: 'Alice',
    localScreenStream: null,
    firstSeenAt: 0,
    now: 1000,
  });
  assert.equal(partViewBefore.streams[0].getVideoTracks().length, 0);

  // Video producer arrives a few seconds later — same inbound stream.
  const videoMst = new FakeMediaStreamTrack('video');
  inbound.addTrack(videoMst);
  const videoLvs = new LvsTrack({
    mediaStreamTrack: videoMst,
    kind: 'video',
    isLocal: false,
    participantId: 'alice',
    pc: new FakeRTCPeerConnection(),
    inboundStream: inbound,
  });
  participant._addTrack(videoLvs);

  const partViewAfter = buildParticipantView({
    lvsParticipant: participant,
    displayName: 'Alice',
    localScreenStream: null,
    firstSeenAt: 0,
    now: 2000,
  });
  assert.strictEqual(partViewAfter.streams[0], inbound,
    'still the same MediaStream identity — consumers do not need to re-bind srcObject');
  assert.equal(partViewAfter.streams[0].getAudioTracks().length, 1,
    'audio still there');
  assert.equal(partViewAfter.streams[0].getVideoTracks().length, 1,
    'video now there');
  assert.equal(partViewAfter.hasAudio, true);
  assert.equal(partViewAfter.hasVideo, true);
});

test('SessionMember.tracks[] also gains the video SessionTrack after video arrives', () => {
  // Symmetric to the previous test on the SessionMember view side.
  const { participant, inbound } = makeAudioOnlyParticipant();
  const videoMst = new FakeMediaStreamTrack('video');
  inbound.addTrack(videoMst);
  participant._addTrack(new LvsTrack({
    mediaStreamTrack: videoMst,
    kind: 'video',
    isLocal: false,
    participantId: 'alice',
    pc: new FakeRTCPeerConnection(),
    inboundStream: inbound,
  }));

  const memberView = buildMemberView({
    lvsParticipant: participant,
    displayName: 'Alice',
    memberId: 'alice-member',
    userId: 'alice',
    isOwner: false,
    firstSeenAt: 0,
    now: 2000,
    streams: [inbound],
  });
  assert.equal(memberView.tracks.length, 2);
  const kinds = new Set(memberView.tracks.map((t) => t.kind));
  assert.ok(kinds.has('audio'));
  assert.ok(kinds.has('video'));
});
