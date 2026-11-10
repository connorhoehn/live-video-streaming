'use strict';
/**
 * WHEP and viewer sessions (src/api/channels/whep.js): a playback token's
 * viewer is recorded on the transport so a revoke closes it, a revoked
 * session is refused, and a committed transport is marked for the cluster
 * viewer count with one key per viewer.
 *
 * Runs as a plain node script: `node test/api/channels/whep-viewer-session.test.js`
 */

const assert = require('assert');
const { EventEmitter } = require('events');

// ── require.cache stubs before loading whep.js (mirrors whep.test.js) ─────────

require.cache[require.resolve('../../../src/cluster/lifecycle')] = {
  id: require.resolve('../../../src/cluster/lifecycle'),
  filename: require.resolve('../../../src/cluster/lifecycle'),
  loaded: true,
  exports: { isDraining: () => false },
};

require.cache[require.resolve('../../../src/auth/bearerAuth')] = {
  id: require.resolve('../../../src/auth/bearerAuth'),
  filename: require.resolve('../../../src/auth/bearerAuth'),
  loaded: true,
  exports: () => () => (req, res, next) => next(),
};

require.cache[require.resolve('../../../src/config/flags')] = {
  id: require.resolve('../../../src/config/flags'),
  filename: require.resolve('../../../src/config/flags'),
  loaded: true,
  exports: { WHEP_REQUIRE_AUTH: false },
};

const fakeParsed = { media: [{ type: 'audio', mid: 0 }, { type: 'video', mid: 1 }] };
require.cache[require.resolve('../../../src/whip/sdpUtils')] = {
  id: require.resolve('../../../src/whip/sdpUtils'),
  filename: require.resolve('../../../src/whip/sdpUtils'),
  loaded: true,
  exports: {
    parseOffer: () => ({ parsed: fakeParsed, dtlsParameters: { fingerprints: [], role: 'auto' } }),
    buildAnswer: () => 'v=0\r\no=- 0 0 IN IP4 0.0.0.0\r\na=recvonly\r\n',
  },
};

const whepFactory = require('../../../src/api/channels/whep');

const ARN = 'arn:test:channel';

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeRes() {
  return {
    statusCode: 200, body: null, _headers: {}, _contentType: null,
    status(c) { this.statusCode = c; return this; },
    json(o)   { this.body = o; return this; },
    set(k, v) { this._headers[k] = v; return this; },
    type(t)   { this._contentType = t; return this; },
    send(s)   { this.body = s; return this; },
  };
}

const makeReq = () => ({ params: { arn: encodeURIComponent(ARN) }, body: 'v=0\r\n', headers: {} });

/**
 * A transport whose observer is a REAL emitter, so a test can reproduce every
 * way a WHEP session actually ends:
 *   - `close()`            — what DELETE /:arn/whep/:id and TransportManager's
 *                            ICE-consent auto-cleanup both ultimately call
 *   - observer 'close'     — router/worker shutdown, closeRoomTransports
 *   - 'dtlsstatechange'    — the peer's DTLS going away under us
 * The stub in whep.test.js swallows listeners (`on: () => {}`), which is why
 * no existing test could ever have caught a missing decrement.
 */
function makeTransport(id) {
  const observer = new EventEmitter();
  const transport = {
    id,
    observer,
    dtlsState: 'new',
    closed: false,
    close() {
      if (this.closed) return;
      this.closed = true;
      this.dtlsState = 'closed';
      observer.emit('close');
    },
  };
  return transport;
}

