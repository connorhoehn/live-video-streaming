/**
 * Unit tests for WHEP payload type alignment with non-Chrome browsers
 *
 * Task hub#1030: Verify that buildAnswer() PT remapping in sdpUtils.js correctly
 * handles offers from Firefox/Safari which may use different preferredPayloadTypes
 * than Chrome's standard assignments (96=VP8, 111=opus).
 *
 * The router pins preferredPayloadTypes to Chrome's standard (src/app.js L106-130).
 * When a non-Chrome browser offers different PTs, buildAnswer() must remap the answer
 * PTs to match the offer, otherwise wire bytes will use wrong codec assignments.
 *
 * User impact: Firefox and Safari viewers can subscribe to WebRTC streams without
 * payload type mismatch causing zero frames decoded.
 */

const assert = require('assert');
const { buildAnswer } = require('../src/whip/sdpUtils');

// ── Test helpers ─────────────────────────────────────────────────────────────

function makeMockTransport({ iceUfrag = 'test-ufrag', icePwd = 'test-pwd' } = {}) {
  return {
    iceParameters: {
      usernameFragment: iceUfrag,
      password: icePwd
    },
    iceCandidates: [{
      foundation: '1',
      component: 1,
      protocol: 'udp',
      priority: 2130706431,
      ip: '192.168.1.100',
      port: 54321,
      type: 'host'
    }],
    dtlsParameters: {
      role: 'server',
      fingerprints: [{
        algorithm: 'sha-256',
        value: 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99'
      }]
    }
  };
}

function makeMockProducer({ kind = 'video', codecMimeType = 'video/VP8', mid = '0' } = {}) {
  const isAudio = kind === 'audio';
  return {
    rtpParameters: {
      mid,
      codecs: [
        {
          mimeType: codecMimeType,
          payloadType: isAudio ? 111 : 96, // mediasoup's assigned PT (Chrome standard)
          clockRate: isAudio ? 48000 : 90000,
          channels: isAudio ? 2 : undefined,
          parameters: isAudio ? {} : { 'x-google-start-bitrate': 1000 },
          rtcpFeedback: isAudio ? [] : [
            { type: 'nack', parameter: '' },
            { type: 'nack', parameter: 'pli' },
            { type: 'goog-remb', parameter: '' }
          ]
        },
        {
          mimeType: isAudio ? 'audio/rtx' : 'video/rtx',
          payloadType: isAudio ? 112 : 97,
          clockRate: isAudio ? 48000 : 90000,
          parameters: { apt: isAudio ? 111 : 96 },
          rtcpFeedback: []
        }
      ],
      headerExtensions: [
        { uri: 'urn:ietf:params:rtp-hdrext:sdes:mid', id: 1, encrypt: false, parameters: {} },
        { uri: 'http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time', id: 2, encrypt: false, parameters: {} }
      ],
      encodings: [{
        ssrc: 1001,
        rtx: { ssrc: 1002 }
      }],
      rtcp: { cname: 'test-cname', reducedSize: true }
    }
  };
}

function parseAnswerSdp(sdp) {
  const lines = sdp.split('\n');
  const result = { rtp: [], fmtp: [] };
  for (const line of lines) {
    if (line.startsWith('a=rtpmap:')) {
      const match = line.match(/a=rtpmap:(\d+)\s+(\S+)/);
      if (match) {
        result.rtp.push({ pt: parseInt(match[1]), codec: match[2].split('/')[0] });
      }
    }
    if (line.startsWith('a=fmtp:')) {
      const match = line.match(/a=fmtp:(\d+)\s+(.*)/);
      if (match) {
        result.fmtp.push({ pt: parseInt(match[1]), config: match[2] });
      }
    }
  }
  return result;
}

// ── Test cases ───────────────────────────────────────────────────────────────

