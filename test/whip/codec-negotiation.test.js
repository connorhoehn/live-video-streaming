/**
 * WHIP codec negotiation: the producer codec is the first OFFERED codec the
 * router supports (mediasoup's own strict matching), with its rtx, and the
 * WHIP answer echoes that codec's payload types.
 *
 * Offers are SYNTHETIC (see ./syntheticOffers.js). Router capabilities are
 * generated with mediasoup's ortc from the mediaCodecs list in src/app.js,
 * so these tests also pin that list. No mediasoup worker is started.
 *
 * Run: node --test test/whip/codec-negotiation.test.js
 */

'use strict';

const assert = require('assert');
const { describe, it } = require('node:test');
const sdpTransform = require('sdp-transform');
const ortc = require('mediasoup/ortc');

const { parseOffer, buildAnswer, negotiateProducerRtpParameters } = require('../../src/whip/sdpUtils');
const { loadRouterMediaCodecs } = require('./routerMediaCodecs');
const OFFERS = require('./syntheticOffers');

const routerCaps = ortc.generateRouterRtpCapabilities(loadRouterMediaCodecs());

function videoPlan(sdp) {
  const { parsed, mediaPlans } = parseOffer(sdp);
  return { parsed, plan: mediaPlans.find(p => p.kind === 'video'), mediaPlans };
}

function main(params) { return params.codecs.find(c => !/\/rtx$/i.test(c.mimeType)); }
function rtx(params) { return params.codecs.find(c => /\/rtx$/i.test(c.mimeType)); }

// mediasoup's Transport.produce() validates and maps exactly like this
// before talking to the worker; a throw here is a 406 in production.
function assertRouterAccepts(rtpParameters) {
  const copy = JSON.parse(JSON.stringify(rtpParameters));
  ortc.validateAndNormalizeRtpParameters(copy);
  ortc.getProducerRtpParametersMapping(copy, routerCaps);
}

const fakeTransport = {
  iceParameters: { usernameFragment: 'srv', password: 'srvpassword0123456789ab' },
  iceCandidates: [{ foundation: '1', priority: 1, ip: '127.0.0.1', protocol: 'udp', port: 40000, type: 'host' }],
  dtlsParameters: { role: 'server', fingerprints: [{ algorithm: 'sha-256', value: 'AA:BB' }] },
};

function answerFor(parsed, mediaPlans, negotiatedByMid) {
  const producers = mediaPlans.map(p => (negotiatedByMid[p.mid]
    ? { participantId: 'pub', rtpParameters: negotiatedByMid[p.mid] }
    : null));
  return sdpTransform.parse(buildAnswer({ transport: fakeTransport, producers, parsedOffer: parsed }));
}

describe('router codec list (src/app.js)', () => {
  it('keeps the existing payload types, including the rtx ones', () => {
    const byPt = new Map(routerCaps.codecs.map(c => [c.preferredPayloadType, c]));
    assert.strictEqual(byPt.get(111).mimeType, 'audio/opus');
    assert.strictEqual(byPt.get(96).mimeType, 'video/VP8');
    assert.deepStrictEqual(byPt.get(100).parameters, { apt: 96 });
    assert.strictEqual(byPt.get(98).mimeType, 'video/VP9');
    assert.strictEqual(byPt.get(98).parameters['profile-id'], 2);
    assert.deepStrictEqual(byPt.get(101).parameters, { apt: 98 });
    assert.strictEqual(byPt.get(107).mimeType, 'video/H264');
    assert.strictEqual(byPt.get(107).parameters['profile-level-id'], '4d0032');
    assert.deepStrictEqual(byPt.get(102).parameters, { apt: 107 });
  });

  it('registers H264 Constrained Baseline and High (packetization-mode 1) and VP9 profile 0', () => {
    const video = routerCaps.codecs.filter(c => c.kind === 'video' && !/rtx/i.test(c.mimeType));
    const h264 = video.filter(c => c.mimeType === 'video/H264').map(c => c.parameters['profile-level-id']);
    assert.ok(h264.includes('42e01f'), `H264 42e01f missing: ${h264}`);
    assert.ok(h264.includes('640032'), `H264 640032 missing: ${h264}`);
    for (const c of video.filter(v => v.mimeType === 'video/H264')) {
      assert.strictEqual(c.parameters['packetization-mode'], 1);
    }
    const vp9 = video.filter(c => c.mimeType === 'video/VP9').map(c => c.parameters['profile-id']);
    assert.deepStrictEqual(vp9.sort(), [0, 2]);
    // Every video codec has its own rtx.
    for (const c of video) {
      assert.ok(routerCaps.codecs.some(r => /rtx/i.test(r.mimeType) && r.parameters.apt === c.preferredPayloadType),
        `no rtx for ${c.mimeType} pt ${c.preferredPayloadType}`);
    }
  });
});

