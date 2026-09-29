/**
 * Unit tests for src/whip/sdpUtils.js — SDP parsing/building logic for WHIP/WHEP.
 *
 * Tests cover:
 *   - extractDtlsParameters: fingerprint extraction + DTLS role negotiation
 *   - buildRtpParameters: codec parsing, RTX handling, SSRC/cname extraction
 *   - parseOffer: full offer parsing (DTLS + ICE + media plans)
 *   - buildAnswer: payload-type alignment, extension remapping, SSRC propagation
 *   - parseFmtp/fmtpString: parameter serialization round-trip
 *   - Edge cases: missing fingerprints, malformed SDP, no RTX, multi-codec
 */

'use strict';

const assert = require('assert');
const sdpTransform = require('sdp-transform');
const { parseOffer, buildAnswer } = require('../src/whip/sdpUtils');

// Minimal VP8 offer (Chrome-style WHIP)
const MINIMAL_VP8_OFFER = `v=0
o=- 123456 2 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0
a=msid-semantic: WMS *
m=video 9 UDP/TLS/RTP/SAVPF 96 97
c=IN IP4 0.0.0.0
a=rtcp:9 IN IP4 0.0.0.0
a=ice-ufrag:abcd
a=ice-pwd:efgh1234567890abcdef1234
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99
a=setup:actpass
a=mid:0
a=sendonly
a=rtcp-mux
a=rtcp-rsize
a=rtpmap:96 VP8/90000
a=rtpmap:97 rtx/90000
a=fmtp:97 apt=96
a=rtcp-fb:96 nack
a=rtcp-fb:96 nack pli
a=ssrc:11111 cname:test-cname
a=ssrc:22222 cname:test-cname
a=ssrc-group:FID 11111 22222
a=extmap:1 urn:ietf:params:rtp-hdrext:sdes:mid
a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time
`;

// Opus audio offer
const OPUS_AUDIO_OFFER = `v=0
o=- 789 1 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=ice-ufrag:wxyz
a=ice-pwd:abcdef1234567890abcdef12
a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00
a=setup:actpass
a=mid:0
a=sendonly
a=rtcp-mux
a=rtpmap:111 opus/48000/2
a=fmtp:111 minptime=10;useinbandfec=1
a=ssrc:33333 cname:audio-cname
a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level
`;

// H.264 offer with more fmtp params
const H264_OFFER = `v=0
o=- 456 1 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0
m=video 9 UDP/TLS/RTP/SAVPF 102 103
c=IN IP4 0.0.0.0
a=ice-ufrag:h264
a=ice-pwd:12345678901234567890abcd
a=fingerprint:sha-256 FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00:FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00
a=setup:active
a=mid:0
a=sendonly
a=rtcp-mux
a=rtpmap:102 H264/90000
a=rtpmap:103 rtx/90000
a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f
a=fmtp:103 apt=102
a=rtcp-fb:102 nack
a=rtcp-fb:102 ccm fir
a=ssrc:44444 cname:h264-cname
a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01
`;

function makeReq({ params = {}, headers = {}, body = {} } = {}) {
  return { params, headers, body };
}

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`✔ ${name}`);
    return true;
  } catch (err) {
    console.error(`✘ ${name}: ${err.message}`);
    if (err.stack) console.error(err.stack);
    return false;
  }
}

// ──────────────────────────────────────────────────────────────────────
// parseOffer tests
// ──────────────────────────────────────────────────────────────────────

async function testParseOfferVP8() {
  const result = parseOffer(MINIMAL_VP8_OFFER);
  assert.ok(result.dtlsParameters, 'has dtlsParameters');
  assert.strictEqual(result.dtlsParameters.role, 'client', 'setup=actpass → role: client (remote=client, mediasoup passive)');
  assert.strictEqual(result.dtlsParameters.fingerprints[0].algorithm, 'sha-256');
  assert.strictEqual(result.mediaPlans.length, 1, 'one media plan');
  const plan = result.mediaPlans[0];
  assert.strictEqual(plan.kind, 'video');
  assert.strictEqual(plan.mid, '0');
  assert.strictEqual(plan.rtpParameters.codecs.length, 2, 'VP8 + rtx');
  assert.strictEqual(plan.rtpParameters.codecs[0].mimeType, 'video/VP8');
  assert.strictEqual(plan.rtpParameters.codecs[0].payloadType, 96);
  assert.strictEqual(plan.rtpParameters.codecs[1].mimeType, 'video/rtx');
  assert.deepStrictEqual(plan.rtpParameters.codecs[1].parameters, { apt: 96 });
  assert.strictEqual(plan.rtpParameters.encodings[0].ssrc, 11111);
  assert.strictEqual(plan.rtpParameters.encodings[0].rtx.ssrc, 22222);
  assert.strictEqual(plan.rtpParameters.rtcp.cname, 'test-cname');
}