function testChromeStandardPTs() {
  // Chrome offers VP8 with PT=96, opus with PT=111 (the standard assignments)
  const parsedOffer = {
    media: [
      {
        type: 'video',
        protocol: 'UDP/TLS/RTP/SAVPF',
        rtp: [
          { payload: 96, codec: 'VP8', rate: 90000 },
          { payload: 97, codec: 'rtx', rate: 90000 }
        ],
        fmtp: [
          { payload: 97, config: 'apt=96' }
        ],
        ext: [
          { value: 1, uri: 'urn:ietf:params:rtp-hdrext:sdes:mid' },
          { value: 2, uri: 'http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time' }
        ]
      }
    ]
  };

  const transport = makeMockTransport();
  const producer = makeMockProducer({ kind: 'video', codecMimeType: 'video/VP8' });
  const answer = buildAnswer({ transport, producers: [producer], parsedOffer });

  const parsed = parseAnswerSdp(answer);
  const vp8Rtp = parsed.rtp.find(r => r.codec === 'VP8');
  const rtxRtp = parsed.rtp.find(r => r.codec === 'rtx');
  const rtxFmtp = parsed.fmtp.find(f => f.pt === rtxRtp?.pt);

  assert.strictEqual(vp8Rtp.pt, 96, 'Answer VP8 PT should match Chrome offer PT 96');
  assert.strictEqual(rtxRtp.pt, 97, 'Answer RTX PT should match Chrome offer PT 97');
  assert.ok(rtxFmtp.config.includes('apt=96'), 'RTX apt should reference VP8 PT 96');
}

function testFirefoxNonStandardPTs() {
  // Firefox might offer VP8 with PT=120 (not Chrome's 96)
  const parsedOffer = {
    media: [
      {
        type: 'video',
        protocol: 'UDP/TLS/RTP/SAVPF',
        rtp: [
          { payload: 120, codec: 'VP8', rate: 90000 },
          { payload: 121, codec: 'rtx', rate: 90000 }
        ],
        fmtp: [
          { payload: 121, config: 'apt=120' }
        ],
        ext: [
          { value: 1, uri: 'urn:ietf:params:rtp-hdrext:sdes:mid' },
          { value: 2, uri: 'http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time' }
        ]
      }
    ]
  };

  const transport = makeMockTransport();
  const producer = makeMockProducer({ kind: 'video', codecMimeType: 'video/VP8' });
  const answer = buildAnswer({ transport, producers: [producer], parsedOffer });

  const parsed = parseAnswerSdp(answer);
  const vp8Rtp = parsed.rtp.find(r => r.codec === 'VP8');
  const rtxRtp = parsed.rtp.find(r => r.codec === 'rtx');
  const rtxFmtp = parsed.fmtp.find(f => f.pt === rtxRtp?.pt);

  assert.strictEqual(vp8Rtp.pt, 120, 'Answer VP8 PT should match Firefox offer PT 120');
  assert.strictEqual(rtxRtp.pt, 121, 'Answer RTX PT should match Firefox offer PT 121');
  assert.ok(rtxFmtp.config.includes('apt=120'), 'RTX apt should reference VP8 PT 120');
}

function testSafariOpusNonStandardPT() {
  // Safari might offer opus with PT=100 (not Chrome's 111)
  const parsedOffer = {
    media: [
      {
        type: 'audio',
        protocol: 'UDP/TLS/RTP/SAVPF',
        rtp: [
          { payload: 100, codec: 'opus', rate: 48000, encoding: 2 },
          { payload: 101, codec: 'rtx', rate: 48000 }
        ],
        fmtp: [
          { payload: 101, config: 'apt=100' }
        ],
        ext: [
          { value: 1, uri: 'urn:ietf:params:rtp-hdrext:sdes:mid' },
          { value: 3, uri: 'urn:ietf:params:rtp-hdrext:ssrc-audio-level' }
        ]
      }
    ]
  };

  const transport = makeMockTransport();
  const producer = makeMockProducer({ kind: 'audio', codecMimeType: 'audio/opus', mid: '0' });
  const answer = buildAnswer({ transport, producers: [producer], parsedOffer });

  const parsed = parseAnswerSdp(answer);
  const opusRtp = parsed.rtp.find(r => r.codec === 'opus');
  const rtxRtp = parsed.rtp.find(r => r.codec === 'rtx');
  const rtxFmtp = parsed.fmtp.find(f => f.pt === rtxRtp?.pt);

  assert.strictEqual(opusRtp.pt, 100, 'Answer opus PT should match Safari offer PT 100');
  assert.strictEqual(rtxRtp.pt, 101, 'Answer RTX PT should match Safari offer PT 101');
  assert.ok(rtxFmtp.config.includes('apt=100'), 'RTX apt should reference opus PT 100');
}