describe('WHIP codec negotiation', () => {
  it('Safari: skips Constrained High (unsupported) and picks Constrained Baseline 42e01f with its rtx', () => {
    const { parsed, plan, mediaPlans } = videoPlan(OFFERS.SAFARI);
    const negotiated = negotiateProducerRtpParameters(plan.rtpParameters, routerCaps);
    assert.strictEqual(main(negotiated).mimeType, 'video/H264');
    assert.strictEqual(main(negotiated).payloadType, 98);
    assert.strictEqual(main(negotiated).parameters['profile-level-id'], '42e01f');
    assert.strictEqual(main(negotiated).parameters['packetization-mode'], 1);
    assert.strictEqual(rtx(negotiated).payloadType, 99);
    assert.deepStrictEqual(rtx(negotiated).parameters, { apt: 98 });
    assert.strictEqual(negotiated.codecs.length, 2);
    assertRouterAccepts(negotiated);

    const audioPlan = mediaPlans.find(p => p.kind === 'audio');
    const audio = negotiateProducerRtpParameters(audioPlan.rtpParameters, routerCaps);
    assert.deepStrictEqual(audio.codecs.map(c => [c.mimeType, c.payloadType]), [['audio/opus', 111]]);

    // The answer must carry the chosen PTs (98/99), not the first H264 by
    // name (96 = Constrained High, which the producer does not use).
    const answer = answerFor(parsed, mediaPlans, { 0: audio, 1: negotiated });
    const v = answer.media.find(m => m.type === 'video');
    assert.strictEqual(String(v.payloads), '98 99');
    assert.deepStrictEqual(v.rtp.map(r => [r.payload, r.codec]), [[98, 'H264'], [99, 'rtx']]);
    const fmtp98 = v.fmtp.find(f => f.payload === 98).config;
    assert.match(fmtp98, /profile-level-id=42e01f/);
    assert.match(fmtp98, /packetization-mode=1/);
    assert.strictEqual(v.fmtp.find(f => f.payload === 99).config, 'apt=98');
    const a = answer.media.find(m => m.type === 'audio');
    assert.strictEqual(String(a.payloads), '111');
  });

  it('OBS: single H264 42e01f without rtx is accepted as offered', () => {
    const { parsed, mediaPlans } = videoPlan(OFFERS.OBS);
    const video = negotiateProducerRtpParameters(mediaPlans[1].rtpParameters, routerCaps);
    const audio = negotiateProducerRtpParameters(mediaPlans[0].rtpParameters, routerCaps);
    assert.deepStrictEqual(video.codecs.map(c => [c.mimeType, c.payloadType]), [['video/H264', 96]]);
    assert.strictEqual(video.codecs[0].parameters['profile-level-id'], '42e01f');
    assertRouterAccepts(video);
    assertRouterAccepts(audio);
    const answer = answerFor(parsed, mediaPlans, { 0: audio, 1: video });
    assert.strictEqual(String(answer.media[1].payloads), '96');
  });

  it('High-first: picks H264 High and keeps an all-digit profile-level-id as a string', () => {
    const { parsed, plan, mediaPlans } = videoPlan(OFFERS.HIGH_FIRST);
    assert.strictEqual(plan.rtpParameters.codecs[0].parameters['profile-level-id'], '640028');
    const negotiated = negotiateProducerRtpParameters(plan.rtpParameters, routerCaps);
    assert.strictEqual(main(negotiated).mimeType, 'video/H264');
    assert.strictEqual(main(negotiated).payloadType, 102);
    assert.strictEqual(rtx(negotiated).payloadType, 103);
    assertRouterAccepts(negotiated);
    const answer = answerFor(parsed, mediaPlans, { 0: negotiated });
    assert.strictEqual(String(answer.media[0].payloads), '102 103');
    assert.match(answer.media[0].fmtp.find(f => f.payload === 102).config, /profile-level-id=640028/);
  });

  it('VP9-first: picks VP9 profile 0 (not the router-preferred profile 2 at PT 98)', () => {
    const { parsed, plan, mediaPlans } = videoPlan(OFFERS.VP9_FIRST);
    const negotiated = negotiateProducerRtpParameters(plan.rtpParameters, routerCaps);
    assert.strictEqual(main(negotiated).mimeType, 'video/VP9');
    assert.strictEqual(main(negotiated).payloadType, 98);
    assert.strictEqual(main(negotiated).parameters['profile-id'], 0);
    assert.strictEqual(rtx(negotiated).payloadType, 99);
    assertRouterAccepts(negotiated);
    const answer = answerFor(parsed, mediaPlans, { 0: negotiated });
    assert.strictEqual(String(answer.media[0].payloads), '98 99');
  });

  it('Chrome (VP8 first): unchanged — VP8 96 with rtx 97', () => {
    const { parsed, plan, mediaPlans } = videoPlan(OFFERS.CHROME);
    const negotiated = negotiateProducerRtpParameters(plan.rtpParameters, routerCaps);
    assert.deepStrictEqual(negotiated.codecs.map(c => [c.mimeType, c.payloadType]),
      [['video/VP8', 96], ['video/rtx', 97]]);
    assertRouterAccepts(negotiated);
    const audio = negotiateProducerRtpParameters(mediaPlans[0].rtpParameters, routerCaps);
    const answer = answerFor(parsed, mediaPlans, { 0: audio, 1: negotiated });
    assert.strictEqual(String(answer.media[1].payloads), '96 97');
    assert.strictEqual(String(answer.media[0].payloads), '111');
  });

  it('unsupported-only offer: UnsupportedError naming what was offered and what is supported', () => {
    const { plan } = videoPlan(OFFERS.UNSUPPORTED);
    assert.throws(
      () => negotiateProducerRtpParameters(plan.rtpParameters, routerCaps),
      (err) => {
        assert.strictEqual(err.name, 'UnsupportedError');
        // The WHIP handler's 406 branch keys on this prefix.
        assert.match(err.message, /^unsupported codec/);
        assert.match(err.message, /offered: video\/H265.*video\/AV1/);
        assert.match(err.message, /supported: .*video\/VP8/);
        assert.match(err.message, /video\/H264 profile-level-id=42e01f packetization-mode=1/);
        assert.doesNotMatch(err.message, /audio\/opus/, 'supported list is limited to the offered kind');
        return true;
      },
    );
  });
});