async function testParseOfferOpus() {
  const result = parseOffer(OPUS_AUDIO_OFFER);
  assert.strictEqual(result.mediaPlans.length, 1);
  const plan = result.mediaPlans[0];
  assert.strictEqual(plan.kind, 'audio');
  assert.strictEqual(plan.rtpParameters.codecs[0].mimeType, 'audio/opus');
  assert.strictEqual(plan.rtpParameters.codecs[0].channels, 2);
  assert.deepStrictEqual(plan.rtpParameters.codecs[0].parameters, { minptime: 10, useinbandfec: 1 });
  assert.strictEqual(plan.rtpParameters.encodings[0].ssrc, 33333);
  assert.strictEqual(plan.rtpParameters.encodings[0].rtx, undefined, 'no rtx for audio');
}

async function testParseOfferH264() {
  const result = parseOffer(H264_OFFER);
  assert.strictEqual(result.dtlsParameters.role, 'client', 'setup=active → role: client (remote=client, mediasoup server)');
  const plan = result.mediaPlans[0];
  assert.strictEqual(plan.rtpParameters.codecs[0].mimeType, 'video/H264');
  const params = plan.rtpParameters.codecs[0].parameters;
  assert.strictEqual(params['level-asymmetry-allowed'], 1);
  assert.strictEqual(params['packetization-mode'], 1);
  assert.strictEqual(params['profile-level-id'], '42e01f');
  assert.strictEqual(plan.rtpParameters.rtcp.cname, 'h264-cname');
}

async function testParseOfferMissingFingerprint() {
  const offerNoFp = `v=0
o=- 1 1 IN IP4 127.0.0.1
s=-
t=0 0
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=ice-ufrag:test
a=ice-pwd:testpassword1234567890ab
a=mid:0
a=rtpmap:96 VP8/90000
a=ssrc:99999 cname:no-fp
`;
  try {
    parseOffer(offerNoFp);
    assert.fail('should have thrown');
  } catch (err) {
    assert.match(err.message, /no DTLS fingerprint/);
  }
}

async function testParseOfferNoUsableCodec() {
  const offerOnlyRtx = `v=0
o=- 1 1 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0
m=video 9 UDP/TLS/RTP/SAVPF 97
c=IN IP4 0.0.0.0
a=ice-ufrag:test
a=ice-pwd:testpassword1234567890ab
a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00
a=setup:actpass
a=mid:0
a=rtpmap:97 rtx/90000
`;
  try {
    parseOffer(offerOnlyRtx);
    assert.fail('should have thrown');
  } catch (err) {
    assert.match(err.message, /no usable codec/);
  }
}

async function testParseOfferNoRtx() {
  const offerNoRtx = `v=0
o=- 1 1 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=ice-ufrag:test
a=ice-pwd:testpassword1234567890ab
a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00
a=setup:actpass
a=mid:0
a=rtpmap:96 VP8/90000
a=ssrc:55555 cname:no-rtx-cname
`;
  const result = parseOffer(offerNoRtx);
  const plan = result.mediaPlans[0];
  assert.strictEqual(plan.rtpParameters.codecs.length, 1, 'only main codec, no rtx');
  assert.strictEqual(plan.rtpParameters.codecs[0].mimeType, 'video/VP8');
  assert.strictEqual(plan.rtpParameters.encodings[0].rtx, undefined);
}

async function testParseOfferMultipleMedia() {
  const offerAudioVideo = `v=0
o=- 1 1 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=ice-ufrag:test
a=ice-pwd:testpassword1234567890ab
a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00
a=setup:actpass
a=mid:0
a=rtpmap:111 opus/48000/2
a=ssrc:10000 cname:multi
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=mid:1
a=rtpmap:96 VP8/90000
a=ssrc:20000 cname:multi
`;
  const result = parseOffer(offerAudioVideo);
  assert.strictEqual(result.mediaPlans.length, 2);
  assert.strictEqual(result.mediaPlans[0].kind, 'audio');
  assert.strictEqual(result.mediaPlans[0].mid, '0');
  assert.strictEqual(result.mediaPlans[1].kind, 'video');
  assert.strictEqual(result.mediaPlans[1].mid, '1');
}

async function testParseOfferDtlsSetupPassive() {
  // `dtlsParameters.role` is the REMOTE peer's role passed to mediasoup
  // `transport.connect()`. Remote setup:passive means remote IS the server
  // (waiting). So the role value is 'server' — and mediasoup will act as
  // client (DTLS-active, sending ClientHello).
  const offerPassive = MINIMAL_VP8_OFFER.replace('a=setup:actpass', 'a=setup:passive');
  const result = parseOffer(offerPassive);
  assert.strictEqual(result.dtlsParameters.role, 'server', 'setup=passive → remote is server');
}

