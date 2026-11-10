/**
 * TransportManager media options:
 *   - consumer transports get NO outgoing-bitrate floor unless
 *     LVS_MIN_OUTGOING_BITRATE (or a top-level minOutgoingBitrate) sets one;
 *     the hard-coded 2 Mbps under webRtcTransport (app.js) is ignored.
 *   - video producers get keyFrameRequestDelay (default 1000 ms) so viewer
 *     joins cannot force back-to-back key frames on the publisher.
 *   - createProducer reduces an offer's candidate codecs to the first one
 *     the transport's router supports (UnsupportedError when none does).
 *
 * Fake mediasoup objects only; no worker. Run:
 *   node --test test/managers/transport-manager-media-options.test.js
 */

'use strict';

const assert = require('assert');
const { describe, it, beforeEach, afterEach } = require('node:test');
const ortc = require('mediasoup/ortc');

process.env.REAPER_TICK_INTERVAL_MS = '30000';
delete process.env.LVS_KEYFRAME_REQUEST_DELAY_MS;

const TransportManager = require('../../src/managers/TransportManager');
const { parseOffer } = require('../../src/whip/sdpUtils');
const { loadRouterMediaCodecs } = require('../whip/routerMediaCodecs');
const OFFERS = require('../whip/syntheticOffers');

let seq = 0;

function makeFakeTransport() {
  const obs = new Map();
  const t = {
    id: `t-${++seq}`,
    iceParameters: { usernameFragment: 'u', password: 'p' },
    iceCandidates: [],
    dtlsParameters: { role: 'auto', fingerprints: [] },
    appData: {},
    minOutgoing: [],
    produced: [],
    on() {},
    observer: { once(ev, fn) { obs.set(ev, fn); }, on() {} },
    close() { const fn = obs.get('close'); if (fn) fn(); },
    async setMaxIncomingBitrate() {},
    async setMinOutgoingBitrate(v) { t.minOutgoing.push(v); },
    async setMaxOutgoingBitrate() {},
    async produce(opts) {
      t.produced.push(opts);
      return {
        id: `prod-${++seq}`, kind: opts.kind, rtpParameters: opts.rtpParameters,
        on() {}, observer: { on() {}, once() {} }, close() {},
      };
    },
  };
  return t;
}

function makeRouter({ withCaps = true } = {}) {
  const transports = [];
  return {
    id: `router-${++seq}`,
    rtpCapabilities: withCaps ? ortc.generateRouterRtpCapabilities(loadRouterMediaCodecs()) : undefined,
    transports,
    async createWebRtcTransport() { const t = makeFakeTransport(); transports.push(t); return t; },
  };
}

function makeManager(router, config) {
  const mgr = new TransportManager(router, config);
  if (mgr._reaper) mgr._reaper.stop();
  return mgr;
}

// app.js passes its whole mediasoup config; the floor sits under webRtcTransport.
const APP_LIKE_CONFIG = { webRtcTransport: { minOutgoingBitrate: 2000000, maxOutgoingBitrate: 5000000 } };

