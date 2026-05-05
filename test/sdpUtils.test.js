/**
 * Unit tests for src/whip/sdpUtils.js (hub#1046).
 *
 * Validates SDP parsing and answer generation, focusing on:
 *   1. extractDtlsParameters: fingerprint extraction, setup → DTLS role mapping
 *   2. buildRtpParameters: codec parsing, SSRC extraction, RTX pairing
 *   3. buildAnswer: payload type remapping (the 5c1b035 fix), mid assignment, direction
 *   4. PT remapping edge cases: VP8 101→96, opus passthrough, RTX apt updates
 *
 * The PT remapping regression (hub#1046 context):
 * mediasoup assigned VP8 to PT 101, but Chrome expects PT 96 for VP8 and PT 101
 * for RTX. When answer used PT 101, Chrome routed packets to the wrong
 * depacketizer, causing 0 framesDecoded. Fix: remap consumer PTs to match offer PTs.
 */

const assert = require('assert');
const { parseOffer, buildAnswer } = require('../src/whip/sdpUtils');

// ── Test fixtures ─────────────────────────────────────────────────────────────

const OFFER_VP8_PT96 = `v=0
o=- 1234567890 1234567890 IN IP4 0.0.0.0
s=-
t=0 0
a=group:BUNDLE 0 1
a=msid-semantic: WMS stream123
a=ice-ufrag:pub123
a=ice-pwd:pubpassword1234567890
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99
a=setup:actpass
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=rtcp:9 IN IP4 0.0.0.0
a=mid:0
a=sendonly
a=rtcp-mux
a=rtpmap:111 opus/48000/2
a=ssrc:1001 cname:audio-cname
m=video 9 UDP/TLS/RTP/SAVPF 96 97
c=IN IP4 0.0.0.0
a=rtcp:9 IN IP4 0.0.0.0
a=mid:1
a=sendonly
a=rtcp-mux
a=rtpmap:96 VP8/90000
a=rtpmap:97 rtx/90000
a=fmtp:97 apt=96
a=rtcp-fb:96 nack
a=rtcp-fb:96 nack pli
a=rtcp-fb:96 ccm fir
a=ssrc-group:FID 2001 2002
a=ssrc:2001 cname:video-cname
a=ssrc:2002 cname:video-cname
`;

const OFFER_VP8_PT101_MISMATCH = `v=0
o=- 9999999999 9999999999 IN IP4 0.0.0.0
s=-
t=0 0
a=group:BUNDLE 0
a=msid-semantic: WMS stream456
a=ice-ufrag:viewer123
a=ice-pwd:viewerpassword1234567890
a=fingerprint:sha-256 FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00:FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00
a=setup:active
m=video 9 UDP/TLS/RTP/SAVPF 101 102
c=IN IP4 0.0.0.0
a=rtcp:9 IN IP4 0.0.0.0
a=mid:0
a=recvonly
a=rtcp-mux
a=rtpmap:101 VP8/90000
a=rtpmap:102 rtx/90000
a=fmtp:102 apt=101
a=rtcp-fb:101 nack pli
a=ssrc:3001 cname:viewer-cname
`;

const OFFER_AUDIO_ONLY = `v=0
o=- 5555555555 5555555555 IN IP4 0.0.0.0
s=-
t=0 0
a=group:BUNDLE 0
a=msid-semantic: WMS audio-only
a=ice-ufrag:audio123
a=ice-pwd:audiopassword1234567890
a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00
a=setup:passive
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=rtcp:9 IN IP4 0.0.0.0
a=mid:0
a=sendonly
a=rtcp-mux
a=rtpmap:111 opus/48000/2
a=fmtp:111 minptime=10;useinbandfec=1
a=ssrc:4001 cname:audio-only-cname
`;

// ── Mock transport & producer builders ────────────────────────────────────────

function mockTransport() {
  return {
    iceParameters: { usernameFragment: 'sfu123', password: 'sfupassword1234567890' },
    iceCandidates: [
      { foundation: '1', component: 1, protocol: 'udp', priority: 2130706431, ip: '10.0.0.1', port: 30000, type: 'host' }
    ],
    dtlsParameters: {
      role: 'auto',
      fingerprints: [{ algorithm: 'sha-256', value: 'DE:AD:BE:EF:CA:FE:00:11:22:33:44:55:66:77:88:99:DE:AD:BE:EF:CA:FE:00:11:22:33:44:55:66:77:88:99' }]
    }
  };
}