async function testParseOfferDtlsSetupActive() {
  // Remote setup:active means remote IS the client (will send ClientHello).
  // role value 'client' — mediasoup will act as server (DTLS-passive, waiting).
  const offerActive = MINIMAL_VP8_OFFER.replace('a=setup:actpass', 'a=setup:active');
  const result = parseOffer(offerActive);
  assert.strictEqual(result.dtlsParameters.role, 'client', 'setup=active → remote is client');
}

async function testParseOfferDtlsSetupActpass() {
  // setup:actpass: remote can be either role. We pick role='client' so
  // mediasoup acts as server (DTLS-passive). This is the WebRTC convention
  // for a server answering a browser/Pion publisher.
  const result = parseOffer(MINIMAL_VP8_OFFER);
  assert.strictEqual(result.dtlsParameters.role, 'client', 'setup=actpass → remote is client (mediasoup passive)');
}

async function testParseOfferHeaderExtensionFiltering() {
  const offerWithExtraExts = `v=0
o=- 1 1 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=ice-ufrag:test
a=ice-pwd:testpassword1234567890ab
a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00
a=setup:actpass
a=mid:0
a=rtpmap:96 VP8/90000
a=ssrc:12345 cname:ext-test
a=extmap:1 urn:ietf:params:rtp-hdrext:sdes:mid
a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/video-content-type
a=extmap:3 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time
`;
  const result = parseOffer(offerWithExtraExts);
  const plan = result.mediaPlans[0];
  assert.strictEqual(plan.rtpParameters.headerExtensions.length, 2, 'filtered unsupported ext');
  const uris = plan.rtpParameters.headerExtensions.map(e => e.uri);
  assert.ok(uris.includes('urn:ietf:params:rtp-hdrext:sdes:mid'));
  assert.ok(uris.includes('http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time'));
  assert.ok(!uris.includes('http://www.webrtc.org/experiments/rtp-hdrext/video-content-type'));
}

async function testParseOfferRtcpFeedback() {
  const result = parseOffer(MINIMAL_VP8_OFFER);
  const plan = result.mediaPlans[0];
  const fb = plan.rtpParameters.codecs[0].rtcpFeedback;
  assert.ok(Array.isArray(fb));
  assert.ok(fb.some(f => f.type === 'nack' && f.parameter === ''));
  assert.ok(fb.some(f => f.type === 'nack' && f.parameter === 'pli'));
}

// ──────────────────────────────────────────────────────────────────────
// buildAnswer tests
// ──────────────────────────────────────────────────────────────────────

async function testBuildAnswerPayloadTypeAlignment() {
  const { parsed, mediaPlans } = parseOffer(MINIMAL_VP8_OFFER);

  // Mock transport
  const transport = {
    iceParameters: { usernameFragment: 'server-ufrag', password: 'server-pwd-1234567890ab' },
    iceCandidates: [{ protocol: 'udp', ip: '192.168.1.1', port: 10000, type: 'host', priority: 2130706431, component: 1 }],
    dtlsParameters: {
      role: 'client',
      fingerprints: [{ algorithm: 'sha-256', value: '00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF' }]
    }
  };

  // Mock producer with different payload types (mediasoup defaults)
  const producers = [{
    rtpParameters: {
      mid: '0',
      codecs: [
        { mimeType: 'video/VP8', payloadType: 101, clockRate: 90000, parameters: {}, rtcpFeedback: [{ type: 'nack', parameter: '' }] },
        { mimeType: 'video/rtx', payloadType: 102, clockRate: 90000, parameters: { apt: 101 }, rtcpFeedback: [] }
      ],
      encodings: [{ ssrc: 60000, rtx: { ssrc: 70000 } }],
      rtcp: { cname: 'server-cname' },
      headerExtensions: [
        { uri: 'urn:ietf:params:rtp-hdrext:sdes:mid', id: 10 },
        { uri: 'http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time', id: 11 }
      ]
    }
  }];

  const answerSdp = buildAnswer({ transport, producers, parsedOffer: parsed });
  const answerParsed = sdpTransform.parse(answerSdp);

  const videoM = answerParsed.media[0];
  assert.strictEqual(videoM.type, 'video');

  // Answer MUST use offer's payload types (96, 97), not producer's (101, 102)
  const payloads = videoM.payloads.split(' ').map(Number);
  assert.ok(payloads.includes(96), 'answer uses offer PT 96');
  assert.ok(payloads.includes(97), 'answer uses offer PT 97');
  assert.ok(!payloads.includes(101), 'answer does not use producer PT 101');

  const vp8Rtp = videoM.rtp.find(r => r.codec === 'VP8');
  assert.strictEqual(vp8Rtp.payload, 96);
  const rtxRtp = videoM.rtp.find(r => r.codec === 'rtx');
  assert.strictEqual(rtxRtp.payload, 97);

  const rtxFmtp = videoM.fmtp.find(f => f.payload === 97);
  assert.strictEqual(rtxFmtp.config, 'apt=96');
}

