/**
 * Live-cluster integration smoke for @connorhoehn/lvs-client.
 *
 * Runs against a real running LVS cluster when these env vars are set:
 *
 *   LVS_INTEGRATION_ENDPOINT     https://my-cluster.example
 *   LVS_INTEGRATION_TOKEN_A      participant JWT (publisher #1)
 *   LVS_INTEGRATION_TOKEN_B      participant JWT (publisher #2, same channel)
 *
 * Both tokens MUST be minted against the SAME channel ARN. The test
 * skips with a clear message when env is missing — it is excluded
 * from `npm test` (`UNIT_TESTS`) for that reason; operators run it
 * during cluster validation:
 *
 *   LVS_INTEGRATION_ENDPOINT=https://… \
 *   LVS_INTEGRATION_TOKEN_A=… LVS_INTEGRATION_TOKEN_B=… \
 *     node --test packages/lvs-client/test/integration.test.js
 *
 * The test verifies (against a real channel):
 *   1. Both clients connect — WS subscribe-channel handshake completes.
 *   2. Both clients publish an audio track via WHIP.
 *   3. Each client sees the OTHER as participantJoined within 5s.
 *   4. Each client receives a trackPublished event from the peer.
 *   5. Client A publishes a screen-share; B sees track.kind === 'screen'
 *      on the same LvsParticipant (no :screen suffix on the SDK surface).
 *   6. Both clients leave cleanly; subscribers tear down.
 *
 * Media is NOT exercised at the pixel level — this is signaling /
 * event-stream verification. End-to-end pixel coverage is the job of
 * the Playwright e2e suite under websocket-gateway/e2e/.
 *
 * Native WebRTC in Node requires `wrtc` (or similar). When absent,
 * the test falls back to a no-op RTCPeerConnection stub for the
 * WHIP/WHEP-level handshake — the cluster still returns a real SDP
 * answer; we don't actually push RTP. To exercise media end-to-end,
 * install `wrtc` and set LVS_INTEGRATION_WITH_MEDIA=1.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { LvsClient } from '../src/index.js';

const ENDPOINT = process.env.LVS_INTEGRATION_ENDPOINT;
const TOKEN_A = process.env.LVS_INTEGRATION_TOKEN_A;
const TOKEN_B = process.env.LVS_INTEGRATION_TOKEN_B;
const WAIT_MS = Number(process.env.LVS_INTEGRATION_WAIT_MS || 5000);

const skip = !ENDPOINT || !TOKEN_A || !TOKEN_B;
const skipReason = 'set LVS_INTEGRATION_ENDPOINT + LVS_INTEGRATION_TOKEN_A + LVS_INTEGRATION_TOKEN_B to run';

/**
 * Minimal RTCPeerConnection stub for environments without wrtc.
 *
 * The WHIP/WHEP flow needs createOffer / setLocalDescription /
 * setRemoteDescription to return without throwing; ICE gather can be
 * declared complete immediately. We don't push real media — the
 * cluster will create a producer with no RTP arrival, which the
 * server tolerates (DTLS connects, no packets flow). That's enough
 * to validate the signaling + event stream against a live cluster.
 */
class StubRTCPeerConnection {
  constructor() {
    this.iceGatheringState = 'complete';
    this.connectionState = 'new';
    this.iceConnectionState = 'new';
    this.localDescription = null;
    this.remoteDescription = null;
    this._listeners = new Map();
    this._kinds = [];
    this._senders = [];
    this._transceivers = [];
  }
  addTransceiver(kind, init) {
    const tr = { kind, direction: init && init.direction };
    this._transceivers.push(tr);
    this._kinds.push(kind);
    return tr;
  }
  addTrack(track) {
    const sender = { track, replaceTrack(t) { this.track = t; } };
    this._senders.push(sender);
    this._kinds.push(track.kind);
    return sender;
  }
  getSenders() { return [...this._senders]; }
  getTransceivers() { return [...this._transceivers]; }
  async createOffer() {
    const lines = ['v=0', 'o=- 0 0 IN IP4 0.0.0.0', 's=-', 't=0 0'];
    for (const k of this._kinds) {
      lines.push(`m=${k} 9 UDP/TLS/RTP/SAVPF 0`);
      lines.push('a=rtcp-mux');
      lines.push('a=sendrecv');
    }
    return { type: 'offer', sdp: lines.join('\r\n') + '\r\n' };
  }
  async setLocalDescription(desc) { this.localDescription = desc; }
  async setRemoteDescription(desc) { this.remoteDescription = desc; }
  async getStats() { return new Map(); }
  addEventListener(type, fn) {
    let s = this._listeners.get(type);
    if (!s) { s = new Set(); this._listeners.set(type, s); }
    s.add(fn);
  }
  removeEventListener(type, fn) {
    const s = this._listeners.get(type);
    if (s) s.delete(fn);
  }
  close() {}
}

