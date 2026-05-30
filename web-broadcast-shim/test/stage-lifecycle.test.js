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

// Minimal MediaStream stub so subscriber/refreshStrategy code paths don't
// ReferenceError when triggered by tests that simulate WS frames.
global.MediaStream = class MockMediaStream {
  constructor(tracks = []) { this._tracks = [...tracks]; }
  addTrack(t) { if (!this._tracks.includes(t)) this._tracks.push(t); }
  getTracks() { return this._tracks.slice(); }
  getVideoTracks() { return this._tracks.filter((t) => t && t.kind === 'video'); }
  getAudioTracks() { return this._tracks.filter((t) => t && t.kind === 'audio'); }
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
    StageEvents,
    SubscribeType,
    IVSBroadcastClient,
    STANDARD_LANDSCAPE,
    decodeJwt,
    default: defaultExport,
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

  // ── AWS surface parity (added for ui-components / VNL consumers) ─────────

  if (await runTest('LocalStageStream: mediaStreamTrack property mirrors getMediaStreamTrack()', () => {
    const t = { enabled: true, kind: 'video' };
    const lss = new LocalStageStream(t);
    // VNL/ui-components read .mediaStreamTrack directly; AWS exposes it.
    assert.strictEqual(lss.mediaStreamTrack, t);
    assert.strictEqual(lss.getMediaStreamTrack(), t);
  })) pass++; else fail++;

  if (await runTest('StageEvents: includes STAGE_PARTICIPANT_JOINED', () => {
    assert.strictEqual(StageEvents.STAGE_PARTICIPANT_JOINED, 'stageParticipantJoined');
  })) pass++; else fail++;

  if (await runTest('Stage: STAGE_PARTICIPANT_JOINED fires on first producer.added', () => {
    // Opt out of auto-subscribe so the WS handler path doesn't try to build
    // an RTCPeerConnection / MediaStream that we don't care about here.
    const stage = new Stage('fake-token', {
      shouldSubscribeToParticipant: () => SubscribeType.NONE,
    });
    stage._connectionState = StageConnectionState.CONNECTED;
    const joined = [];
    const published = [];
    stage.on(StageEvents.STAGE_PARTICIPANT_JOINED, (p) => joined.push(p.id));
    stage.on(StageEvents.STAGE_PARTICIPANT_PUBLISHED, (p) => published.push(p.id));

    // Simulate two producer.added frames for the same participant (e.g. camera then screen).
    stage._handleWsMessage({ type: 'producer.added', participantId: 'remote-1', kind: 'video' });
    stage._handleWsMessage({ type: 'producer.added', participantId: 'remote-1', kind: 'audio' });

    assert.deepStrictEqual(joined, ['remote-1'], 'JOINED fires once per participant');
    assert.deepStrictEqual(published, ['remote-1', 'remote-1'], 'PUBLISHED fires per producer');
  })) pass++; else fail++;

  if (await runTest('Stage: refreshStrategy is a no-op when not publishing', () => {
    const stage = new Stage('fake-token', {
      stageStreamsToPublish: () => [],
      shouldPublishParticipant: () => true,
      shouldSubscribeToParticipant: () => SubscribeType.AUDIO_VIDEO,
    });
    // Should not throw when _publisherPc is null.
    stage.refreshStrategy();
  })) pass++; else fail++;

  if (await runTest('Stage: refreshStrategy replaces sender tracks by kind', () => {
    const replaced = [];
    // Shared instance — same object identity means refreshStrategy should skip.
    const existingAudioTrack = { kind: 'audio', _id: 'existing-audio', enabled: true };
    const fakeVideoSender = {
      track: { kind: 'video', _id: 'old-video' },
      replaceTrack(t) { replaced.push({ kind: 'video', next: t && t._id }); return Promise.resolve(); },
    };
    const fakeAudioSender = {
      track: existingAudioTrack,
      replaceTrack(t) { replaced.push({ kind: 'audio', next: t && t._id }); return Promise.resolve(); },
    };
    const fakePc = {
      getSenders: () => [fakeVideoSender, fakeAudioSender],
      addTrack() { throw new Error('should not addTrack when replacement covers all kinds'); },
    };

    const newVideoTrack = { kind: 'video', _id: 'new-video', enabled: true };
    const stage = new Stage('fake-token', {
      stageStreamsToPublish: () => [
        new LocalStageStream(newVideoTrack),
        new LocalStageStream(existingAudioTrack), // same object → no replace
      ],
      shouldPublishParticipant: () => true,
      shouldSubscribeToParticipant: () => SubscribeType.NONE,
    });
    stage._publisherPc = fakePc;

    stage.refreshStrategy();

    // Video sender got replaced (different track object); audio sender shares
    // the same track instance — refreshStrategy must skip the no-op replace.
    const videoCall = replaced.find((c) => c.kind === 'video');
    assert.strictEqual(videoCall && videoCall.next, 'new-video', 'video track replaced');
    const audioCall = replaced.find((c) => c.kind === 'audio');
    assert.strictEqual(audioCall, undefined, 'audio sender unchanged — no replaceTrack');
  })) pass++; else fail++;

  if (await runTest('Stage: join() with no endpoint + no window throws clear error', async () => {
    const stage = new Stage('fake-token', {});
    let threw = false;
    try {
      await stage.join();
    } catch (err) {
      threw = true;
      assert.ok(/endpoint|window\.location/.test(err.message), 'error mentions endpoint or window.location');
    }
    assert.strictEqual(threw, true, 'should throw when no endpoint and no window');
  })) pass++; else fail++;

  if (await runTest('Stage: join() defaults endpoint to window.location.origin', async () => {
    // Install a fake window for this test only.
    const prevWindow = global.window;
    global.window = { location: { origin: 'https://lvs.example.com' } };
    try {
      const stage = new Stage('fake-token', {});
      await stage.join();
      assert.strictEqual(stage._endpoint, 'https://lvs.example.com');
      assert.strictEqual(stage._connectionState, StageConnectionState.CONNECTED);
      await stage.leave();
    } finally {
      if (prevWindow === undefined) delete global.window;
      else global.window = prevWindow;
    }
  })) pass++; else fail++;

  if (await runTest('Stage: WS URL is channel-scoped when JWT has arn claim', async () => {
    // Build a JWT with an `arn` claim so _channelArn() resolves.
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ arn: 'arn:lvs:channel:abc-123', participantId: 'p-1' })).toString('base64url');
    const token = `${header}.${payload}.sig`;

    const prevWindow = global.window;
    global.window = { location: { origin: 'https://lvs.example.com' } };
    try {
      const stage = new Stage(token, {});
      await stage.join();
      assert.ok(stage._wsUrl.startsWith('wss://lvs.example.com/api/channels/'), `expected /api/channels/ prefix, got ${stage._wsUrl}`);
      assert.ok(stage._wsUrl.endsWith('/ws'), `expected /ws suffix, got ${stage._wsUrl}`);
      assert.ok(stage._wsUrl.includes(encodeURIComponent('arn:lvs:channel:abc-123')), 'arn should be URL-encoded in ws path');

      // WHIP URL should also be channel-scoped.
      const whipUrl = stage._buildUrl('/whip');
      assert.ok(whipUrl.includes('/api/channels/'), `whip URL should include /api/channels/, got ${whipUrl}`);
      assert.ok(whipUrl.endsWith('/whip'), `whip URL should end in /whip, got ${whipUrl}`);

      await stage.leave();
    } finally {
      if (prevWindow === undefined) delete global.window;
      else global.window = prevWindow;
    }
  })) pass++; else fail++;

  // ── IVSBroadcastClient (RTMP stub) ───────────────────────────────────────

  if (await runTest('IVSBroadcastClient.create returns a stub that throws on startBroadcast', () => {
    const client = IVSBroadcastClient.create({
      streamConfig: STANDARD_LANDSCAPE,
      ingestEndpoint: 'rtmps://ingest.example.com',
    });
    let threw = false;
    try { client.startBroadcast('stream-key'); }
    catch (err) {
      threw = true;
      assert.ok(/NOT implemented|WHIP/.test(err.message), 'error should explain shim limitation');
    }
    assert.strictEqual(threw, true, 'startBroadcast should throw');
    // stopBroadcast is a deliberate no-op so cleanup paths don't crash.
    client.stopBroadcast();
  })) pass++; else fail++;

  if (await runTest('STANDARD_LANDSCAPE is a usable preset shape', () => {
    assert.ok(STANDARD_LANDSCAPE.maxResolution, 'has maxResolution');
    assert.strictEqual(STANDARD_LANDSCAPE.maxResolution.width, 1280);
    assert.strictEqual(STANDARD_LANDSCAPE.__shim, true, 'marked as shim-provided');
  })) pass++; else fail++;

  if (await runTest('default export exposes IVSBroadcastClient + Stage helpers', () => {
    // Mirrors AWS: `import IVSBroadcastClient, { Stage } from '...'`.
    assert.strictEqual(typeof defaultExport.create, 'function', 'default has .create');
    assert.strictEqual(defaultExport.STANDARD_LANDSCAPE, STANDARD_LANDSCAPE);
    assert.strictEqual(defaultExport.Stage, Stage);
    assert.strictEqual(defaultExport.LocalStageStream, LocalStageStream);
  })) pass++; else fail++;

  // ── hub#993 — active-speaker (audioLevel) + :screen parity ───────────────

  if (await runTest('StageEvents.STAGE_PARTICIPANT_AUDIO_LEVEL is exported', () => {
    assert.strictEqual(StageEvents.STAGE_PARTICIPANT_AUDIO_LEVEL, 'stageParticipantAudioLevel');
  })) pass++; else fail++;

  if (await runTest('_startAudioLevelMonitor emits STAGE_PARTICIPANT_AUDIO_LEVEL at ~1Hz from getStats()', async () => {
    const stage = new Stage('fake-token', {});

    // Mock subscriber with a getStats-capable pc. forEach-iterable Map
    // mirrors the real RTCStatsReport shape.
    const reports = new Map([
      ['inb-audio', { type: 'inbound-rtp', kind: 'audio', audioLevel: 0.42 }],
      ['inb-video', { type: 'inbound-rtp', kind: 'video' }],
    ]);
    const subscriber = {
      info: { id: 'remote-1', isScreenShare: false, sourceParticipantId: 'remote-1' },
      pc: { getStats: async () => reports },
      audioLevelTimer: null,
    };

    const levels = [];
    stage.addEventListener(StageEvents.STAGE_PARTICIPANT_AUDIO_LEVEL, (participant, level) => {
      levels.push({ id: participant.id, level });
    });

    stage._startAudioLevelMonitor(subscriber);
    assert.notStrictEqual(subscriber.audioLevelTimer, null, 'timer should be installed');

    // Wait one sample window (~1100ms) for the interval to fire.
    await new Promise((r) => setTimeout(r, 1100));

    clearInterval(subscriber.audioLevelTimer);
    subscriber.audioLevelTimer = null;

    assert.ok(levels.length >= 1, `expected ≥1 emit, got ${levels.length}`);
    assert.strictEqual(levels[0].id, 'remote-1');
    assert.strictEqual(levels[0].level, 0.42);
  })) pass++; else fail++;

  if (await runTest('_startAudioLevelMonitor is no-op for video-only subscribers (no audioLevel in stats)', async () => {
    const stage = new Stage('fake-token', {});
    const videoOnlyReports = new Map([
      ['inb-video', { type: 'inbound-rtp', kind: 'video' }],
    ]);
    const subscriber = {
      info: { id: 'remote-2' },
      pc: { getStats: async () => videoOnlyReports },
      audioLevelTimer: null,
    };
    const levels = [];
    stage.addEventListener(StageEvents.STAGE_PARTICIPANT_AUDIO_LEVEL, (_p, level) => {
      levels.push(level);
    });
    stage._startAudioLevelMonitor(subscriber);
    await new Promise((r) => setTimeout(r, 1100));
    clearInterval(subscriber.audioLevelTimer);
    subscriber.audioLevelTimer = null;
    assert.strictEqual(levels.length, 0, 'should not emit when no audioLevel stat present');
  })) pass++; else fail++;

  if (await runTest('_teardownSubscriber clears audioLevelTimer', () => {
    const stage = new Stage('fake-token', {});
    const subscriber = {
      info: { id: 'remote-3' },
      pc: { close() {}, getStats: async () => new Map() },
      audioLevelTimer: setInterval(() => {}, 60000),
      reconnectTimer: null,
      resource: null,
      stream: null,
    };
    assert.notStrictEqual(subscriber.audioLevelTimer, null);
    stage._teardownSubscriber('remote-3', subscriber);
    assert.strictEqual(subscriber.audioLevelTimer, null, 'audioLevelTimer should be cleared on teardown');
  })) pass++; else fail++;

  if (await runTest('normalizeParticipant marks `${id}:screen` as isScreenShare with sourceParticipantId set', async () => {
    // The shim's WS handler runs producer.added → normalizeParticipant →
    // STAGE_PARTICIPANT_JOINED + STAGE_PARTICIPANT_PUBLISHED. We exercise
    // the same path via Stage._handleWsMessage to prove the discriminator
    // reaches consumer event handlers. Disable auto-subscribe so the
    // mock RTCPeerConnection doesn't have to implement addTransceiver.
    const stage = new Stage('fake-token', {
      shouldSubscribeToParticipant: () => false,
    });
    const events = { joined: [], published: [], unpublished: [] };
    stage.addEventListener(StageEvents.STAGE_PARTICIPANT_JOINED, (info) => events.joined.push(info));
    stage.addEventListener(StageEvents.STAGE_PARTICIPANT_PUBLISHED, (info) => events.published.push(info));
    stage.addEventListener(StageEvents.STAGE_PARTICIPANT_UNPUBLISHED, (info) => events.unpublished.push(info));

    // First publish: camera track for user "alice".
    stage._handleWsMessage({
      type: 'producer.added',
      producerId: 'p-camera',
      participantId: 'alice',
    });
    // Second publish: same user adds a screen-share. Arrives as a distinct
    // participant `alice:screen` per the SFU msid-colon contract.
    stage._handleWsMessage({
      type: 'producer.added',
      producerId: 'p-screen',
      participantId: 'alice:screen',
    });

    assert.strictEqual(events.joined.length, 2, 'two distinct participants joined (camera + screen)');
    assert.strictEqual(events.joined[0].id, 'alice');
    assert.strictEqual(events.joined[0].isScreenShare, false);
    assert.strictEqual(events.joined[0].sourceParticipantId, 'alice');
    assert.strictEqual(events.joined[1].id, 'alice:screen');
    assert.strictEqual(events.joined[1].isScreenShare, true, ':screen suffix flagged as screen-share');
    assert.strictEqual(events.joined[1].sourceParticipantId, 'alice',
      'screen-share carries the base participantId so consumers can group both tiles under one human');

    // Tearing down the screen-share emits unpublished on the :screen
    // participant only — the camera stays.
    stage._handleWsMessage({
      type: 'producer.removed',
      producerId: 'p-screen',
      participantId: 'alice:screen',
    });
    assert.strictEqual(events.unpublished.length, 1);
    assert.strictEqual(events.unpublished[0].id, 'alice:screen');
    assert.strictEqual(events.unpublished[0].isScreenShare, true);
  })) pass++; else fail++;

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