describe('parseOffer candidate list', () => {
  it('lists every offered media codec in offer order, each followed by its own rtx', () => {
    const { plan } = videoPlan(OFFERS.SAFARI);
    assert.deepStrictEqual(
      plan.rtpParameters.codecs.map(c => [c.mimeType, c.payloadType, c.parameters.apt]),
      [
        ['video/H264', 96, undefined], ['video/rtx', 97, 96],
        ['video/H264', 98, undefined], ['video/rtx', 99, 98],
        ['video/H264', 100, undefined], ['video/rtx', 101, 100],
        ['video/H264', 127, undefined], ['video/rtx', 125, 127],
        ['video/VP8', 104, undefined], ['video/rtx', 105, 104],
        ['video/VP9', 106, undefined], ['video/rtx', 107, 106],
      ],
    );
  });
});

describe('WHEP answers for existing codecs are unchanged', () => {
  // WHEP passes consumer rtpParameters (router PTs) to buildAnswer with the
  // viewer's recvonly offer. The exact-PT preference only applies when the
  // viewer offered the SAME codec at that PT; otherwise the legacy
  // first-by-name lookup is used, exactly as before.
  function viewerOffer() {
    return sdpTransform.parse(OFFERS.CHROME.replace(/a=sendonly/g, 'a=recvonly'));
  }
  function consumerParams(capPt) {
    const cap = routerCaps.codecs.find(c => c.preferredPayloadType === capPt);
    return {
      mid: '1',
      codecs: [{ mimeType: cap.mimeType, payloadType: cap.preferredPayloadType, clockRate: cap.clockRate,
        parameters: { ...cap.parameters }, rtcpFeedback: [] }],
      headerExtensions: [], encodings: [{ ssrc: 5555 }], rtcp: { cname: 'c' },
    };
  }
  function answeredVideoPt(capPt) {
    const parsed = viewerOffer();
    const ans = sdpTransform.parse(buildAnswer({
      transport: fakeTransport, producers: [null, { participantId: 'p', rtpParameters: consumerParams(capPt) }],
      parsedOffer: parsed,
    }));
    return ans.media[1].rtp[0].payload;
  }

  it('VP8 (router 96) → 96', () => assert.strictEqual(answeredVideoPt(96), 96));
  it('VP9 profile 2 (router 98; viewer 98 is profile 0) → first VP9 by name, 98', () => {
    assert.strictEqual(answeredVideoPt(98), 98);
  });
  it('H264 Main (router 107; viewer has no 107) → first H264 by name, 103', () => {
    assert.strictEqual(answeredVideoPt(107), 103);
  });
  it('H264 Constrained Baseline (router 109; viewer offers 42e01f at 109) → 109, the PT mediasoup sends', () => {
    assert.strictEqual(answeredVideoPt(109), 109);
  });
});