function testMultipleCodecsInOffer() {
  // Browser offers multiple codecs (VP8=96, VP9=98, H264=107); we pick the first one
  const parsedOffer = {
    media: [
      {
        type: 'video',
        protocol: 'UDP/TLS/RTP/SAVPF',
        rtp: [
          { payload: 96, codec: 'VP8', rate: 90000 },
          { payload: 97, codec: 'rtx', rate: 90000 },
          { payload: 98, codec: 'VP9', rate: 90000 },
          { payload: 99, codec: 'rtx', rate: 90000 },
          { payload: 107, codec: 'H264', rate: 90000 },
          { payload: 108, codec: 'rtx', rate: 90000 }
        ],
        fmtp: [
          { payload: 97, config: 'apt=96' },
          { payload: 99, config: 'apt=98' },
          { payload: 108, config: 'apt=107' }
        ],
        ext: [
          { value: 1, uri: 'urn:ietf:params:rtp-hdrext:sdes:mid' }
        ]
      }
    ]
  };

  const transport = makeMockTransport();
  // Producer is VP8 (mediasoup selected this from the offer)
  const producer = makeMockProducer({ kind: 'video', codecMimeType: 'video/VP8' });
  const answer = buildAnswer({ transport, producers: [producer], parsedOffer });

  const parsed = parseAnswerSdp(answer);
  const vp8Rtp = parsed.rtp.find(r => r.codec === 'VP8');
  const vp9Rtp = parsed.rtp.find(r => r.codec === 'VP9');
  const h264Rtp = parsed.rtp.find(r => r.codec === 'H264');

  assert.strictEqual(vp8Rtp.pt, 96, 'Answer should include VP8 with PT 96');
  assert.strictEqual(vp9Rtp, undefined, 'Answer should not include VP9 (not selected)');
  assert.strictEqual(h264Rtp, undefined, 'Answer should not include H264 (not selected)');
}

function testExtensionIdRemapping() {
  // Chrome offers extensions with IDs 1, 2, 3; answer must use the same IDs, not mediasoup's
  const parsedOffer = {
    media: [
      {
        type: 'video',
        protocol: 'UDP/TLS/RTP/SAVPF',
        rtp: [
          { payload: 96, codec: 'VP8', rate: 90000 }
        ],
        fmtp: [],
        ext: [
          { value: 10, uri: 'urn:ietf:params:rtp-hdrext:sdes:mid' },
          { value: 20, uri: 'http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time' }
        ]
      }
    ]
  };

  const transport = makeMockTransport();
  const producer = makeMockProducer({ kind: 'video', codecMimeType: 'video/VP8' });
  const answer = buildAnswer({ transport, producers: [producer], parsedOffer });

  // Parse extension IDs from answer
  const lines = answer.split('\n');
  const extLines = lines.filter(l => l.startsWith('a=extmap:'));
  const midExt = extLines.find(l => l.includes('sdes:mid'));
  const absTimeExt = extLines.find(l => l.includes('abs-send-time'));

  assert.ok(midExt.startsWith('a=extmap:10'), 'mid extension should use offer ID 10');
  assert.ok(absTimeExt.startsWith('a=extmap:20'), 'abs-send-time extension should use offer ID 20');
}

// ── Run tests ────────────────────────────────────────────────────────────────

const tests = [
  { name: 'Chrome standard PTs (VP8=96, opus=111)', fn: testChromeStandardPTs },
  { name: 'Firefox non-standard PTs (VP8=120)', fn: testFirefoxNonStandardPTs },
  { name: 'Safari non-standard PTs (opus=100)', fn: testSafariOpusNonStandardPT },
  { name: 'Multiple codecs in offer (pick first)', fn: testMultipleCodecsInOffer },
  { name: 'Extension ID remapping (offer IDs preserved)', fn: testExtensionIdRemapping }
];

let passed = 0;
let failed = 0;

for (const test of tests) {
  try {
    test.fn();
    console.log(`✓ ${test.name}`);
    passed++;
  } catch (err) {
    console.error(`✗ ${test.name}`);
    console.error(`  ${err.message}`);
    if (err.stack) console.error(err.stack.split('\n').slice(1, 4).join('\n'));
    failed++;
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