async function testBuildAnswerExtensionRemapping() {
  const { parsed } = parseOffer(MINIMAL_VP8_OFFER);

  const transport = {
    iceParameters: { usernameFragment: 'srv', password: '12345678901234567890abcd' },
    iceCandidates: [{ protocol: 'udp', ip: '10.0.0.1', port: 9000, type: 'host', priority: 1000000, component: 1 }],
    dtlsParameters: {
      role: 'server',
      fingerprints: [{ algorithm: 'sha-256', value: 'FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00:FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00' }]
    }
  };

  const producers = [{
    rtpParameters: {
      mid: '0',
      codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000, parameters: {}, rtcpFeedback: [] }],
      encodings: [{ ssrc: 80000 }],
      rtcp: { cname: 'test' },
      headerExtensions: [
        { uri: 'urn:ietf:params:rtp-hdrext:sdes:mid', id: 99 },
        { uri: 'http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time', id: 88 }
      ]
    }
  }];

  const answerSdp = buildAnswer({ transport, producers, parsedOffer: parsed });
  const answerParsed = sdpTransform.parse(answerSdp);
  const videoM = answerParsed.media[0];

  // Answer MUST use offer's extension IDs (1, 2), not producer's (99, 88)
  const midExt = videoM.ext.find(e => e.uri === 'urn:ietf:params:rtp-hdrext:sdes:mid');
  assert.strictEqual(midExt.value, 1, 'remapped to offer ID 1');
  const absTimeExt = videoM.ext.find(e => e.uri === 'http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time');
  assert.strictEqual(absTimeExt.value, 2, 'remapped to offer ID 2');
}

async function testBuildAnswerSsrcPropagation() {
  const { parsed } = parseOffer(MINIMAL_VP8_OFFER);

  const transport = {
    iceParameters: { usernameFragment: 'x', password: '12345678901234567890abcd' },
    iceCandidates: [{ protocol: 'udp', ip: '1.2.3.4', port: 5000, type: 'host', priority: 500, component: 1 }],
    dtlsParameters: {
      role: 'server',
      fingerprints: [{ algorithm: 'sha-256', value: '11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11' }]
    }
  };

  const producers = [{
    rtpParameters: {
      mid: '0',
      codecs: [
        { mimeType: 'video/VP8', payloadType: 96, clockRate: 90000, parameters: {}, rtcpFeedback: [] },
        { mimeType: 'video/rtx', payloadType: 97, clockRate: 90000, parameters: { apt: 96 }, rtcpFeedback: [] }
      ],
      encodings: [{ ssrc: 90000, rtx: { ssrc: 91000 } }],
      rtcp: { cname: 'answer-cname' },
      headerExtensions: []
    }
  }];

  const answerSdp = buildAnswer({ transport, producers, parsedOffer: parsed });
  const answerParsed = sdpTransform.parse(answerSdp);
  const videoM = answerParsed.media[0];

  assert.ok(videoM.ssrcs, 'answer has ssrcs');
  assert.strictEqual(videoM.ssrcs.length, 2);
  const mainSsrc = videoM.ssrcs.find(s => s.id === 90000 && s.attribute === 'cname');
  assert.strictEqual(mainSsrc.value, 'answer-cname');
  const rtxSsrc = videoM.ssrcs.find(s => s.id === 91000 && s.attribute === 'cname');
  assert.ok(rtxSsrc);

  assert.ok(videoM.ssrcGroups);
  assert.strictEqual(videoM.ssrcGroups.length, 1);
  assert.strictEqual(videoM.ssrcGroups[0].semantics, 'FID');
  assert.strictEqual(videoM.ssrcGroups[0].ssrcs, '90000 91000');
}

// B5 (chat call shelf audit) — a simulcast publisher only sends every layer
// when the answer accepts the rids with `recv` lines.
const SIMULCAST_VP8_OFFER = MINIMAL_VP8_OFFER
  .replace(/a=ssrc:.*\n/g, '')
  .replace(/a=ssrc-group:.*\n/g, '')
  .replace('a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time\n',
    'a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time\n'
    + 'a=extmap:10 urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id\n'
    + 'a=extmap:11 urn:ietf:params:rtp-hdrext:sdes:repaired-rtp-stream-id\n'
    + 'a=rid:q send\na=rid:h send\na=rid:f send\na=simulcast:send q;h;f\n');

