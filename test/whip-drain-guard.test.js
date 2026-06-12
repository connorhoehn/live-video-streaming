/**
 * Unit test for the WHIP drain guard (Wave 7 Stream 1.2).
 *
 * Validates that a pod in drain state rejects new WHIP publishers with
 * 503 + Retry-After: 15, mirroring the identical guard in whep.js:262-267.
 *
 * Reference: src/api/channels/index.js whipPost() drain guard; WHEP
 * precedent at src/api/channels/whep.js:262-267.
 */

const assert = require('assert');

// ── Minimal valid WHIP SDP offer ─────────────────────────────────────────────

const VALID_WHIP_OFFER = `v=0
o=- 1234567890 1234567890 IN IP4 0.0.0.0
s=-
t=0 0
a=group:BUNDLE 0 1
a=msid-semantic: WMS pub-stream
a=ice-ufrag:pub123
a=ice-pwd:publisherpassword1234567890
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99
a=setup:actpass
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=rtcp:9 IN IP4 0.0.0.0
a=mid:0
a=sendonly
a=rtcp-mux
a=rtpmap:111 opus/48000/2
a=msid:pub-stream pub-audio
a=ssrc:1000 cname:pub
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=rtcp:9 IN IP4 0.0.0.0
a=mid:1
a=sendonly
a=rtcp-mux
a=rtpmap:96 VP8/90000
a=msid:pub-stream pub-video
a=ssrc:2000 cname:pub
`;

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeReq({ headers = {}, params = {}, query = {}, body = '' } = {}) {
  return { method: 'POST', headers, params, query, body };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    set(k, v) { this.headers[k] = v; return this; },
    type(t) { this.headers['Content-Type'] = t; return this; },
    status(code) { this.statusCode = code; return this; },
    send(b) { this.body = b; return this; },
    json(obj) { this.body = obj; return this; },
  };
  return res;
}

function mockChannelStore({ channels = [] } = {}) {
  const map = new Map(channels.map(ch => [ch.arn, ch]));
  return {
    async get(arn) { return map.get(arn) || null; },
    async resolveByKey(key) {
      for (const ch of map.values()) if (ch.streamKey === key) return ch;
      return null;
    },
  };
}

function mockRoomManager() {
  const rooms = new Map();
  return {
    getRoom() { return null; },
    async createRoom({ roomId }) {
      const room = { id: roomId, roomId, participants: new Map() };
      rooms.set(roomId, room);
      return room;
    },
    async joinRoom(roomId, participantId) {
      let room = rooms.get(roomId) || { id: roomId, roomId, participants: new Map() };
      rooms.set(roomId, room);
      const p = { id: participantId, producers: new Map(), metadata: {} };
      room.participants.set(participantId, p);
      return p;
    },
    async leaveRoom() {},
    removeProducer() {},
  };
}

function mockTransportManager() {
  return {
    async createProducerTransport() {
      throw new Error('createProducerTransport should not be called during drain');
    },
  };
}

// ── Test ─────────────────────────────────────────────────────────────────────

async function testWhipDrainGuard503() {
  console.log('  WHIP drain guard: isDraining()=true → 503 + Retry-After: 15, no transport');

  const lifecycle = require('../src/cluster/lifecycle');
  const originalIsDraining = lifecycle.isDraining;

  const arn = 'arn:live:channel:drain-test/ch1';
  const oldAdminToken = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = 'test-admin-token';

  try {
    lifecycle.isDraining = () => true;

    const { makeWhipHandler } = require('../src/api/channels');
    const deps = {
      channelStore: mockChannelStore({ channels: [{ arn, streamKey: 'sk-drain' }] }),
      roomManager: mockRoomManager(),
      transportManager: mockTransportManager(),
    };
    const [whipAuth, whipPost] = makeWhipHandler(deps);

    const req = makeReq({
      params: { arn: encodeURIComponent(arn) },
      body: VALID_WHIP_OFFER,
      headers: { authorization: 'Bearer test-admin-token' },
    });
    const res = makeRes();

    let nextCalled = false;
    await whipAuth(req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, true, 'admin-token auth must pass through to handler');

    await whipPost(req, res);

    assert.strictEqual(res.statusCode, 503, 'should return 503 when pod is draining');
    assert.strictEqual(res.headers['Retry-After'], '15', 'should include Retry-After: 15');
    assert.ok(
      typeof res.body === 'string' && res.body.includes('draining'),
      'body should mention draining',
    );
  } finally {
    lifecycle.isDraining = originalIsDraining;
    if (oldAdminToken === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = oldAdminToken;
  }
}

// ── Runner ────────────────────────────────────────────────────────────────────

(async () => {
  let passed = 0;
  let failed = 0;

  const tests = [
    testWhipDrainGuard503,
  ];

  console.log('WHIP drain guard tests');
  for (const test of tests) {
    try {
      await test();
      console.log(`  ✓ ${test.name}`);
      passed++;
    } catch (err) {
      console.error(`  ✗ ${test.name}`);
      console.error('   ', err.message);
      failed++;
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
