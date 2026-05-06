'use strict';
/**
 * Unit tests for src/api/channels/whep.js (WHEP egress handler).
 */

const assert = require('assert');

// ── require.cache stubs before loading whep.js ────────────────────────────────

let isDrainingFlag = false;
require.cache[require.resolve('../../../src/cluster/lifecycle')] = {
  id: require.resolve('../../../src/cluster/lifecycle'),
  filename: require.resolve('../../../src/cluster/lifecycle'),
  loaded: true,
  exports: { isDraining: () => isDrainingFlag },
};

require.cache[require.resolve('../../../src/auth/bearerAuth')] = {
  id: require.resolve('../../../src/auth/bearerAuth'),
  filename: require.resolve('../../../src/auth/bearerAuth'),
  loaded: true,
  exports: () => () => (req, res, next) => next(),
};

// flags.WHEP_REQUIRE_AUTH — inject before whep.js loads flags
require.cache[require.resolve('../../../src/config/flags')] = {
  id: require.resolve('../../../src/config/flags'),
  filename: require.resolve('../../../src/config/flags'),
  loaded: true,
  exports: { WHEP_REQUIRE_AUTH: false },
};

const fakeParsed = {
  media: [
    { type: 'audio', mid: 0 },
    { type: 'video', mid: 1 },
  ],
};
const fakeDtlsParameters = { fingerprints: [], role: 'auto' };
require.cache[require.resolve('../../../src/whip/sdpUtils')] = {
  id: require.resolve('../../../src/whip/sdpUtils'),
  filename: require.resolve('../../../src/whip/sdpUtils'),
  loaded: true,
  exports: {
    parseOffer: () => ({ parsed: fakeParsed, dtlsParameters: fakeDtlsParameters }),
    buildAnswer: () => 'v=0\r\no=- 0 0 IN IP4 0.0.0.0\r\na=recvonly\r\n',
  },
};

const whepFactory = require('../../../src/api/channels/whep');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    _headers: {},
    _contentType: null,
    status(code)  { this.statusCode = code; return this; },
    json(obj)     { this.body = obj; return this; },
    set(k, v)     { this._headers[k] = v; return this; },
    type(t)       { this._contentType = t; return this; },
    send(s)       { this.body = s; return this; },
  };
  return res;
}

function makeReq({ arn = 'arn:test:channel', body = 'v=0\r\n' } = {}) {
  return { params: { arn: encodeURIComponent(arn) }, body, headers: {} };
}

function makeTransportInfo() {
  return {
    id: 'consumer-transport-1',
    ip: '10.0.0.1',
    port: 5001,
    transport: { observer: { on: () => {}, once: () => {} }, dtlsState: 'new' },
  };
}

function makeConsumer(kind = 'audio') {
  return {
    consumer: {
      kind,
      rtpParameters: {
        codecs: [], headerExtensions: [], encodings: [], rtcp: {},
      },
      requestKeyFrame: () => {},
    },
  };
}

function makeDeps({ hasProducers = true, channelExists = true } = {}) {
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
  const tInfo = makeTransportInfo();
  return {
    channelStore: {
      get: async () => channelExists ? { arn: 'arn:test:channel' } : null,
    },
    roomManager: {
      getRoom: () => hasProducers ? room : null,
    },
    router: { rtpCapabilities: {} },
    transportManager: {
      createConsumerTransport: async () => tInfo,
      connectTransport: async () => {},
      canConsume: () => true,
      createConsumer: async (transportId, { producerId }) =>
        makeConsumer(producerId.includes('video') ? 'video' : 'audio'),
      transports: new Map(),
    },
  };
}

// ── Simple test runner ────────────────────────────────────────────────────────

let passed = 0; let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    failed++;
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('whep.js — POST /api/channels/:arn/whep');

  await test('503 when lifecycle is draining', async () => {
    isDrainingFlag = true;
    const h = whepFactory(makeDeps())[1];
    const res = makeRes();
    await h(makeReq(), res);
    isDrainingFlag = false;
    assert.strictEqual(res.statusCode, 503);
  });

  await test('404 when channel not found in channelStore', async () => {
    const h = whepFactory(makeDeps({ channelExists: false }))[1];
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('307 redirect when clusterAdapter owns arn on another node', async () => {
    const deps = {
      ...makeDeps(),
      clusterAdapter: {
        roomScope: {
          getEntity: () => ({ ownerNodeId: 'node-3' }),
          isLocal: () => false,
        },
      },
    };
    const h = whepFactory(deps)[1];
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 307);
    assert.strictEqual(res.body.nodeId, 'node-3');
  });

  await test('415 when body is not a valid SDP string', async () => {
    const h = whepFactory(makeDeps())[1];
    const res = makeRes();
    await h(makeReq({ body: 'not-sdp' }), res);
    assert.strictEqual(res.statusCode, 415);
  });

  await test('409 when no producers available in channel', async () => {
    const h = whepFactory(makeDeps({ hasProducers: false }))[1];
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 409);
  });

  await test('201 with Location header and SDP answer (sendonly flipped from recvonly)', async () => {
    const h = whepFactory(makeDeps())[1];
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 201);
    assert.ok(res._headers['Location'], 'Location header should be set');
    assert.ok(typeof res.body === 'string' && res.body.includes('sendonly'), 'answer should be sendonly');
  });

  await test('increments viewer counter when quotaEnforcer present', async () => {
    let incrementCalled = false;
    const deps = {
      ...makeDeps(),
      quotaEnforcer: {
        incrementViewers: async () => { incrementCalled = true; },
      },
    };
    const h = whepFactory(deps)[1];
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 201);
    assert.strictEqual(incrementCalled, true);
  });

  await test('500 on unexpected error', async () => {
    const deps = makeDeps();
    deps.transportManager.createConsumerTransport = async () => { throw new Error('transport crash'); };
    const h = whepFactory(deps)[1];
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 500);
  });

  // ── Summary ─────────────────────────────────────────────────────────────────

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