async function testParseOfferSimulcastEncodings() {
  const { mediaPlans } = parseOffer(SIMULCAST_VP8_OFFER);
  const enc = mediaPlans[0].rtpParameters.encodings;
  assert.deepStrictEqual(enc.map((e) => e.rid), ['q', 'h', 'f'], 'one encoding per rid, lowest first');
  const exts = mediaPlans[0].rtpParameters.headerExtensions.map((e) => e.uri);
  assert.ok(exts.includes('urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id'), 'rtp-stream-id kept for rid demux');
}

async function testBuildAnswerEchoesSimulcastRids() {
  const { parsed } = parseOffer(SIMULCAST_VP8_OFFER);
  const transport = {
    iceParameters: { usernameFragment: 'x', password: '12345678901234567890abcd' },
    iceCandidates: [{ protocol: 'udp', ip: '1.2.3.4', port: 5000, type: 'host', priority: 500, component: 1 }],
    dtlsParameters: { role: 'server', fingerprints: [{ algorithm: 'sha-256', value: '11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11' }] },
  };
  const producers = [{
    rtpParameters: {
      mid: '0',
      codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000, parameters: {}, rtcpFeedback: [] }],
      encodings: [{ rid: 'q' }, { rid: 'h' }, { rid: 'f' }],
      rtcp: { cname: 'c' },
      headerExtensions: [{ uri: 'urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id', id: 10 }],
    },
  }];
  const answerSdp = buildAnswer({ transport, producers, parsedOffer: parsed });
  assert.ok(/a=rid:q recv/.test(answerSdp) && /a=rid:h recv/.test(answerSdp) && /a=rid:f recv/.test(answerSdp), 'every rid accepted');
  assert.ok(/a=simulcast:recv q;h;f/.test(answerSdp), 'simulcast recv list in the offer\'s order');
  const m = sdpTransform.parse(answerSdp).media[0];
  assert.ok((m.ext || []).some((e) => e.uri === 'urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id' && e.value === 10), 'rtp-stream-id at the offer\'s id');

  // A single-encoding producer answers exactly as before: no rid, no simulcast.
  const { parsed: plain } = parseOffer(MINIMAL_VP8_OFFER);
  const single = buildAnswer({ transport, producers: [{ rtpParameters: { ...producers[0].rtpParameters, encodings: [{ ssrc: 90000 }] } }], parsedOffer: plain });
  assert.ok(!/a=rid:|a=simulcast/.test(single));
}

async function testBuildAnswerNoRtx() {
  const { parsed } = parseOffer(OPUS_AUDIO_OFFER);

  const transport = {
    iceParameters: { usernameFragment: 'a', password: '12345678901234567890abcd' },
    iceCandidates: [{ protocol: 'udp', ip: '5.6.7.8', port: 6000, type: 'host', priority: 100, component: 1 }],
    dtlsParameters: {
      role: 'server',
      fingerprints: [{ algorithm: 'sha-256', value: '22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22:22' }]
    }
  };

  const producers = [{
    rtpParameters: {
      mid: '0',
      codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2, parameters: { minptime: 10, useinbandfec: 1 }, rtcpFeedback: [] }],
      encodings: [{ ssrc: 40000 }],
      rtcp: { cname: 'opus-cname' },
      headerExtensions: []
    }
  }];

  const answerSdp = buildAnswer({ transport, producers, parsedOffer: parsed });
  const answerParsed = sdpTransform.parse(answerSdp);
  const audioM = answerParsed.media[0];

  assert.strictEqual(audioM.rtp.length, 1, 'only main codec, no rtx');
  assert.strictEqual(audioM.ssrcs.length, 1, 'only main ssrc');
  assert.strictEqual(audioM.ssrcGroups, undefined, 'no FID group');
}

async function testBuildAnswerDtlsSetupNegotiation() {
  const { parsed } = parseOffer(H264_OFFER); // setup=active

  const transport = {
    iceParameters: { usernameFragment: 'b', password: '12345678901234567890abcd' },
    iceCandidates: [{ protocol: 'udp', ip: '9.9.9.9', port: 7000, type: 'host', priority: 999, component: 1 }],
    dtlsParameters: {
      role: 'server',
      fingerprints: [{ algorithm: 'sha-256', value: '33:33:33:33:33:33:33:33:33:33:33:33:33:33:33:33:33:33:33:33:33:33:33:33:33:33:33:33:33:33:33:33' }]
    }
  };

  const producers = [{
    rtpParameters: {
      mid: '0',
      codecs: [{ mimeType: 'video/H264', payloadType: 102, clockRate: 90000, parameters: {}, rtcpFeedback: [] }],
      encodings: [{ ssrc: 50000 }],
      rtcp: { cname: 'h264' },
      headerExtensions: []
    }
  }];

  const answerSdp = buildAnswer({ transport, producers, parsedOffer: parsed });
  const answerParsed = sdpTransform.parse(answerSdp);
  const videoM = answerParsed.media[0];

  // transport role=server → answer setup=passive
  assert.strictEqual(videoM.setup, 'passive');
}

