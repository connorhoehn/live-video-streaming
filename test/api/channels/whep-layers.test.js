'use strict';
// B5 (realtime-examples chat call shelf audit) — POST
// /api/channels/:arn/whep/:transportId/layers changes the simulcast layer a
// live WHEP subscription receives: every video consumer on the transport,
// never audio, never a producer transport, no re-subscribe.

const assert = require('assert');
const whepLayers = require('../../../src/api/channels/whep-layers');

function res() {
  const r = { statusCode: 0, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.type = () => r;
  r.send = (b) => { r.body = b; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}
function consumer(id, kind, type = 'simulcast') {
  return {
    id, kind, type, closed: false, preferredLayers: null, calls: [],
    async setPreferredLayers(l) { this.calls.push(l); this.preferredLayers = l; },
  };
}
const silent = { info() {}, debug() {}, error() {}, warn() {} };

async function run() {
  const video = consumer('c-video', 'video');
  const audio = consumer('c-audio', 'audio', 'simple');
  const plain = consumer('c-plain', 'video', 'simple');
  const transports = new Map([
    ['t-sub', { type: 'consumer', transport: { appData: { consumers: new Map([[video.id, video], [audio.id, audio]]) } } }],
    ['t-plain', { type: 'consumer', transport: { appData: { consumers: new Map([[plain.id, plain]]) } } }],
    ['t-pub', { type: 'producer', transport: { appData: {} } }],
  ]);
  const handler = whepLayers({ transportManager: { transports } });

  // JSON body → the video consumer only.
  let r = res();
  await handler({ params: { transportId: 't-sub' }, body: { spatialLayer: 0 }, headers: {}, log: silent }, r);
  assert.strictEqual(r.statusCode, 200);
  assert.deepStrictEqual(r.body, { applied: 1, consumers: [{ id: 'c-video', preferredLayers: { spatialLayer: 0 } }] });
  assert.deepStrictEqual(video.calls, [{ spatialLayer: 0 }]);
  assert.deepStrictEqual(audio.calls, []);

  // Prefer-Layer header works the same.
  r = res();
  await handler({ params: { transportId: 't-sub' }, body: {}, headers: { 'prefer-layer': 'spatial=2,temporal=1' }, log: silent }, r);
  assert.strictEqual(r.statusCode, 200);
  assert.deepStrictEqual(video.calls[1], { spatialLayer: 2, temporalLayer: 1 });

  // A non-simulcast consumer is skipped, not an error.
  r = res();
  await handler({ params: { transportId: 't-plain' }, body: { spatialLayer: 0 }, headers: {}, log: silent }, r);
  assert.strictEqual(r.statusCode, 200);
  assert.strictEqual(r.body.applied, 0);
  assert.deepStrictEqual(plain.calls, []);

  // A producer transport is not a WHEP subscription.
  r = res();
  await handler({ params: { transportId: 't-pub' }, body: { spatialLayer: 0 }, headers: {}, log: silent }, r);
  assert.strictEqual(r.statusCode, 404);

  // Unknown transport → 404; no usable layer → 400.
  r = res();
  await handler({ params: { transportId: 'nope' }, body: { spatialLayer: 0 }, headers: {}, log: silent }, r);
  assert.strictEqual(r.statusCode, 404);
  r = res();
  await handler({ params: { transportId: 't-sub' }, body: { spatialLayer: -1 }, headers: {}, log: silent }, r);
  assert.strictEqual(r.statusCode, 400);

  console.log('whep-layers: 6/6 checks passed');
}

run().catch((err) => { console.error(err); process.exit(1); });
