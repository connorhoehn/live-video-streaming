// Actual WHIP auth/handler and RoomManager; media transport is inert.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { makeWhipHandler } = require('../src/api/channels');
const RoomManager = require('../src/managers/RoomManager');
const { sign } = require('../src/auth/participantTokens');
const { activeKey } = require('../src/auth/keys');
const jwt = require('jsonwebtoken');

const arn = 'arn:fixture:recording-token-seat';
const offer = `v=0
o=- 123 123 IN IP4 0.0.0.0
s=-
t=0 0
a=group:BUNDLE 0 1
a=msid-semantic: WMS fixture
a=ice-ufrag:fixture
a=ice-pwd:fixturepassword1234567890
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99
a=setup:actpass
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=mid:0
a=sendonly
a=rtcp-mux
a=rtpmap:111 opus/48000/2
a=ssrc:1000 cname:fixture
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=mid:1
a=sendonly
a=rtcp-mux
a=rtpmap:96 VP8/90000
a=ssrc:2000 cname:fixture
`;

function fixture() {
  const roomManager = new RoomManager();
  const events = [];
  const streams = [];
  roomManager.on('producerAdded', event => events.push(event));
  const producers = new Map();
  let serial = 0;
  const deps = {
    roomManager,
    channelStore: {
      async get(id) { return id === arn ? { arn } : null; },
      async resolveByKey(key) { return key === 'fixture-stream-key' ? { arn } : null; },
    },
    streamEventsHub: { emit(channel, type, event) { streams.push({ channel, type, ...event }); } },
    transportManager: {
      transports: new Map(),
      async createProducerTransport({ roomId, participantId }) {
        return {
          id: `transport-${++serial}`, roomId, participantId,
          iceParameters: { usernameFragment: 'fixture', password: 'fixturepassword' },
          iceCandidates: [{ foundation: 'udp', priority: 1, ip: '127.0.0.1', port: 20000, type: 'host' }],
          dtlsParameters: { role: 'auto', fingerprints: [{ algorithm: 'sha-256', value: 'AA:BB:CC' }] },
          transport: { observer: new EventEmitter(), close() {} },
        };
      },
      async connectTransport() {},
      async createProducer(id, data) {
        const producer = {
          id: `producer-${++serial}`, ...data, closed: false,
          observer: new EventEmitter(), on() {}, off() {}, async enableTraceEvent() {},
        };
        producers.set(producer.id, producer);
        return producer;
      },
      getProducer(id) { return producers.get(id); },
      getTransportForProducer() { return { transport: { dtlsState: 'connected' } }; },
    },
  };
  const [auth, post] = makeWhipHandler(deps);
  return {
    roomManager, events, streams, producers,
    async publish(token, query, patchAfterAuth) {
      const req = { method: 'POST', params: { arn: encodeURIComponent(arn) }, query,
        body: offer, headers: { authorization: `Bearer ${token}` } };
      const res = { statusCode: 200, headers: {},
        status(code) { this.statusCode = code; return this; },
        set(key, value) { this.headers[key] = value; return this; },
        type(value) { this.headers['Content-Type'] = value; return this; },
        send(value) { this.body = value; return this; },
        json(value) { this.body = value; return this; },
      };
      let accepted = false;
      await auth(req, res, () => { accepted = true; });
      if (accepted) {
        if (patchAfterAuth) patchAfterAuth(req);
        await post(req, res);
      }
      return res;
    },
  };
}

test('camera and separate screen keep signed exact seat in producer metadata and events', async () => {
  const f = fixture();
  const token = sign({ arn, role: 'publisher', userId: 'actor-a', participantId: 'seat-a' });
  for (const participantId of ['seat-a', 'seat-a:screen']) {
    assert.equal((await f.publish(token, { participantId })).statusCode, 201);
    const entries = [...f.roomManager.getRoom(arn).participants.get(participantId).producers.values()];
    assert.equal(entries.length, 2);
    for (const entry of entries) {
      assert.equal(entry.tokenParticipantId, 'seat-a');
      assert.equal(entry.userId, 'actor-a');
      assert.equal(f.producers.get(entry.id).appData.tokenParticipantId, 'seat-a');
    }
  }
  assert.ok(f.events.every(event => event.tokenParticipantId === 'seat-a' && event.userId === 'actor-a'));
  assert.ok(f.streams.filter(event => event.type === 'producer.added').every(event => event.tokenParticipantId === 'seat-a'));
});

test('forged query, member alias and apparent screen parent are refused for a participant token', async () => {
  const f = fixture();
  const token = sign({ arn, role: 'publisher', userId: 'actor-a', participantId: 'opaque-seat-a' });
  // A participant JWT fixes the media id (SEC-6): a query id that is not the
  // token's own (or its :screen sub-publisher) is a 403, so no producer is
  // ever keyed under a forged id.
  assert.equal((await f.publish(token, { memberId: 'forged-seat-b:screen', participantId: 'also-forged',
    tokenParticipantId: 'forged-parent-field' })).statusCode, 403);
  assert.equal(f.producers.size, 0);
  assert.equal((await f.publish(token, { participantId: 'opaque-seat-a:screen',
    tokenParticipantId: 'forged-parent-field' })).statusCode, 201);
  assert.ok(f.events.every(event => event.participantId === 'opaque-seat-a:screen'
    && event.tokenParticipantId === 'opaque-seat-a' && event.userId === 'actor-a'));
});

test('non-JWT admission or absent signed seat/user cannot infer recording seat from query or mid', async () => {
  const key = activeKey();
  const memberOnlyToken = jwt.sign({ arn, role: 'publisher', sub: 'actor-a', mid: 'derived-member' }, key.privateKey,
    { algorithm: 'RS256', expiresIn: 60, keyid: key.kid });
  // Each caller publishes a :screen id it is allowed to use (a participant
  // token only its own).
  for (const [token, participantId] of [
    ['fixture-stream-key', 'seat-a:screen'],
    [sign({ arn, role: 'publisher', participantId: 'seat-without-user' }), 'seat-without-user:screen'],
    [memberOnlyToken, 'derived-member:screen'],
  ]) {
    const f = fixture();
    assert.equal((await f.publish(token, { participantId })).statusCode, 201);
    assert.ok(f.events.every(event => !Object.hasOwn(event, 'tokenParticipantId')));
    assert.ok([...f.producers.values()].every(producer => !Object.hasOwn(producer.appData, 'tokenParticipantId')));
  }
  const f = fixture();
  // Defense in depth: stale/injected claims on a stream-key request are not JWT proof.
  assert.equal((await f.publish('fixture-stream-key', { participantId: 'seat-a:screen' }, req => {
    req.token = { arn, sub: 'actor-a', participantId: 'seat-a' };
  })).statusCode, 201);
  assert.ok(f.events.every(event => !Object.hasOwn(event, 'tokenParticipantId')));
});

test('a mismatched signed channel is rejected, and mismatched claims cannot attach a parent', async () => {
  const f = fixture();
  const wrong = sign({ arn: 'arn:fixture:other', role: 'publisher', userId: 'actor-a', participantId: 'seat-a' });
  assert.equal((await f.publish(wrong, { participantId: 'seat-a:screen' })).statusCode, 403);
  assert.equal(f.producers.size, 0);
  const valid = sign({ arn, role: 'publisher', userId: 'actor-a', participantId: 'seat-a' });
  assert.equal((await f.publish(valid, { participantId: 'seat-a:screen' }, req => {
    req.token = { ...req.token, arn: 'arn:fixture:other' };
  })).statusCode, 201);
  assert.ok(f.events.every(event => !Object.hasOwn(event, 'tokenParticipantId')));
});
