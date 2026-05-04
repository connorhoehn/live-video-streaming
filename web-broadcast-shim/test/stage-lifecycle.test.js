/**
 * Unit tests for web-broadcast-shim Stage lifecycle (hub#353).
 *
 * Tests cover:
 *  - Helper functions (decodeJwt, URL builders)
 *  - Stage state transitions (mocked browser APIs)
 *  - Event emission
 *  - LocalStageStream mute/unmute
 *
 * NOTE: Full integration tests (WHIP/WHEP publish/subscribe with real
 * RTCPeerConnection + WebSocket) require a browser harness and are covered by
 * test/smoke.html. These unit tests mock browser APIs to verify state logic.
 */

import assert from 'assert';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Mock browser globals for Stage instantiation in Node.js.
// RTCPeerConnection, WebSocket, and fetch are minimal stubs — not functional.
global.RTCPeerConnection = class MockRTCPeerConnection {
  constructor() {
    this.localDescription = null;
    this.remoteDescription = null;
    this.connectionState = 'new';
    this.iceConnectionState = 'new';
    this._listeners = new Map();
  }
  addEventListener(type, handler) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(handler);
  }
  async createOffer() {
    return { type: 'offer', sdp: 'mock-offer-sdp' };
  }
  async setLocalDescription(desc) {
    this.localDescription = desc;
  }
  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
  }
  addTrack() {}
  close() {
    this.connectionState = 'closed';
  }
  _triggerEvent(type) {
    const handlers = this._listeners.get(type) || [];
    for (const h of handlers) h();
  }
};

global.WebSocket = class MockWebSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0; // CONNECTING
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    // Simulate async open
    setTimeout(() => {
      this.readyState = 1; // OPEN
      if (this.onopen) this.onopen();
    }, 10);
  }
  send() {}
  close() {
    this.readyState = 3; // CLOSED
    if (this.onclose) this.onclose();
  }
};

global.fetch = async () => {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: { get: () => null },
    text: async () => 'mock-answer-sdp',
  };
};

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

