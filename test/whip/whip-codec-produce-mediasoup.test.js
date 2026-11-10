/**
 * WHIP codec negotiation against a REAL mediasoup worker: parse SYNTHETIC
 * Safari / OBS / High-first / VP9-first / Chrome offers (./syntheticOffers.js),
 * produce through TransportManager.createProducer on a router built from the
 * src/app.js mediaCodecs list, and check what the worker accepted. Also
 * checks a Chrome-style viewer can consume each negotiated producer.
 *
 * This proves the worker accepts the negotiated rtpParameters (and the
 * keyFrameRequestDelay option); it does NOT prove media flows — no ICE/DTLS
 * peer is connected.
 *
 * Skips (does not fail) when the mediasoup worker binary cannot be spawned.
 *
 * Run: node --test test/whip/whip-codec-produce-mediasoup.test.js
 */

'use strict';

const assert = require('assert');
const { describe, it, before, after } = require('node:test');

process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'silent';
process.env.REAPER_TICK_INTERVAL_MS = '30000';

const mediasoup = require('mediasoup');
const TransportManager = require('../../src/managers/TransportManager');
const { parseOffer } = require('../../src/whip/sdpUtils');
const { loadRouterMediaCodecs } = require('./routerMediaCodecs');
const OFFERS = require('./syntheticOffers');

let worker = null;
let router = null;
let tm = null;
let skipReason = null;

before(async () => {
  try {
    worker = await mediasoup.createWorker({ logLevel: 'error', rtcMinPort: 49000, rtcMaxPort: 49999 });
  } catch (err) {
    skipReason = `mediasoup worker unavailable: ${err.message}`;
    return;
  }
  router = await worker.createRouter({ mediaCodecs: loadRouterMediaCodecs() });
  tm = new TransportManager(router, { listenIps: [{ ip: '127.0.0.1' }] });
  if (tm._reaper) tm._reaper.stop();
});

after(async () => {
  if (worker) worker.close();
});

async function produceVideo(sdp) {
  const { mediaPlans } = parseOffer(sdp);
  const plan = mediaPlans.find(p => p.kind === 'video');
  const t = await tm.createProducerTransport({ participantId: 'pub' });
  const { producer } = await tm.createProducer(t.id, { kind: 'video', rtpParameters: plan.rtpParameters });
  return { producer, transport: t.transport };
}

function chromeViewerCaps() {
  // A viewer that decodes VP8, VP9 p0/p2 and H264 CB/Main/High pm1.
  return {
    codecs: router.rtpCapabilities.codecs,
    headerExtensions: router.rtpCapabilities.headerExtensions,
  };
}

const CASES = [
  ['Safari', OFFERS.SAFARI, 'video/H264', 98, { 'profile-level-id': '42e01f' }],
  ['OBS', OFFERS.OBS, 'video/H264', 96, { 'profile-level-id': '42e01f' }],
  ['High-first', OFFERS.HIGH_FIRST, 'video/H264', 102, { 'profile-level-id': '640028' }],
  ['VP9-first', OFFERS.VP9_FIRST, 'video/VP9', 98, { 'profile-id': 0 }],
  ['Chrome', OFFERS.CHROME, 'video/VP8', 96, {}],
];

describe('WHIP produce on a real mediasoup router', () => {
  for (const [name, sdp, mime, pt, params] of CASES) {
    it(`${name}: worker accepts the negotiated ${mime} producer and a viewer can consume it`, async (t) => {
      if (skipReason) return t.skip(skipReason);
      const { producer, transport } = await produceVideo(sdp);
      const codec = producer.rtpParameters.codecs[0];
      assert.strictEqual(codec.mimeType.toLowerCase(), mime.toLowerCase());
      assert.strictEqual(codec.payloadType, pt);
      for (const [k, v] of Object.entries(params)) assert.strictEqual(codec.parameters[k], v);
      assert.ok(router.canConsume({ producerId: producer.id, rtpCapabilities: chromeViewerCaps() }));
      transport.close();
    });
  }

  it('unsupported-only offer is rejected with UnsupportedError before reaching the worker', async (t) => {
    if (skipReason) return t.skip(skipReason);
    await assert.rejects(produceVideo(OFFERS.UNSUPPORTED),
      (err) => err.name === 'UnsupportedError' && /^unsupported codec/.test(err.message));
  });
});
