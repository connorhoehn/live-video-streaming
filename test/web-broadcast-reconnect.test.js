/**
 * Unit tests for web-broadcast-shim RTCPeerConnection health monitoring + auto-reconnect (hub#274).
 *
 * Mocks RTCPeerConnection to simulate connection failures and verifies
 * that the Stage class triggers re-publish / re-subscribe.
 */

'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');

// Minimal RTCPeerConnection mock
class MockRTCPeerConnection extends EventEmitter {
  constructor() {
    super();
    this.connectionState = 'new';
    this.iceConnectionState = 'new';
    this.iceGatheringState = 'new';
    this.localDescription = null;
    this._transceivers = [];
    this.ontrack = null;
  }
  addTrack(_track, _stream) { /* noop */ }
  addTransceiver(_kind, _opts) { this._transceivers.push({ kind: _kind }); }
  async createOffer() { return { type: 'offer', sdp: 'mock-offer' }; }
  async createAnswer() { return { type: 'answer', sdp: 'mock-answer' }; }
  async setLocalDescription(desc) {
    this.localDescription = desc;
    // Simulate immediate ICE gathering completion.
    this.iceGatheringState = 'complete';
    setImmediate(() => {
      this.emit('icegatheringstatechange');
      this._fireHandlers('icegatheringstatechange');
    });
  }
  async setRemoteDescription(_desc) { /* noop */ }
  close() { this.connectionState = 'closed'; }

  // DOM-style addEventListener (maps to EventEmitter.on)
  addEventListener(type, handler) {
    this.on(type, handler);
  }
  removeEventListener(type, handler) {
    this.off(type, handler);
  }

  // Fire both direct handlers (onXXX) and addEventListener listeners
  _fireHandlers(eventType) {
    const handlerName = 'on' + eventType;
    if (this[handlerName] && typeof this[handlerName] === 'function') {
      this[handlerName]();
    }
  }

  // Simulate connection state change
  _setConnectionState(state) {
    this.connectionState = state;
    this.emit('connectionstatechange');
    this._fireHandlers('connectionstatechange');
  }
  _setIceConnectionState(state) {
    this.iceConnectionState = state;
    this.emit('iceconnectionstatechange');
    this._fireHandlers('iceconnectionstatechange');
  }
}

// Minimal WebSocket mock
class MockWebSocket extends EventEmitter {
  constructor(_url) {
    super();
    this.readyState = 1; // OPEN
    this.onopen = null;
    this.onclose = null;
    this.onerror = null;
    this.onmessage = null;
    // Simulate immediate open.
    setImmediate(() => {
      if (this.onopen) this.onopen();
      this.emit('open');
    });
  }
  send(_data) { /* noop */ }
  close() {
    this.readyState = 3;
    if (this.onclose) this.onclose();
    this.emit('close');
  }
}

// Minimal fetch mock
const mockFetch = async (url, opts) => {
  if (opts && opts.method === 'POST') {
    // WHIP/WHEP POST → return answer SDP + Location header
    return {
      ok: true,
      status: 201,
      headers: {
        get: (name) => (name === 'Location' ? '/resource/abc' : null),
      },
      text: async () => 'mock-answer-sdp',
    };
  }
  if (opts && opts.method === 'DELETE') {
    // DELETE resource → success
    return { ok: true, status: 204 };
  }
  return { ok: false, status: 404 };
};

// Inject mocks into global scope for the ESM module to pick up.
global.RTCPeerConnection = MockRTCPeerConnection;
global.WebSocket = MockWebSocket;
global.fetch = mockFetch;
global.MediaStream = class MockMediaStream {
  constructor() { this._tracks = []; }
  getTracks() { return this._tracks; }
  addTrack(t) { this._tracks.push(t); }
};
global.MediaStreamTrack = class MockMediaStreamTrack {
  constructor(kind) { this.kind = kind; this.enabled = true; }
};