async function main() {
  const mod = await import(path.resolve(__dirname, '../src/index.js'));
  const {
    Stage,
    LocalStageStream,
    StageConnectionState,
    StageParticipantPublishState,
    StageParticipantSubscribeState,
    decodeJwt,
  } = mod;

  console.log('\n=== web-broadcast-shim Stage lifecycle (hub#353) ===');
  let pass = 0, fail = 0;

  // ── Helper function tests ────────────────────────────────────────────────

  if (await runTest('decodeJwt: valid token', () => {
    const token = [
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'eyJhcm4iOiJhcm46dGVzdCIsInN1YiI6InVzZXItMTIzIn0',
      'sig',
    ].join('.');
    const claims = decodeJwt(token);
    assert.strictEqual(claims.arn, 'arn:test');
    assert.strictEqual(claims.sub, 'user-123');
  })) pass++; else fail++;

  if (await runTest('decodeJwt: invalid token returns null', () => {
    assert.strictEqual(decodeJwt(null), null);
    assert.strictEqual(decodeJwt('not-a-jwt'), null);
    assert.strictEqual(decodeJwt('one.two'), null); // valid format but bad base64
  })) pass++; else fail++;

  // ── LocalStageStream tests ───────────────────────────────────────────────

  if (await runTest('LocalStageStream: mute/unmute toggles track.enabled', () => {
    const mockTrack = { enabled: true, kind: 'video' };
    const stream = new LocalStageStream(mockTrack);
    assert.strictEqual(stream.isMuted, false, 'initially unmuted');
    assert.strictEqual(mockTrack.enabled, true);

    stream.setMuted(true);
    assert.strictEqual(stream.isMuted, true);
    assert.strictEqual(mockTrack.enabled, false, 'track should be disabled when muted');

    stream.setMuted(false);
    assert.strictEqual(stream.isMuted, false);
    assert.strictEqual(mockTrack.enabled, true, 'track should be enabled when unmuted');
  })) pass++; else fail++;

  if (await runTest('LocalStageStream: constructor with disabled track sets muted=true', () => {
    const mockTrack = { enabled: false, kind: 'audio' };
    const stream = new LocalStageStream(mockTrack);
    assert.strictEqual(stream.isMuted, true, 'should detect initial disabled state');
  })) pass++; else fail++;

  if (await runTest('LocalStageStream: getMediaStreamTrack returns original track', () => {
    const mockTrack = { enabled: true, kind: 'video', id: 'track-1' };
    const stream = new LocalStageStream(mockTrack);
    assert.strictEqual(stream.getMediaStreamTrack(), mockTrack);
  })) pass++; else fail++;

  // ── Stage construction and state ─────────────────────────────────────────

  if (await runTest('Stage: constructor decodes JWT and sets initial state', () => {
    const token = [
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'eyJhcm4iOiJhcm46Y2hhbm5lbDoxMjMiLCJwYXJ0aWNpcGFudElkIjoicC0xIn0',
      'sig',
    ].join('.');
    const stage = new Stage(token, {});
    // Internal state checks (Stage doesn't expose _tokenClaims, but we can
    // verify construction doesn't throw and state is DISCONNECTED)
    assert.strictEqual(stage._connectionState, StageConnectionState.DISCONNECTED);
    assert.strictEqual(stage._publishState, StageParticipantPublishState.NOT_PUBLISHED);
  })) pass++; else fail++;

  if (await runTest('Stage: addEventListener/removeEventListener', () => {
    const stage = new Stage('fake-token', {});
    let eventFired = false;
    const handler = () => { eventFired = true; };

    stage.addEventListener('test-event', handler);
    stage._emit('test-event');
    assert.strictEqual(eventFired, true, 'event should fire');

    eventFired = false;
    stage.removeEventListener('test-event', handler);
    stage._emit('test-event');
    assert.strictEqual(eventFired, false, 'event should not fire after removal');
  })) pass++; else fail++;

  if (await runTest('Stage: _setConnectionState emits STAGE_CONNECTION_STATE_CHANGED', () => {
    const stage = new Stage('fake-token', {});
    let emittedState = null;
    stage.addEventListener('stageConnectionStateChanged', (state) => {
      emittedState = state;
    });

    stage._setConnectionState(StageConnectionState.CONNECTING);
    assert.strictEqual(emittedState, StageConnectionState.CONNECTING);
    assert.strictEqual(stage._connectionState, StageConnectionState.CONNECTING);
  })) pass++; else fail++;

  // ── Stage lifecycle: leave() ─────────────────────────────────────────────

  if (await runTest('Stage: leave() clears reconnect timers', async () => {
    const stage = new Stage('fake-token', {});
    stage._connectionState = StageConnectionState.CONNECTED; // simulate connected state
    // Simulate reconnect timers being set
    const timer1 = setTimeout(() => {}, 10000);
    const timer2 = setTimeout(() => {}, 10000);
    stage._publisherReconnectTimer = timer1;
    stage._wsReconnectTimer = timer2;

    await stage.leave();

    // Verify timers were cleared (no way to check timer state, but they should be null)
    assert.strictEqual(stage._publisherReconnectTimer, null, 'publisher reconnect timer cleared');
    assert.strictEqual(stage._wsReconnectTimer, null, 'ws reconnect timer cleared');
    assert.strictEqual(stage._connectionState, StageConnectionState.DISCONNECTED);

    // Clean up in case leave() didn't clear them
    clearTimeout(timer1);
    clearTimeout(timer2);
  })) pass++; else fail++;

  if (await runTest('Stage: leave() when already DISCONNECTED is no-op', async () => {
    const stage = new Stage('fake-token', {});
    assert.strictEqual(stage._connectionState, StageConnectionState.DISCONNECTED);

    await stage.leave(); // should not throw

    assert.strictEqual(stage._connectionState, StageConnectionState.DISCONNECTED);
  })) pass++; else fail++;

  // ── Stage error handling ─────────────────────────────────────────────────

  if (await runTest('Stage: _handlePublisherConnectionLoss does not loop when in PUBLISH_ERROR', () => {
    const stage = new Stage('fake-token', {});
    stage._publishState = StageParticipantPublishState.PUBLISH_ERROR;
    stage._connectionState = StageConnectionState.CONNECTED;
    stage._publisherPc = { connectionState: 'failed' }; // simulate failed PC

    stage._handlePublisherConnectionLoss();

    assert.strictEqual(stage._publisherReconnectTimer, null, 'should not schedule reconnect when in error state');
  })) pass++; else fail++;

  if (await runTest('Stage: _handlePublisherConnectionLoss does not reconnect when DISCONNECTED', () => {
    const stage = new Stage('fake-token', {});
    stage._connectionState = StageConnectionState.DISCONNECTED;
    stage._publisherPc = { connectionState: 'failed' };
    stage._localStream = {}; // mock stream

    stage._handlePublisherConnectionLoss();

    assert.strictEqual(stage._publisherReconnectTimer, null, 'should not reconnect when stage is disconnected');
  })) pass++; else fail++;

  if (await runTest('Stage: _handlePublisherConnectionLoss schedules reconnect when CONNECTED', () => {
    const stage = new Stage('fake-token', {});
    stage._connectionState = StageConnectionState.CONNECTED;
    stage._publishState = StageParticipantPublishState.PUBLISHED;
    stage._publisherPc = { connectionState: 'failed' };
    stage._localStream = {}; // mock stream

    stage._handlePublisherConnectionLoss();

    assert.notStrictEqual(stage._publisherReconnectTimer, null, 'should schedule reconnect');
    clearTimeout(stage._publisherReconnectTimer); // cleanup
  })) pass++; else fail++;

  if (await runTest('Stage: _handleSubscriberConnectionLoss does not reconnect when in SUBSCRIBE_ERROR', () => {
    const stage = new Stage('fake-token', {});
    const participantId = 'remote-1';
    stage._subscribers.set(participantId, {
      subscribeState: StageParticipantSubscribeState.SUBSCRIBE_ERROR,
      info: { id: participantId },
      pc: {},
      stream: null,
      reconnectTimer: null,
    });
    stage._connectionState = StageConnectionState.CONNECTED;

    stage._handleSubscriberConnectionLoss(participantId);

    const sub = stage._subscribers.get(participantId);
    assert.strictEqual(sub.reconnectTimer, null, 'should not schedule reconnect when in error state');
  })) pass++; else fail++;

  // ── Edge cases ───────────────────────────────────────────────────────────

  if (await runTest('Stage: join() throws when endpoint is missing', async () => {
    const stage = new Stage('fake-token', {});
    let threw = false;
    try {
      await stage.join({});
    } catch (err) {
      threw = true;
      assert.ok(err.message.includes('endpoint'), 'error should mention endpoint');
    }
    assert.strictEqual(threw, true, 'join without endpoint should throw');
  })) pass++; else fail++;

  if (await runTest('Stage: publish() throws when MediaStream is missing', async () => {
    const stage = new Stage('fake-token', {});
    let threw = false;
    try {
      await stage.publish(null);
    } catch (err) {
      threw = true;
      assert.ok(err.message.includes('MediaStream'), 'error should mention MediaStream');
    }
    assert.strictEqual(threw, true, 'publish without stream should throw');
  })) pass++; else fail++;

  if (await runTest('Stage: unpublish() when not publishing is no-op', async () => {
    const stage = new Stage('fake-token', {});
    assert.strictEqual(stage._publisherPc, null);

    await stage.unpublish(); // should not throw

    assert.strictEqual(stage._publishState, StageParticipantPublishState.NOT_PUBLISHED);
  })) pass++; else fail++;

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