async function testBuildAnswerFingerprintPriorityOrder() {
  const { parsed } = parseOffer(MINIMAL_VP8_OFFER);

  const transport = {
    iceParameters: { usernameFragment: 'c', password: '12345678901234567890abcd' },
    iceCandidates: [{ protocol: 'udp', ip: '1.1.1.1', port: 8000, type: 'host', priority: 1, component: 1 }],
    dtlsParameters: {
      role: 'client',
      fingerprints: [
        { algorithm: 'sha-1', value: 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD' },
        { algorithm: 'sha-256', value: '44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44' }
      ]
    }
  };

  const producers = [{
    rtpParameters: {
      mid: '0',
      codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000, parameters: {}, rtcpFeedback: [] }],
      encodings: [{ ssrc: 12345 }],
      rtcp: { cname: 'test' },
      headerExtensions: []
    }
  }];

  const answerSdp = buildAnswer({ transport, producers, parsedOffer: parsed });
  const answerParsed = sdpTransform.parse(answerSdp);
  const videoM = answerParsed.media[0];

  // sha-256 has higher priority than sha-1
  assert.strictEqual(videoM.fingerprint.type, 'sha-256');
  assert.strictEqual(videoM.fingerprint.hash, '44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44:44');
}

async function testBuildAnswerBundleGroup() {
  const offerAudioVideo = `v=0
o=- 1 1 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=ice-ufrag:test
a=ice-pwd:testpassword1234567890ab
a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00
a=setup:actpass
a=mid:0
a=rtpmap:111 opus/48000/2
a=ssrc:10000 cname:multi
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=mid:1
a=rtpmap:96 VP8/90000
a=ssrc:20000 cname:multi
`;
  const { parsed } = parseOffer(offerAudioVideo);

  const transport = {
    iceParameters: { usernameFragment: 'd', password: '12345678901234567890abcd' },
    iceCandidates: [{ protocol: 'udp', ip: '2.2.2.2', port: 9000, type: 'host', priority: 1, component: 1 }],
    dtlsParameters: {
      role: 'server',
      fingerprints: [{ algorithm: 'sha-256', value: '55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55' }]
    }
  };

  const producers = [
    {
      rtpParameters: {
        mid: '0',
        codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2, parameters: {}, rtcpFeedback: [] }],
        encodings: [{ ssrc: 30000 }],
        rtcp: { cname: 'a' },
        headerExtensions: []
      }
    },
    {
      rtpParameters: {
        mid: '1',
        codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000, parameters: {}, rtcpFeedback: [] }],
        encodings: [{ ssrc: 40000 }],
        rtcp: { cname: 'v' },
        headerExtensions: []
      }
    }
  ];

  const answerSdp = buildAnswer({ transport, producers, parsedOffer: parsed });
  const answerParsed = sdpTransform.parse(answerSdp);

  assert.ok(answerParsed.groups);
  const bundle = answerParsed.groups.find(g => g.type === 'BUNDLE');
  assert.ok(bundle);
  assert.strictEqual(bundle.mids, '0 1');
}