let transportSeq = 0;
function makeDeps(viewerTracker, { addThrows = false } = {}) {
  const room = {
    participants: new Map([
      ['p1', {
        producers: new Map([
          ['prod-audio', { kind: 'audio', id: 'prod-audio' }],
          ['prod-video', { kind: 'video', id: 'prod-video' }],
        ]),
      }],
    ]),
  };
  const transports = new Map();
  const created = [];
  const tracker = addThrows
    ? { addViewer: async () => { throw new Error('redis down'); }, removeViewer: async () => {} }
    : viewerTracker;

  return {
    created,
    channelStore: { get: async () => ({ arn: ARN }) },
    roomManager: { getRoom: () => room },
    router: { rtpCapabilities: {} },
    viewerTracker: tracker,
    transportManager: {
      transports,
      createConsumerTransport: async () => {
        const transport = makeTransport(`consumer-transport-${++transportSeq}`);
        const tInfo = { id: transport.id, ip: '10.0.0.1', port: 5000 + transportSeq, transport };
        // Mirror TransportManager: the map entry is a DIFFERENT object from
        // the returned tInfo, and the entry is auto-evicted on observer close.
        transports.set(transport.id, { transport, type: 'consumer', roomId: ARN });
        transport.observer.once('close', () => transports.delete(transport.id));
        created.push(tInfo);
        return tInfo;
      },
      connectTransport: async () => {},
      canConsume: () => true,
      createConsumer: async (transportId, { producerId }) => ({
        consumer: {
          id: `c-${producerId}`,
          kind: producerId.includes('video') ? 'video' : 'audio',
          rtpParameters: { codecs: [], headerExtensions: [], encodings: [], rtcp: {} },
          requestKeyFrame: () => {},
          getStats: async () => [],
        },
      }),
      getProducer: (producerId) => ({ id: producerId, closed: false }),
      getTransportForProducer: () => null,
    },
  };
}


function revocations({ redis = false, memory = false } = {}) {
  return {
    async isRevoked() { return redis; },
    isRevokedCached() { return memory; },
  };
}

async function post(deps, { playbackToken, token } = {}) {
  const handler = whepFactory(deps)[1];
  const res = makeRes();
  const req = makeReq();
  if (playbackToken) req.playbackToken = playbackToken;
  if (token) {
    req.token = token;
    req.query = { memberId: 'p1' }; // watch the publisher, not the token's own id
  }
  await handler(req, res);
  return res;
}

const entries = (deps) => [...deps.transportManager.transports.values()];

let passed = 0; let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ok - ${name}`); passed++; }
  catch (err) { console.error(`  FAIL - ${name}: ${err.stack}`); failed++; }
}

async function main() {
  console.log('whep.js — viewer sessions');
  const viewerToken = { channelArn: ARN, viewerId: 'user-1', viewerSessionVersion: 2, viewerSession: 's-1' };

  await test('records the playback viewer and the viewer-count key on the committed transport', async () => {
    const deps = makeDeps(null);
    deps.viewerRevocations = revocations();
    const res = await post(deps, { playbackToken: viewerToken });
    assert.strictEqual(res.statusCode, 201);
    const [entry] = entries(deps);
    assert.deepStrictEqual(entry.playbackViewer, { viewerId: 'user-1', viewerSession: 's-1', viewerSessionVersion: 2 });
    assert.deepStrictEqual(entry.whepViewer, { key: 'viewer:user-1' });
  });

  await test('a participant token keys the viewer by its identity; no token keys it by transport', async () => {
    const deps = makeDeps(null);
    const first = await post(deps, { token: { mid: 'member-9', sub: 'cognito-9' } });
    const second = await post(deps, {});
    assert.strictEqual(first.statusCode, 201, JSON.stringify(first.body));
    assert.strictEqual(second.statusCode, 201);
    const [withToken, anonymous] = entries(deps);
    assert.deepStrictEqual(withToken.whepViewer, { key: 'member-9' });
    assert.strictEqual(withToken.playbackViewer, undefined);
    assert.ok(/^transport:/.test(anonymous.whepViewer.key));
  });

  await test('a revoked viewer session is refused before any transport is created', async () => {
    const deps = makeDeps(null);
    deps.viewerRevocations = revocations({ redis: true });
    const res = await post(deps, { playbackToken: viewerToken });
    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(res.body.code, 'VIEWER_SESSION_REVOKED');
    assert.strictEqual(deps.created.length, 0);
  });

  await test('a revoke that lands while the transport is being set up closes it and refuses', async () => {
    const deps = makeDeps(null);
    deps.viewerRevocations = revocations({ memory: true });
    const res = await post(deps, { playbackToken: viewerToken });
    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(res.body.code, 'VIEWER_SESSION_REVOKED');
    assert.strictEqual(deps.created.length, 1);
    assert.strictEqual(deps.created[0].transport.closed, true, 'the uncommitted transport is closed');
    assert.strictEqual(entries(deps).length, 0);
  });

  await test('tokens without a viewer are not checked against revocations', async () => {
    const deps = makeDeps(null);
    deps.viewerRevocations = revocations({ redis: true, memory: true });
    const res = await post(deps, { playbackToken: { channelArn: ARN } });
    assert.strictEqual(res.statusCode, 201);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