function mockProducer({ kind, mid, payloadType, rtxPayloadType, ssrc, rtxSsrc, mimeType }) {
  const codecs = [{
    mimeType,
    payloadType,
    clockRate: kind === 'audio' ? 48000 : 90000,
    channels: kind === 'audio' ? 2 : undefined,
    parameters: {},
    rtcpFeedback: kind === 'video' ? [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }] : []
  }];
  if (rtxPayloadType && kind === 'video') {
    codecs.push({
      mimeType: 'video/rtx',
      payloadType: rtxPayloadType,
      clockRate: 90000,
      parameters: { apt: payloadType },
      rtcpFeedback: []
    });
  }
  return {
    kind,
    rtpParameters: {
      mid: String(mid),
      codecs,
      headerExtensions: [],
      encodings: [{
        ssrc,
        rtx: rtxSsrc ? { ssrc: rtxSsrc } : undefined
      }],
      rtcp: { cname: `${kind}-cname`, reducedSize: true }
    }
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

async function testExtractDtlsParametersSessionLevel() {
  const { dtlsParameters } = parseOffer(OFFER_VP8_PT96);
  assert.strictEqual(dtlsParameters.role, 'server', 'actpass → server (peer initiates)');
  assert.strictEqual(dtlsParameters.fingerprints.length, 1);
  assert.strictEqual(dtlsParameters.fingerprints[0].algorithm, 'sha-256');
  assert.ok(dtlsParameters.fingerprints[0].value.startsWith('AA:BB:CC'));
}

async function testExtractDtlsParametersSetupActive() {
  const { dtlsParameters } = parseOffer(OFFER_VP8_PT101_MISMATCH);
  assert.strictEqual(dtlsParameters.role, 'server', 'active → server (we wait for peer)');
}

async function testExtractDtlsParametersSetupPassive() {
  const { dtlsParameters } = parseOffer(OFFER_AUDIO_ONLY);
  assert.strictEqual(dtlsParameters.role, 'client', 'passive → client (we initiate)');
}

async function testBuildRtpParametersCodecParsing() {
  const { mediaPlans } = parseOffer(OFFER_VP8_PT96);
  const audioPlan = mediaPlans.find(p => p.kind === 'audio');
  assert.ok(audioPlan, 'audio media plan exists');
  assert.strictEqual(audioPlan.rtpParameters.codecs[0].mimeType, 'audio/opus');
  assert.strictEqual(audioPlan.rtpParameters.codecs[0].payloadType, 111);
  assert.strictEqual(audioPlan.rtpParameters.codecs[0].clockRate, 48000);
  assert.strictEqual(audioPlan.rtpParameters.codecs[0].channels, 2);
}

async function testBuildRtpParametersRtxPairing() {
  const { mediaPlans } = parseOffer(OFFER_VP8_PT96);
  const videoPlan = mediaPlans.find(p => p.kind === 'video');
  assert.ok(videoPlan, 'video media plan exists');
  assert.strictEqual(videoPlan.rtpParameters.codecs.length, 2, 'main + rtx');
  const main = videoPlan.rtpParameters.codecs[0];
  const rtx = videoPlan.rtpParameters.codecs[1];
  assert.strictEqual(main.mimeType, 'video/VP8');
  assert.strictEqual(main.payloadType, 96);
  assert.strictEqual(rtx.mimeType, 'video/rtx');
  assert.strictEqual(rtx.payloadType, 97);
  assert.strictEqual(rtx.parameters.apt, 96, 'rtx apt should reference main PT');
}

async function testBuildRtpParametersSsrcExtraction() {
  const { mediaPlans } = parseOffer(OFFER_VP8_PT96);
  const videoPlan = mediaPlans.find(p => p.kind === 'video');
  const enc0 = videoPlan.rtpParameters.encodings[0];
  assert.strictEqual(enc0.ssrc, 2001, 'primary SSRC from FID group');
  assert.strictEqual(enc0.rtx.ssrc, 2002, 'rtx SSRC from FID group');
  assert.strictEqual(videoPlan.rtpParameters.rtcp.cname, 'video-cname');
}

async function testBuildAnswerPayloadTypeRemapping() {
  // The regression case: offer uses PT 101 for VP8, mediasoup consumer uses PT 96.
  // buildAnswer MUST remap consumer PT → offer PT to avoid Chrome depacketizer mismatch.
  const { mediaPlans } = parseOffer(OFFER_VP8_PT101_MISMATCH);
  const parsedOffer = require('sdp-transform').parse(OFFER_VP8_PT101_MISMATCH);

  const transport = mockTransport();
  const producers = [
    mockProducer({
      kind: 'video',
      mid: 0,
      payloadType: 96, // mediasoup assigned PT 96
      rtxPayloadType: 97,
      ssrc: 5001,
      rtxSsrc: 5002,
      mimeType: 'video/VP8'
    })
  ];

  const answerSdp = buildAnswer({ transport, producers, parsedOffer });
  const parsed = require('sdp-transform').parse(answerSdp);
  const videoM = parsed.media.find(m => m.type === 'video');

  assert.ok(videoM, 'video m-line present');
  const vp8Rtp = videoM.rtp.find(r => r.codec === 'VP8');
  assert.strictEqual(vp8Rtp.payload, 101, 'VP8 PT remapped to offer PT 101 (not consumer PT 96)');

  const rtxRtp = videoM.rtp.find(r => r.codec === 'rtx');
  assert.strictEqual(rtxRtp.payload, 102, 'rtx PT remapped to offer PT 102');

  const rtxFmtp = videoM.fmtp.find(f => f.payload === 102);
  assert.ok(rtxFmtp.config.includes('apt=101'), 'rtx apt updated to match remapped main PT 101');
}

async function testBuildAnswerOpusPassthrough() {
  // When offer PT matches consumer PT, no remapping needed (passthrough case).
  const { mediaPlans } = parseOffer(OFFER_AUDIO_ONLY);
  const parsedOffer = require('sdp-transform').parse(OFFER_AUDIO_ONLY);

  const transport = mockTransport();
  const producers = [
    mockProducer({
      kind: 'audio',
      mid: 0,
      payloadType: 111, // same as offer
      ssrc: 6001,
      mimeType: 'audio/opus'
    })
  ];

  const answerSdp = buildAnswer({ transport, producers, parsedOffer });
  const parsed = require('sdp-transform').parse(answerSdp);
  const audioM = parsed.media.find(m => m.type === 'audio');

  const opusRtp = audioM.rtp.find(r => r.codec === 'opus');
  assert.strictEqual(opusRtp.payload, 111, 'opus PT unchanged (passthrough)');
}

async function testBuildAnswerMidAssignment() {
  const { mediaPlans } = parseOffer(OFFER_VP8_PT96);
  const parsedOffer = require('sdp-transform').parse(OFFER_VP8_PT96);

  const transport = mockTransport();
  const producers = [
    mockProducer({ kind: 'audio', mid: 0, payloadType: 111, ssrc: 7001, mimeType: 'audio/opus' }),
    mockProducer({ kind: 'video', mid: 1, payloadType: 96, rtxPayloadType: 97, ssrc: 7002, rtxSsrc: 7003, mimeType: 'video/VP8' })
  ];

  const answerSdp = buildAnswer({ transport, producers, parsedOffer });
  const parsed = require('sdp-transform').parse(answerSdp);

  assert.strictEqual(String(parsed.media[0].mid), '0', 'audio mid preserved');
  assert.strictEqual(String(parsed.media[1].mid), '1', 'video mid preserved');
  assert.strictEqual(parsed.groups[0].type, 'BUNDLE');
  assert.strictEqual(parsed.groups[0].mids, '0 1', 'BUNDLE includes both mids');
}

async function testBuildAnswerDirectionRecvonly() {
  // For WHEP (server → viewer), answer direction is recvonly (viewer receives).
  const { mediaPlans } = parseOffer(OFFER_VP8_PT101_MISMATCH);
  const parsedOffer = require('sdp-transform').parse(OFFER_VP8_PT101_MISMATCH);

  const transport = mockTransport();
  const producers = [
    mockProducer({ kind: 'video', mid: 0, payloadType: 96, ssrc: 8001, mimeType: 'video/VP8' })
  ];

  const answerSdp = buildAnswer({ transport, producers, parsedOffer });
  const parsed = require('sdp-transform').parse(answerSdp);
  const videoM = parsed.media[0];

  assert.strictEqual(videoM.direction, 'recvonly', 'WHEP answer direction is recvonly (server sends)');
}

async function testBuildAnswerSsrcDeclarations() {
  // Chrome requires a=ssrc lines in sendonly/recvonly answers for RTP demux.
  const { mediaPlans } = parseOffer(OFFER_AUDIO_ONLY);
  const parsedOffer = require('sdp-transform').parse(OFFER_AUDIO_ONLY);

  const transport = mockTransport();
  const producers = [
    mockProducer({ kind: 'audio', mid: 0, payloadType: 111, ssrc: 9001, mimeType: 'audio/opus' })
  ];

  const answerSdp = buildAnswer({ transport, producers, parsedOffer });
  const parsed = require('sdp-transform').parse(answerSdp);
  const audioM = parsed.media[0];

  assert.ok(audioM.ssrcs, 'ssrcs array present');
  assert.ok(audioM.ssrcs.length > 0, 'at least one ssrc declared');
  const cnameAttr = audioM.ssrcs.find(s => s.attribute === 'cname');
  assert.ok(cnameAttr, 'cname attribute present');
  assert.strictEqual(cnameAttr.id, 9001, 'ssrc ID matches encoding ssrc');
}

async function testBuildAnswerRtxSsrcGroupFid() {
  const { mediaPlans } = parseOffer(OFFER_VP8_PT96);
  const parsedOffer = require('sdp-transform').parse(OFFER_VP8_PT96);

  const transport = mockTransport();
  const producers = [
    mockProducer({ kind: 'audio', mid: 0, payloadType: 111, ssrc: 10001, mimeType: 'audio/opus' }),
    mockProducer({ kind: 'video', mid: 1, payloadType: 96, rtxPayloadType: 97, ssrc: 10002, rtxSsrc: 10003, mimeType: 'video/VP8' })
  ];

  const answerSdp = buildAnswer({ transport, producers, parsedOffer });
  const parsed = require('sdp-transform').parse(answerSdp);
  const videoM = parsed.media[1];

  assert.ok(videoM.ssrcGroups, 'ssrcGroups present');
  const fidGroup = videoM.ssrcGroups.find(g => g.semantics === 'FID');
  assert.ok(fidGroup, 'FID group for main+rtx SSRCs');
  assert.strictEqual(fidGroup.ssrcs, '10002 10003', 'FID pairs main and rtx SSRCs');
}

async function main() {
  console.log('\n=== sdpUtils.js unit tests (hub#1046) ===');
  const results = [];
  results.push(await runTest('extractDtlsParameters: session-level fingerprint, actpass → server', testExtractDtlsParametersSessionLevel));
  results.push(await runTest('extractDtlsParameters: setup=active → server', testExtractDtlsParametersSetupActive));
  results.push(await runTest('extractDtlsParameters: setup=passive → client', testExtractDtlsParametersSetupPassive));
  results.push(await runTest('buildRtpParameters: opus codec parsing', testBuildRtpParametersCodecParsing));
  results.push(await runTest('buildRtpParameters: VP8 + rtx pairing', testBuildRtpParametersRtxPairing));
  results.push(await runTest('buildRtpParameters: SSRC extraction from FID group', testBuildRtpParametersSsrcExtraction));
  results.push(await runTest('buildAnswer: PT remapping VP8 101→96 (5c1b035 regression fix)', testBuildAnswerPayloadTypeRemapping));
  results.push(await runTest('buildAnswer: opus PT passthrough (no remapping)', testBuildAnswerOpusPassthrough));
  results.push(await runTest('buildAnswer: mid assignment + BUNDLE', testBuildAnswerMidAssignment));
  results.push(await runTest('buildAnswer: direction=recvonly for WHEP', testBuildAnswerDirectionRecvonly));
  results.push(await runTest('buildAnswer: SSRC declarations for Chrome demux', testBuildAnswerSsrcDeclarations));
  results.push(await runTest('buildAnswer: RTX SSRC FID group', testBuildAnswerRtxSsrcGroupFid));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