async function main() {
  // Dynamically import the ESM module after mocks are in place.
  const mod = await import('../web-broadcast-shim/src/index.js');
  const { Stage, StageConnectionState, StageEvents } = mod;

  console.log('\n=== web-broadcast-shim connection health (hub#274) ===');
  let pass = 0, fail = 0;

  const tests = [];

  tests.push(['Stage publishes and wires connectionstatechange listener', async () => {
    const token = 'mock-token';
    const stage = new Stage(token, {});
    const stream = new global.MediaStream();
    stream.addTrack(new global.MediaStreamTrack('video'));

    // Join (will open WS, but won't publish until we call it explicitly).
    stage.addEventListener(StageEvents.STAGE_CONNECTION_STATE_CHANGED, () => {});
    await stage.join({ endpoint: 'https://localhost:2020' });
    assert.strictEqual(stage._connectionState, StageConnectionState.CONNECTED);

    await stage.publish(stream);
    assert.ok(stage._publisherPc, 'publisher PC should exist');
    assert.strictEqual(stage._publishState, 'published');

    // Verify that the PC has a connectionstatechange listener.
    const pc = stage._publisherPc;
    const listenerCount = pc.listenerCount('connectionstatechange');
    assert.ok(listenerCount > 0, 'should have connectionstatechange listener');

    await stage.leave();
  }]);

  tests.push(['Publisher PC failure triggers re-publish after 1s', async () => {
    const token = 'mock-token';
    const stage = new Stage(token, {});
    const stream = new global.MediaStream();
    stream.addTrack(new global.MediaStreamTrack('video'));

    await stage.join({ endpoint: 'https://localhost:2020' });
    await stage.publish(stream);

    const originalPc = stage._publisherPc;
    assert.ok(originalPc, 'should have publisher PC');

    // Simulate connection failure.
    originalPc._setConnectionState('failed');

    // Wait 1100ms for debounced re-publish.
    await new Promise((r) => setTimeout(r, 1100));

    // Re-publish should have occurred → new PC.
    assert.ok(stage._publisherPc, 'publisher PC should still exist after reconnect');
    assert.notStrictEqual(stage._publisherPc, originalPc, 'should be a new PC');
    assert.strictEqual(stage._publishState, 'published', 'should be published again');

    await stage.leave();
  }]);

  tests.push(['Subscriber PC failure triggers re-subscribe after 1s', async () => {
    const token = 'mock-token';
    const stage = new Stage(token, {
      shouldSubscribeToParticipant: (_p) => 'audio-video',
    });

    await stage.join({ endpoint: 'https://localhost:2020' });

    // Simulate a participant.published message from the WS.
    const participant = { id: 'remote-1', arn: 'arn:a', attributes: {}, isLocal: false };
    stage._handleWsMessage({
      type: 'producer.added',
      participantId: 'remote-1',
      participant,
    });

    // Wait for async subscribe to complete.
    await new Promise((r) => setTimeout(r, 50));

    const sub = stage._subscribers.get('remote-1');
    assert.ok(sub, 'subscriber should exist');
    assert.ok(sub.pc, 'subscriber PC should exist');

    const originalPc = sub.pc;

    // Simulate connection failure.
    originalPc._setConnectionState('failed');

    // Wait 1100ms for debounced re-subscribe.
    await new Promise((r) => setTimeout(r, 1100));

    const subAfter = stage._subscribers.get('remote-1');
    assert.ok(subAfter, 'subscriber should still exist after reconnect');
    assert.notStrictEqual(subAfter.pc, originalPc, 'should be a new PC');

    await stage.leave();
  }]);

  tests.push(['Leave cancels pending reconnect timers', async () => {
    const token = 'mock-token';
    const stage = new Stage(token, {});
    const stream = new global.MediaStream();
    stream.addTrack(new global.MediaStreamTrack('video'));

    await stage.join({ endpoint: 'https://localhost:2020' });
    await stage.publish(stream);

    const originalPc = stage._publisherPc;
    originalPc._setConnectionState('failed');

    // Immediately leave (before 1s debounce fires).
    await stage.leave();

    // Wait 1100ms — reconnect should NOT have fired.
    await new Promise((r) => setTimeout(r, 1100));

    assert.strictEqual(stage._publisherPc, null, 'publisher PC should be null after leave');
    assert.strictEqual(stage._connectionState, StageConnectionState.DISCONNECTED);
  }]);

  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`PASS  ${name}`);
      pass += 1;
    } catch (err) {
      console.error(`FAIL  ${name}: ${err && err.message}`);
      if (err && err.stack) console.error(err.stack);
      fail += 1;
    }
  }

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
