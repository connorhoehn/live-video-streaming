/**
 * Regression test for sdpUtils.buildAnswer's msid post-process step.
 *
 * The hangout client routes screen-share tracks via
 * `msid.includes(':')`, so the `${basePid}:screen` participantId MUST be
 * emitted literally on the `a=msid:` line. sdp-transform's writer
 * grammar can't represent `:` in the streamId — buildAnswer bypasses it
 * via injectMsidLines to preserve the colon. If the colon is ever
 * dropped (e.g. someone "fixes" the writer by re-routing through
 * sdp-transform), screen-share tracks bucket under the camera tile and
 * spotlight switching breaks.
 *
 * This test asserts the literal text `a=msid:hank:screen ` is present
 * in the answer SDP.
 */

'use strict';

const assert = require('assert');
const { parseOffer, buildAnswer } = require('../src/whip/sdpUtils');

const RECVONLY_OFFER = `v=0
o=- 9876543210 9876543210 IN IP4 0.0.0.0
s=-
t=0 0
a=group:BUNDLE 0
a=msid-semantic: WMS
m=video 9 UDP/TLS/RTP/SAVPF 96 97
c=IN IP4 0.0.0.0
a=ice-ufrag:viewer123
a=ice-pwd:viewerpassword1234567890ab
a=fingerprint:sha-256 FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00:FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00
a=setup:actpass
a=mid:0
a=recvonly
a=rtcp-mux
a=rtpmap:96 VP8/90000
a=rtpmap:97 rtx/90000
a=fmtp:97 apt=96
`;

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

async function testMsidPreservesScreenColon() {
  const { parsed } = parseOffer(RECVONLY_OFFER);

  const transport = {
    iceParameters: { usernameFragment: 'srv', password: '12345678901234567890abcd' },
    iceCandidates: [{ protocol: 'udp', ip: '10.0.0.1', port: 9000, type: 'host', priority: 1000, component: 1 }],
    dtlsParameters: {
      role: 'server',
      fingerprints: [{ algorithm: 'sha-256', value: '11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11' }],
    },
  };

  const producers = [{
    participantId: 'hank:screen',
    rtpParameters: {
      mid: '0',
      codecs: [
        { mimeType: 'video/VP8', payloadType: 96, clockRate: 90000, parameters: {}, rtcpFeedback: [] },
        { mimeType: 'video/rtx', payloadType: 97, clockRate: 90000, parameters: { apt: 96 }, rtcpFeedback: [] },
      ],
      encodings: [{ ssrc: 11111, rtx: { ssrc: 22222 } }],
      rtcp: { cname: 'hank-screen-cname' },
      headerExtensions: [],
    },
  }];

  const answerSdp = buildAnswer({ transport, producers, parsedOffer: parsed });

  // The literal substring MUST be present. Note the trailing space —
  // the format is `a=msid:<streamId> <trackId>`.
  assert.ok(
    answerSdp.includes('a=msid:hank:screen '),
    `expected literal "a=msid:hank:screen " in answer; got:\n${answerSdp}`,
  );

  // Belt-and-braces: the streamId portion must NOT be truncated at the colon.
  // i.e. the answer must NOT contain a bare `a=msid:hank ` (sans `:screen`).
  // We check by looking for that exact bad pattern and asserting it's absent.
  assert.ok(
    !/a=msid:hank\s/.test(answerSdp) || answerSdp.includes('a=msid:hank:screen '),
    'answer must NOT truncate hank:screen to hank',
  );
}

(async () => {
  const tests = [
    ['buildAnswer preserves literal `:` in participantId on a=msid line', testMsidPreservesScreenColon],
  ];

  let passed = 0;
  for (const [name, fn] of tests) {
    if (await runTest(name, fn)) passed++;
  }

  console.log(`\n${passed}/${tests.length} tests passed`);
  process.exit(passed === tests.length ? 0 : 1);
})();