async function testBuildAnswerNullProducerEmitsInactiveSection() {
  // Regression for the 2026-06-01 "order of m-lines doesn't match" Chrome
  // rejection. When a subscriber's offer carries both audio and video
  // recvonly transceivers but the target publisher only has a video
  // producer (or audio is still racing WHIP completion), the SFU used to
  // skip the audio slot in the answer — Chrome strictly enforces equal
  // m-section count + order per RFC 8829 §5.3.1 and rejected with
  // "order of m-lines in answer doesn't match order in offer". The fix:
  // buildAnswer emits a port=0 a=inactive placeholder for any null entry
  // in `producers[]` so the answer's section count + order stay aligned.
  const offerAudioVideo = `v=0
o=- 1 1 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=ice-ufrag:test
a=ice-pwd:testpassword1234567890ab
a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00
a=setup:actpass
a=mid:0
a=rtpmap:111 opus/48000/2
a=ssrc:10000 cname:multi
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=mid:1
a=rtpmap:96 VP8/90000
a=ssrc:20000 cname:multi
`;
  const { parsed } = parseOffer(offerAudioVideo);
  const transport = {
    iceParameters: { usernameFragment: 'd', password: '12345678901234567890abcd' },
    iceCandidates: [{ protocol: 'udp', ip: '2.2.2.2', port: 9000, type: 'host', priority: 1, component: 1 }],
    dtlsParameters: {
      role: 'server',
      fingerprints: [{ algorithm: 'sha-256', value: '55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55' }]
    }
  };
  // Only the video producer; audio slot is null.
  const producers = [
    null,
    {
      participantId: 'hank:screen',
      rtpParameters: {
        mid: '1',
        codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000, parameters: {}, rtcpFeedback: [] }],
        encodings: [{ ssrc: 40000 }],
        rtcp: { cname: 'v' },
        headerExtensions: []
      }
    }
  ];
  const answerSdp = buildAnswer({ transport, producers, parsedOffer: parsed });
  const answerParsed = sdpTransform.parse(answerSdp);

  // Count + order must match the offer exactly.
  assert.strictEqual(answerParsed.media.length, 2, 'answer must have same m-section count as offer');
  assert.strictEqual(answerParsed.media[0].type, 'audio', 'first m-section must stay audio');
  assert.strictEqual(answerParsed.media[1].type, 'video', 'second m-section must stay video');

  // The null slot must be marked inactive — but NOT rejected (port 0),
  // 2026-08-22: a port-0 answer section leaves the BUNDLE group per
  // RFC 8843, and when it's the bundle TAG Chrome then requires every
  // later m-line to be rejected too ('The m= section with mid=1 should
  // be rejected'). Offer-active/no-producer answers port 9 + a=inactive
  // so the BUNDLE stays intact; only offer-REJECTED sections answer 0.
  assert.strictEqual(answerParsed.media[0].port, 9, 'null-producer slot answers an active port (BUNDLE-safe)');
  assert.strictEqual(answerParsed.media[0].direction, 'inactive', 'null-producer slot must be a=inactive');

  // The video slot still carries the producer's msid (colon preserved).
  assert.ok(
    answerSdp.includes('a=msid:hank:screen'),
    'video slot must still include the producer msid'
  );
}

async function testBuildAnswerNullVideoSlotCarriesRtpmap() {
  // Regression for the 2026-08-24 "camera-off ends the OTHER peer's call"
  // cascade. When a subscriber re-WHEPs against a publisher who is mid
  // camera-toggle (audio-only republish), the VIDEO slot answers as the
  // inactive placeholder. That placeholder preserved the offer's payload
  // types but emitted NO a=rtpmap definitions. Audio placeholders got
  // away with it (Chrome offers include static PTs 0/8/9, which are
  // self-describing); video payload types are ALL dynamic, so Chrome had
  // zero resolvable codecs for the m-section and rejected the whole
  // answer with "Failed to set remote video description send parameters
  // for m-section with mid='1'" — the subscriber's session then died.
  // The placeholder must echo the offer's rtpmap (+fmtp/rtcp-fb) so
  // every listed payload type resolves.
  const offerAudioVideo = `v=0
o=- 1 1 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=ice-ufrag:test
a=ice-pwd:testpassword1234567890ab
a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00
a=setup:actpass
a=mid:0
a=rtpmap:111 opus/48000/2
a=ssrc:10000 cname:multi
m=video 9 UDP/TLS/RTP/SAVPF 96 97
c=IN IP4 0.0.0.0
a=mid:1
a=rtpmap:96 VP8/90000
a=rtpmap:97 rtx/90000
a=fmtp:97 apt=96
a=rtcp-fb:96 nack pli
a=ssrc:20000 cname:multi
`;
  const { parsed } = parseOffer(offerAudioVideo);
  const transport = {
    iceParameters: { usernameFragment: 'd', password: '12345678901234567890abcd' },
    iceCandidates: [{ protocol: 'udp', ip: '2.2.2.2', port: 9000, type: 'host', priority: 1, component: 1 }],
    dtlsParameters: {
      role: 'server',
      fingerprints: [{ algorithm: 'sha-256', value: '55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55:55' }]
    }
  };
  // Only the AUDIO producer; video slot is null (audio-only republish).
  const producers = [
    {
      participantId: 'hank',
      rtpParameters: {
        mid: '0',
        codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2, parameters: {}, rtcpFeedback: [] }],
        encodings: [{ ssrc: 30000 }],
        rtcp: { cname: 'a' },
        headerExtensions: []
      }
    },
    null,
  ];
  const answerSdp = buildAnswer({ transport, producers, parsedOffer: parsed });
  const answerParsed = sdpTransform.parse(answerSdp);

  assert.strictEqual(answerParsed.media.length, 2, 'answer must keep both m-sections');
  const videoSection = answerParsed.media[1];
  assert.strictEqual(videoSection.type, 'video');
  assert.strictEqual(videoSection.direction, 'inactive', 'video placeholder must be a=inactive');

  // EVERY payload type listed on the m-line must have an rtpmap entry —
  // this is the assertion that bites on the regression.
  const listedPts = String(videoSection.payloads).split(/\s+/).filter(Boolean).map(Number);
  const rtpmapPts = (videoSection.rtp || []).map((r) => Number(r.payload));
  for (const pt of listedPts) {
    assert.ok(
      rtpmapPts.includes(pt),
      `video placeholder lists PT ${pt} but carries no a=rtpmap for it — ` +
      'Chrome rejects the answer (no resolvable codec on an all-dynamic-PT m-line)'
    );
  }
  // fmtp (apt binding for RTX) must survive too.
  const fmtpPts = (videoSection.fmtp || []).map((f) => Number(f.payload));
  assert.ok(fmtpPts.includes(97), 'video placeholder must keep the rtx apt fmtp');
}