describe('consumer outgoing bitrate floor', () => {
  let saved;
  beforeEach(() => { saved = process.env.LVS_MIN_OUTGOING_BITRATE; delete process.env.LVS_MIN_OUTGOING_BITRATE; });
  afterEach(() => {
    if (saved === undefined) delete process.env.LVS_MIN_OUTGOING_BITRATE;
    else process.env.LVS_MIN_OUTGOING_BITRATE = saved;
  });

  it('is off by default even though the app config carries 2 Mbps', async () => {
    const router = makeRouter();
    const mgr = makeManager(router, APP_LIKE_CONFIG);
    assert.strictEqual(mgr.config.minOutgoingBitrate, 0);
    await mgr.createConsumerTransport({ roomId: 'arn-floor' });
    assert.deepStrictEqual(router.transports[0].minOutgoing, []);
  });

  it('LVS_MIN_OUTGOING_BITRATE turns it on (local dev over loopback TCP)', async () => {
    process.env.LVS_MIN_OUTGOING_BITRATE = '2000000';
    const router = makeRouter();
    const mgr = makeManager(router, APP_LIKE_CONFIG);
    await mgr.createConsumerTransport({ roomId: 'arn-floor' });
    assert.deepStrictEqual(router.transports[0].minOutgoing, [2000000]);
  });

  it('LVS_MIN_OUTGOING_BITRATE=0 keeps it off', async () => {
    process.env.LVS_MIN_OUTGOING_BITRATE = '0';
    const router = makeRouter();
    const mgr = makeManager(router, { minOutgoingBitrate: 1500000 });
    await mgr.createConsumerTransport({ roomId: 'arn-floor' });
    assert.deepStrictEqual(router.transports[0].minOutgoing, []);
  });

  it('an explicit top-level minOutgoingBitrate is honoured when the env is unset', async () => {
    const router = makeRouter();
    const mgr = makeManager(router, { minOutgoingBitrate: 1500000 });
    await mgr.createConsumerTransport({ roomId: 'arn-floor' });
    assert.deepStrictEqual(router.transports[0].minOutgoing, [1500000]);
  });
});

describe('createProducer media options', () => {
  async function producerTransport(router) {
    const mgr = makeManager(router, APP_LIKE_CONFIG);
    const t = await mgr.createProducerTransport({ roomId: 'arn-p', participantId: 'pub' });
    return { mgr, tid: t.id, fake: router.transports[0] };
  }

  it('sets keyFrameRequestDelay=1000 on video producers', async () => {
    const { mgr, tid, fake } = await producerTransport(makeRouter());
    const { mediaPlans } = parseOffer(OFFERS.CHROME);
    await mgr.createProducer(tid, { kind: 'video', rtpParameters: mediaPlans[1].rtpParameters });
    assert.strictEqual(fake.produced[0].keyFrameRequestDelay, 1000);
  });

  it('leaves audio producers alone and keeps a caller-provided delay', async () => {
    const { mgr, tid, fake } = await producerTransport(makeRouter());
    const { mediaPlans } = parseOffer(OFFERS.CHROME);
    await mgr.createProducer(tid, { kind: 'audio', rtpParameters: mediaPlans[0].rtpParameters });
    await mgr.createProducer(tid, { kind: 'video', rtpParameters: mediaPlans[1].rtpParameters, keyFrameRequestDelay: 0 });
    assert.strictEqual(fake.produced[0].keyFrameRequestDelay, undefined);
    assert.strictEqual(fake.produced[1].keyFrameRequestDelay, 0);
  });

  it('reduces the offered codecs to the first one the router supports (Safari → H264 42e01f + rtx)', async () => {
    const { mgr, tid, fake } = await producerTransport(makeRouter());
    const { mediaPlans } = parseOffer(OFFERS.SAFARI);
    const input = mediaPlans[1].rtpParameters;
    await mgr.createProducer(tid, { kind: 'video', rtpParameters: input });
    const sent = fake.produced[0].rtpParameters;
    assert.deepStrictEqual(sent.codecs.map(c => [c.mimeType, c.payloadType]), [['video/H264', 98], ['video/rtx', 99]]);
    assert.strictEqual(input.codecs.length, 12, 'caller-owned rtpParameters are not mutated');
    assert.deepStrictEqual(sent.encodings, input.encodings);
  });

  it('throws UnsupportedError (the WHIP 406 path) when no offered codec is supported', async () => {
    const { mgr, tid, fake } = await producerTransport(makeRouter());
    const { mediaPlans } = parseOffer(OFFERS.UNSUPPORTED);
    await assert.rejects(
      mgr.createProducer(tid, { kind: 'video', rtpParameters: mediaPlans[0].rtpParameters }),
      (err) => err.name === 'UnsupportedError' && /^unsupported codec/.test(err.message),
    );
    assert.strictEqual(fake.produced.length, 0);
  });
});