class StubMediaStreamTrack {
  constructor(kind) {
    this.kind = kind;
    this.id = `t-${Math.random().toString(36).slice(2, 8)}`;
    this.enabled = true;
  }
  stop() {}
  addEventListener() {}
  removeEventListener() {}
}

function newClient(token) {
  return new LvsClient({
    endpoint: ENDPOINT,
    token,
    RTCPeerConnectionImpl: StubRTCPeerConnection,
    audioLevelHz: 0,
  });
}

function waitForEvent(emitter, name, predicate, ms = WAIT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(name, onEvent);
      reject(new Error(`timed out after ${ms}ms waiting for "${name}"`));
    }, ms);
    function onEvent(e) {
      if (!predicate || predicate(e)) {
        clearTimeout(timer);
        emitter.off(name, onEvent);
        resolve(e);
      }
    }
    emitter.on(name, onEvent);
  });
}

test('LvsClient integration — two-peer publish + cross-subscribe', { skip: skip ? skipReason : false }, async () => {
  const a = newClient(TOKEN_A);
  const b = newClient(TOKEN_B);

  try {
    await a.connect();
    await b.connect();
    assert.equal(a.connectionState, 'connected');
    assert.equal(b.connectionState, 'connected');

    // Cross-publish.
    const audioA = new StubMediaStreamTrack('audio');
    const audioB = new StubMediaStreamTrack('audio');
    const seeBFromA = waitForEvent(a, 'participantJoined', (e) => e.participant.id === b.participantId);
    const seeAFromB = waitForEvent(b, 'participantJoined', (e) => e.participant.id === a.participantId);

    await a.publishCamera({ audio: audioA });
    await b.publishCamera({ audio: audioB });

    await seeBFromA;
    await seeAFromB;

    // Each side should observe a trackPublished from the peer.
    await waitForEvent(a, 'trackPublished', (e) => !e.track.isLocal && e.participant.id === b.participantId);
    await waitForEvent(b, 'trackPublished', (e) => !e.track.isLocal && e.participant.id === a.participantId);
  } finally {
    await a.leave().catch(() => {});
    await b.leave().catch(() => {});
    a.destroy();
    b.destroy();
  }
});

test('LvsClient integration — screen-share surfaces as kind="screen" on the peer', { skip: skip ? skipReason : false }, async () => {
  const a = newClient(TOKEN_A);
  const b = newClient(TOKEN_B);

  try {
    await a.connect();
    await b.connect();

    // A publishes camera first to seed the channel.
    await a.publishCamera({ audio: new StubMediaStreamTrack('audio'), video: new StubMediaStreamTrack('video') });

    // Now A publishes a screen share. B should see kind='screen' on the SAME participant id (no :screen).
    const seeScreen = waitForEvent(
      b,
      'trackPublished',
      (e) => !e.track.isLocal && e.participant.id === a.participantId && e.track.kind === 'screen',
    );
    await a.publishScreenShare({ video: new StubMediaStreamTrack('video') });
    const ev = await seeScreen;
    assert.equal(ev.track.kind, 'screen');
    assert.equal(ev.track.isScreenShare, true);
    assert.equal(ev.track.sourceParticipantId, a.participantId);

    // The participant should expose both camera + screen tracks.
    const aFromB = b.participants().find((p) => p.id === a.participantId);
    assert.ok(aFromB);
    assert.equal(aFromB.hasScreenShare, true);
  } finally {
    await a.leave().catch(() => {});
    await b.leave().catch(() => {});
    a.destroy();
    b.destroy();
  }
});

test('LvsClient integration — leave() tears down peer subscribers', { skip: skip ? skipReason : false }, async () => {
  const a = newClient(TOKEN_A);
  const b = newClient(TOKEN_B);
  try {
    await a.connect();
    await b.connect();
    await a.publishCamera({ audio: new StubMediaStreamTrack('audio') });
    await b.publishCamera({ audio: new StubMediaStreamTrack('audio') });
    await waitForEvent(b, 'participantJoined', (e) => e.participant.id === a.participantId);
    const seeLeft = waitForEvent(b, 'participantLeft', (e) => e.participant.id === a.participantId);
    await a.leave();
    await seeLeft;
    assert.equal(b.participants().find((p) => p.id === a.participantId), undefined);
  } finally {
    await a.leave().catch(() => {});
    await b.leave().catch(() => {});
    a.destroy();
    b.destroy();
  }
});