// ──────────────────────────────────────────────────────────────────────
// Helper function tests
// ──────────────────────────────────────────────────────────────────────

async function testFmtpRoundTrip() {
  const { parseFmtp, fmtpString } = require('../src/whip/sdpUtils');

  // parseFmtp is not exported, so we test via parseOffer indirectly.
  // But we can test fmtpString if we patch exports temporarily.
  // For now, test via integration: parse then build should preserve params.
  const result = parseOffer(H264_OFFER);
  const params = result.mediaPlans[0].rtpParameters.codecs[0].parameters;
  assert.deepStrictEqual(params, {
    'level-asymmetry-allowed': 1,
    'packetization-mode': 1,
    'profile-level-id': '42e01f'
  });
}

// ──────────────────────────────────────────────────────────────────────
// Runner
// ──────────────────────────────────────────────────────────────────────

(async () => {
  const tests = [
    // parseOffer
    ['parseOffer parses VP8 offer with RTX', testParseOfferVP8],
    ['parseOffer parses Opus audio offer', testParseOfferOpus],
    ['parseOffer parses H.264 offer with fmtp params', testParseOfferH264],
    ['parseOffer throws on missing fingerprint', testParseOfferMissingFingerprint],
    ['parseOffer throws on no usable codec', testParseOfferNoUsableCodec],
    ['parseOffer handles offer without RTX', testParseOfferNoRtx],
    ['parseOffer handles multiple media sections', testParseOfferMultipleMedia],
    ['parseOffer negotiates DTLS setup=passive → role: server', testParseOfferDtlsSetupPassive],
    ['parseOffer negotiates DTLS setup=active → role: client', testParseOfferDtlsSetupActive],
    ['parseOffer negotiates DTLS setup=actpass → role: client', testParseOfferDtlsSetupActpass],
    ['parseOffer filters unsupported header extensions', testParseOfferHeaderExtensionFiltering],
    ['parseOffer extracts rtcp-fb attributes', testParseOfferRtcpFeedback],

    // buildAnswer
    ['buildAnswer aligns payload types to offer', testBuildAnswerPayloadTypeAlignment],
    ['buildAnswer remaps extension IDs to offer', testBuildAnswerExtensionRemapping],
    ['buildAnswer propagates SSRCs and FID group', testBuildAnswerSsrcPropagation],
    ['buildAnswer handles no RTX gracefully', testBuildAnswerNoRtx],
    ['parseOffer builds one encoding per simulcast rid (B5)', testParseOfferSimulcastEncodings],
    ['buildAnswer echoes simulcast rids as recv (B5)', testBuildAnswerEchoesSimulcastRids],
    ['buildAnswer negotiates DTLS setup correctly', testBuildAnswerDtlsSetupNegotiation],
    ['buildAnswer picks fingerprint by priority order', testBuildAnswerFingerprintPriorityOrder],
    ['buildAnswer includes BUNDLE group', testBuildAnswerBundleGroup],
    ['buildAnswer emits inactive section for null producer slot', testBuildAnswerNullProducerEmitsInactiveSection],
    ['buildAnswer null VIDEO slot carries rtpmap for every listed PT', testBuildAnswerNullVideoSlotCarriesRtpmap],

    // Helpers
    ['fmtp parameter parsing preserves types', testFmtpRoundTrip]
  ];

  let passed = 0;
  for (const [name, fn] of tests) {
    if (await runTest(name, fn)) passed++;
  }

  console.log(`\n${passed}/${tests.length} tests passed`);
  process.exit(passed === tests.length ? 0 : 1);
})();
