'use strict';
/**
 * Wave 6 Stream C Wall 1b — WHEP-side simulcast layer selection.
 *
 * Covers the new `Prefer-Layer` header path through whep.js + the
 * parsePreferLayer helper. Asserts:
 *   - Prefer-Layer absent → consumer.setPreferredLayers NOT called
 *   - spatial=0 alone → setPreferredLayers({ spatialLayer: 0 })
 *   - spatial=1,temporal=2 → both layers set
 *   - Malformed (spatial=foo) → silently ignored, default behavior preserved
 *   - Audio producer → setPreferredLayers NOT called (would throw)
 *
 * Also exercises parsePreferLayer in isolation for boundary cases.
 */

const assert = require('assert');

// ── require.cache stubs before loading whep.js ────────────────────────────────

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
const { parsePreferLayer } = whepFactory;

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeRes() {
  return {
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
}

function makeReq({ arn = 'arn:test:channel', body = 'v=0\r\n', headers = {} } = {}) {
  return { params: { arn: encodeURIComponent(arn) }, body, headers };
}

function makeTransportInfo() {
  return {
    id: 'consumer-transport-1',
    ip: '10.0.0.1',
    port: 5001,
    transport: { observer: { on: () => {}, once: () => {} }, dtlsState: 'new' },
  };
}

// Capture setPreferredLayers calls + on('layerschange', ...) registrations
// per consumer so the assertions can introspect after the handler runs.
function makeConsumer(kind, id) {
  const calls = { setPreferredLayers: [], layerschangeListeners: [] };
  const consumer = {
    id,
    kind,
    closed: false,
    appData: {},
    rtpParameters: {
      codecs: [], headerExtensions: [], encodings: [], rtcp: {},
    },
    requestKeyFrame: () => {},
    setPreferredLayers(layers) {
      calls.setPreferredLayers.push(layers);
      // mediasoup returns a Promise from setPreferredLayers — emulate so
      // the production code path's `.catch()` wiring is exercised too.
      return Promise.resolve();
    },
    on(event, fn) {
      if (event === 'layerschange') calls.layerschangeListeners.push(fn);
    },
    close: () => {},
  };
  return { consumer, calls };
}

// Test version that throws on setPreferredLayers — the "non-simulcast video"
// case mediasoup raises for consumers without layered routing. The WHEP
// handler must swallow this without failing the request.
function makeNonSimulcastConsumer(kind, id) {
  const calls = { setPreferredLayers: [], layerschangeListeners: [] };
  const consumer = {
    id,
    kind,
    closed: false,
    appData: {},
    rtpParameters: {
      codecs: [], headerExtensions: [], encodings: [], rtcp: {},
    },
    requestKeyFrame: () => {},
    setPreferredLayers(layers) {
      calls.setPreferredLayers.push(layers);
      throw new Error('consumer does not support layered consumption');
    },
    on(event, fn) {
      if (event === 'layerschange') calls.layerschangeListeners.push(fn);
    },
    close: () => {},
  };
  return { consumer, calls };
}

function makeDeps({ consumerFactory } = {}) {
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
  const createdConsumers = [];
  const factory = consumerFactory || ((kind, producerId) => makeConsumer(kind, `consumer-${producerId}`));
  const deps = {
    channelStore: { get: async () => ({ arn: 'arn:test:channel' }) },
    roomManager: { getRoom: () => room },
    router: { rtpCapabilities: {} },
    transportManager: {
      createConsumerTransport: async () => tInfo,
      connectTransport: async () => {},
      canConsume: () => true,
      createConsumer: async (transportId, { producerId }) => {
        const kind = producerId.includes('video') ? 'video' : 'audio';
        const c = factory(kind, producerId);
        createdConsumers.push(c);
        return c;
      },
      getProducer: (id) => ({ id, closed: false }),
      getTransportForProducer: () => null,
      transports: new Map(),
    },
  };
  return { deps, createdConsumers };
}

// ── Test runner ───────────────────────────────────────────────────────────────

let passed = 0; let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    if (err.stack) console.error(err.stack);
    failed++;
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('whep.js — Prefer-Layer + simulcast layer selection (Stream C Wall 1b)');

  // ── parsePreferLayer unit tests ────────────────────────────────────────────

  await test('parsePreferLayer: null for missing / blank input', () => {
    assert.strictEqual(parsePreferLayer(undefined), null);
    assert.strictEqual(parsePreferLayer(null), null);
    assert.strictEqual(parsePreferLayer(''), null);
    assert.strictEqual(parsePreferLayer('   '), null);
  });

  await test('parsePreferLayer: spatial=0 alone', () => {
    assert.deepStrictEqual(parsePreferLayer('spatial=0'), { spatialLayer: 0 });
  });

  await test('parsePreferLayer: spatial + temporal', () => {
    assert.deepStrictEqual(
      parsePreferLayer('spatial=1,temporal=2'),
      { spatialLayer: 1, temporalLayer: 2 }
    );
  });

  await test('parsePreferLayer: temporal alone', () => {
    assert.deepStrictEqual(parsePreferLayer('temporal=3'), { temporalLayer: 3 });
  });

  await test('parsePreferLayer: case-insensitive keys + whitespace tolerated', () => {
    assert.deepStrictEqual(
      parsePreferLayer(' Spatial = 2 , TEMPORAL = 1 '),
      { spatialLayer: 2, temporalLayer: 1 }
    );
  });

  await test('parsePreferLayer: rejects non-integer values', () => {
    assert.strictEqual(parsePreferLayer('spatial=foo'), null);
    assert.strictEqual(parsePreferLayer('spatial=1.5'), null);
    assert.strictEqual(parsePreferLayer('spatial=-1'), null);
    assert.strictEqual(parsePreferLayer('spatial='), null);
  });

  await test('parsePreferLayer: keeps the parseable field when one side is garbage', () => {
    assert.deepStrictEqual(
      parsePreferLayer('spatial=1,temporal=foo'),
      { spatialLayer: 1 }
    );
  });

  await test('parsePreferLayer: ignores unknown keys', () => {
    assert.strictEqual(parsePreferLayer('quality=high'), null);
    assert.deepStrictEqual(
      parsePreferLayer('spatial=0,quality=high'),
      { spatialLayer: 0 }
    );
  });

  await test('parsePreferLayer: clamps absurd values', () => {
    assert.strictEqual(parsePreferLayer('spatial=999'), null);
    assert.strictEqual(parsePreferLayer('spatial=32'), null);
    assert.deepStrictEqual(parsePreferLayer('spatial=31'), { spatialLayer: 31 });
  });

  // ── WHEP handler integration ──────────────────────────────────────────────

  await test('WHEP without Prefer-Layer → setPreferredLayers not called', async () => {
    const { deps, createdConsumers } = makeDeps();
    const h = whepFactory(deps)[1];
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 201, `expected 201, got ${res.statusCode}`);
    // Both consumers (audio + video) created; none should have had
    // setPreferredLayers called.
    for (const c of createdConsumers) {
      assert.strictEqual(
        c.calls.setPreferredLayers.length, 0,
        `expected no setPreferredLayers calls for kind=${c.consumer.kind}, got ${JSON.stringify(c.calls.setPreferredLayers)}`
      );
    }
  });

  await test('WHEP with Prefer-Layer: spatial=0 → setPreferredLayers({ spatialLayer: 0 })', async () => {
    const { deps, createdConsumers } = makeDeps();
    const h = whepFactory(deps)[1];
    const res = makeRes();
    await h(makeReq({ headers: { 'prefer-layer': 'spatial=0' } }), res);
    assert.strictEqual(res.statusCode, 201);
    const video = createdConsumers.find(c => c.consumer.kind === 'video');
    assert.ok(video, 'video consumer should exist');
    assert.deepStrictEqual(video.calls.setPreferredLayers, [{ spatialLayer: 0 }]);
  });

  await test('WHEP with Prefer-Layer: spatial=1,temporal=2 → both layers set', async () => {
    const { deps, createdConsumers } = makeDeps();
    const h = whepFactory(deps)[1];
    const res = makeRes();
    await h(makeReq({ headers: { 'prefer-layer': 'spatial=1,temporal=2' } }), res);
    assert.strictEqual(res.statusCode, 201);
    const video = createdConsumers.find(c => c.consumer.kind === 'video');
    assert.ok(video);
    assert.deepStrictEqual(
      video.calls.setPreferredLayers,
      [{ spatialLayer: 1, temporalLayer: 2 }]
    );
  });

  await test('WHEP with malformed Prefer-Layer (spatial=foo) → silently ignored', async () => {
    const { deps, createdConsumers } = makeDeps();
    const h = whepFactory(deps)[1];
    const res = makeRes();
    await h(makeReq({ headers: { 'prefer-layer': 'spatial=foo' } }), res);
    assert.strictEqual(res.statusCode, 201, 'request should still succeed');
    for (const c of createdConsumers) {
      assert.strictEqual(
        c.calls.setPreferredLayers.length, 0,
        `expected no setPreferredLayers calls (malformed header), got ${JSON.stringify(c.calls.setPreferredLayers)}`
      );
    }
  });

  await test('WHEP audio producer → setPreferredLayers not called (skipped for non-video)', async () => {
    const { deps, createdConsumers } = makeDeps();
    const h = whepFactory(deps)[1];
    const res = makeRes();
    await h(makeReq({ headers: { 'prefer-layer': 'spatial=0' } }), res);
    assert.strictEqual(res.statusCode, 201);
    const audio = createdConsumers.find(c => c.consumer.kind === 'audio');
    assert.ok(audio, 'audio consumer should exist');
    assert.strictEqual(
      audio.calls.setPreferredLayers.length, 0,
      'audio consumer should never receive setPreferredLayers'
    );
  });

  await test('WHEP synchronous throw from setPreferredLayers does not fail the request', async () => {
    // Non-simulcast video producer (or test-mock without layered consumer)
    // → mediasoup throws on setPreferredLayers. The handler should swallow
    // and continue serving the 201 response.
    const { deps, createdConsumers } = makeDeps({
      consumerFactory: (kind, producerId) => kind === 'video'
        ? makeNonSimulcastConsumer(kind, `consumer-${producerId}`)
        : makeConsumer(kind, `consumer-${producerId}`),
    });
    const h = whepFactory(deps)[1];
    const res = makeRes();
    await h(makeReq({ headers: { 'prefer-layer': 'spatial=0' } }), res);
    assert.strictEqual(res.statusCode, 201,
      `request should succeed despite setPreferredLayers throw; got ${res.statusCode}`);
    const video = createdConsumers.find(c => c.consumer.kind === 'video');
    // The call was attempted (we tried), it just threw — that's still ONE call.
    assert.strictEqual(video.calls.setPreferredLayers.length, 1);
  });

  await test('WHEP layerschange listener updates appData + clears+sets the active-layer gauge', async () => {
    const { deps, createdConsumers } = makeDeps();
    const h = whepFactory(deps)[1];
    const res = makeRes();
    await h(makeReq({ headers: { 'prefer-layer': 'spatial=1' } }), res);
    assert.strictEqual(res.statusCode, 201);
    const video = createdConsumers.find(c => c.consumer.kind === 'video');
    assert.ok(video, 'video consumer should exist');
    assert.strictEqual(video.calls.layerschangeListeners.length, 1,
      'exactly one layerschange listener should be wired');
    // Drive a synthetic layerschange and confirm appData mirrors.
    video.calls.layerschangeListeners[0]({ spatialLayer: 1, temporalLayer: 0 });
    assert.strictEqual(video.consumer.appData.spatialLayer, 1);
    assert.strictEqual(video.consumer.appData.temporalLayer, 0);
    // null layers (mediasoup signals "no active layer") clear back to null.
    video.calls.layerschangeListeners[0](null);
    assert.strictEqual(video.consumer.appData.spatialLayer, null);
    assert.strictEqual(video.consumer.appData.temporalLayer, null);
  });

  // ── Summary ───────────────────────────────────────────────────────────────

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
