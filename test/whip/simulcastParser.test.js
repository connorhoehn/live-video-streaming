/**
 * Unit tests for src/whip/simulcastParser.js — Stream C / Wall 1a.
 *
 * Covers:
 *   - Chrome-style simulcast offers (q / h / f rids, 3 layers)
 *   - Firefox-style simulcast offers (l / m / h rids)
 *   - Pion-style numeric rids
 *   - Per-rid restrictions (max-br, max-width, max-height)
 *   - Per-rid ssrc + rtx ssrc when the offer enumerates them
 *   - Back-compat: legacy single-encoding offers return null
 *   - Malformed input: returns null, doesn't throw
 *
 *   - End-to-end: parseOffer wires simulcastParser into rtpParameters.encodings
 */

'use strict';

const assert = require('assert');
const sdpTransform = require('sdp-transform');
const { parseSimulcast } = require('../../src/whip/simulcastParser');
const { parseOffer } = require('../../src/whip/sdpUtils');

// ──────────────────────────────────────────────────────────────────────
// Fixtures
// ──────────────────────────────────────────────────────────────────────

// Chrome unified-plan WHIP offer with 3-layer rid simulcast. No per-rid
// SSRCs — Chrome carries layer identity via the rtp-stream-id RTP header
// extension at runtime; the offer just enumerates the rid group + the
// simulcast send-list ordering.
const CHROME_SIMULCAST_OFFER = `v=0
o=- 1 1 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0
m=video 9 UDP/TLS/RTP/SAVPF 96 97
c=IN IP4 0.0.0.0
a=ice-ufrag:chrm
a=ice-pwd:chromepasswordabcdefgh12
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99
a=setup:actpass
a=mid:0
a=sendonly
a=rtcp-mux
a=rtpmap:96 VP8/90000
a=rtpmap:97 rtx/90000
a=fmtp:97 apt=96
a=ssrc:11111 cname:chrome-cname
a=extmap:1 urn:ietf:params:rtp-hdrext:sdes:mid
a=extmap:2 urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id
a=rid:q send
a=rid:h send
a=rid:f send
a=simulcast:send q;h;f
`;

// Firefox unified-plan simulcast offer — uses `l`/`m`/`h` rid naming
// and emits per-rid resolution restrictions on each `a=rid` line.
const FIREFOX_SIMULCAST_OFFER = `v=0
o=- 2 2 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0
m=video 9 UDP/TLS/RTP/SAVPF 120 121
c=IN IP4 0.0.0.0
a=ice-ufrag:ffox
a=ice-pwd:firefoxpasswordabcdefgh12
a=fingerprint:sha-256 BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA
a=setup:actpass
a=mid:0
a=sendonly
a=rtcp-mux
a=rtpmap:120 VP8/90000
a=rtpmap:121 rtx/90000
a=fmtp:121 apt=120
a=ssrc:22222 cname:firefox-cname
a=extmap:1 urn:ietf:params:rtp-hdrext:sdes:mid
a=extmap:2 urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id
a=rid:l send max-width=320;max-height=180;max-br=150
a=rid:m send max-width=640;max-height=360;max-br=500
a=rid:h send max-width=1280;max-height=720;max-br=1500
a=simulcast:send l;m;h
`;

// Pion-style simulcast offer — Pion permits numeric rids (the lib used
// to default to `0`/`1`/`2` for its 3-layer setup). Per-rid SSRCs are
// enumerated explicitly; FID groups pair each primary with its RTX.
const PION_SIMULCAST_OFFER = `v=0
o=- 3 3 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0
m=video 9 UDP/TLS/RTP/SAVPF 96 97
c=IN IP4 0.0.0.0
a=ice-ufrag:pion
a=ice-pwd:pionpasswordabcdefgh1234
a=fingerprint:sha-256 CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB
a=setup:actpass
a=mid:0
a=sendonly
a=rtcp-mux
a=rtpmap:96 VP8/90000
a=rtpmap:97 rtx/90000
a=fmtp:97 apt=96
a=ssrc:1000 cname:pion-cname
a=ssrc:1001 cname:pion-cname
a=ssrc:2000 cname:pion-cname
a=ssrc:2001 cname:pion-cname
a=ssrc:3000 cname:pion-cname
a=ssrc:3001 cname:pion-cname
a=ssrc:1000 rid:0
a=ssrc:2000 rid:1
a=ssrc:3000 rid:2
a=ssrc-group:FID 1000 1001
a=ssrc-group:FID 2000 2001
a=ssrc-group:FID 3000 3001
a=extmap:1 urn:ietf:params:rtp-hdrext:sdes:mid
a=extmap:2 urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id
a=rid:0 send
a=rid:1 send
a=rid:2 send
a=simulcast:send 0;1;2
`;

// Legacy single-encoding offer (no a=rid / a=simulcast).
const LEGACY_SINGLE_OFFER = `v=0
o=- 4 4 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0
m=video 9 UDP/TLS/RTP/SAVPF 96 97
c=IN IP4 0.0.0.0
a=ice-ufrag:lgcy
a=ice-pwd:legacypasswordabcdefgh12
a=fingerprint:sha-256 DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC
a=setup:actpass
a=mid:0
a=sendonly
a=rtcp-mux
a=rtpmap:96 VP8/90000
a=rtpmap:97 rtx/90000
a=fmtp:97 apt=96
a=ssrc:55555 cname:legacy-cname
a=ssrc:55556 cname:legacy-cname
a=ssrc-group:FID 55555 55556
`;

// Helper to skip the parseOffer wrapper and feed parseSimulcast a raw
// sdp-transform media object — keeps test logic close to the parser.
function mediaFromSdp(sdp) {
  return sdpTransform.parse(sdp).media[0];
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
// parseSimulcast tests
// ──────────────────────────────────────────────────────────────────────

async function testChromeSimulcast() {
  const encodings = parseSimulcast(mediaFromSdp(CHROME_SIMULCAST_OFFER));
  assert.ok(encodings, 'returns encoding list for Chrome simulcast');
  assert.strictEqual(encodings.length, 3, '3 layers');
  assert.deepStrictEqual(encodings.map(e => e.rid), ['q', 'h', 'f']);
  // Chrome simulcast offer carries no per-rid ssrcs — encodings should
  // omit ssrc (mediasoup discovers via rtp-stream-id at RTP time).
  for (const e of encodings) {
    assert.strictEqual(e.ssrc, undefined, `rid=${e.rid} has no ssrc`);
    assert.strictEqual(e.rtx, undefined, `rid=${e.rid} has no rtx ssrc`);
  }
}

async function testFirefoxSimulcastWithRestrictions() {
  const encodings = parseSimulcast(mediaFromSdp(FIREFOX_SIMULCAST_OFFER));
  assert.ok(encodings);
  assert.strictEqual(encodings.length, 3);
  assert.deepStrictEqual(encodings.map(e => e.rid), ['l', 'm', 'h']);

  // max-br is in kbps, encoding.maxBitrate is bps.
  assert.strictEqual(encodings[0].maxBitrate, 150000);
  assert.strictEqual(encodings[1].maxBitrate, 500000);
  assert.strictEqual(encodings[2].maxBitrate, 1500000);

  // scaleResolutionDownBy is derived from max-width — l is 1280/320 = 4x,
  // m is 1280/640 = 2x, h is 1x.
  assert.strictEqual(encodings[0].scaleResolutionDownBy, 4);
  assert.strictEqual(encodings[1].scaleResolutionDownBy, 2);
  assert.strictEqual(encodings[2].scaleResolutionDownBy, 1);
}

async function testPionNumericRidsAndSsrcs() {
  const encodings = parseSimulcast(mediaFromSdp(PION_SIMULCAST_OFFER));
  assert.ok(encodings);
  assert.strictEqual(encodings.length, 3);
  assert.deepStrictEqual(encodings.map(e => e.rid), ['0', '1', '2']);

  // Pion's offer enumerates per-rid ssrcs + FID rtx pairs — the parser
  // must surface them on the encoding.
  assert.strictEqual(encodings[0].ssrc, 1000);
  assert.strictEqual(encodings[0].rtx.ssrc, 1001);
  assert.strictEqual(encodings[1].ssrc, 2000);
  assert.strictEqual(encodings[1].rtx.ssrc, 2001);
  assert.strictEqual(encodings[2].ssrc, 3000);
  assert.strictEqual(encodings[2].rtx.ssrc, 3001);
}

async function testLegacySingleEncodingFallback() {
  // No a=simulcast / a=rid — parser must return null so the caller takes
  // the back-compat single-encoding path. This is the dominant case in
  // production today; regression here would break every non-simulcast
  // WHIP publisher.
  const encodings = parseSimulcast(mediaFromSdp(LEGACY_SINGLE_OFFER));
  assert.strictEqual(encodings, null);
}

async function testMalformedSimulcastReturnsNull() {
  // a=rid present but a=simulcast missing — falls back silently per
  // Wall 1a's no-4xx-on-malformed contract.
  const noSimulcast = mediaFromSdp(CHROME_SIMULCAST_OFFER);
  delete noSimulcast.simulcast;
  // Silence the expected console.warn so test output stays clean.
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    assert.strictEqual(parseSimulcast(noSimulcast), null);
  } finally {
    console.warn = origWarn;
  }
}

async function testEmptyMediaReturnsNull() {
  assert.strictEqual(parseSimulcast(null), null);
  assert.strictEqual(parseSimulcast(undefined), null);
  assert.strictEqual(parseSimulcast({}), null);
}

async function testSimulcastRecvDirectionIgnored() {
  // RFC 8853 also allows a=simulcast:recv. WHIP is publisher-side so
  // recv-direction simulcast doesn't apply — parser should fall back to
  // single-encoding when there's no send list.
  const media = mediaFromSdp(CHROME_SIMULCAST_OFFER);
  media.simulcast = { dir1: 'recv', list1: 'q;h;f' };
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    assert.strictEqual(parseSimulcast(media), null);
  } finally {
    console.warn = origWarn;
  }
}

async function testSimulcastWithAlternativeRids() {
  // RFC 8853 §5.1 permits comma-alternatives per layer position
  // (e.g. "q,low;h;f"). Parser should pick the first alternative
  // deterministically.
  const media = mediaFromSdp(CHROME_SIMULCAST_OFFER);
  media.simulcast = { dir1: 'send', list1: 'q,low;h;f' };
  const encodings = parseSimulcast(media);
  assert.ok(encodings);
  assert.deepStrictEqual(encodings.map(e => e.rid), ['q', 'h', 'f']);
}

async function testSimulcastPausedRidMarkerStripped() {
  // RFC 8853 §5.1 — `~` prefix on a rid indicates the layer is paused.
  // We strip the marker and emit the rid as normal; mediasoup decides
  // whether to consume the layer.
  const media = mediaFromSdp(CHROME_SIMULCAST_OFFER);
  media.simulcast = { dir1: 'send', list1: '~q;h;f' };
  const encodings = parseSimulcast(media);
  assert.ok(encodings);
  assert.deepStrictEqual(encodings.map(e => e.rid), ['q', 'h', 'f']);
}

// ──────────────────────────────────────────────────────────────────────
// End-to-end: parseOffer wires simulcastParser into rtpParameters.encodings
// ──────────────────────────────────────────────────────────────────────

async function testParseOfferEmitsMultiEncodingForChromeSimulcast() {
  const { mediaPlans } = parseOffer(CHROME_SIMULCAST_OFFER);
  assert.strictEqual(mediaPlans.length, 1);
  const encodings = mediaPlans[0].rtpParameters.encodings;
  assert.strictEqual(encodings.length, 3, 'multi-encoding produced from rid group');
  assert.deepStrictEqual(encodings.map(e => e.rid), ['q', 'h', 'f']);
}

async function testParseOfferEmitsMultiEncodingForFirefoxSimulcast() {
  const { mediaPlans } = parseOffer(FIREFOX_SIMULCAST_OFFER);
  const encodings = mediaPlans[0].rtpParameters.encodings;
  assert.strictEqual(encodings.length, 3);
  assert.deepStrictEqual(encodings.map(e => e.rid), ['l', 'm', 'h']);
  assert.strictEqual(encodings[0].maxBitrate, 150000);
}

async function testParseOfferEmitsSingleEncodingForLegacyOffer() {
  // Back-compat regression: non-simulcast WHIP must keep emitting the
  // existing single-encoding shape so the rest of buildRtpParameters
  // (and downstream mediasoup transport.produce()) is byte-for-byte
  // unchanged.
  const { mediaPlans } = parseOffer(LEGACY_SINGLE_OFFER);
  const encodings = mediaPlans[0].rtpParameters.encodings;
  assert.strictEqual(encodings.length, 1, 'legacy offer stays single-encoding');
  assert.strictEqual(encodings[0].ssrc, 55555);
  assert.strictEqual(encodings[0].rtx.ssrc, 55556);
  assert.strictEqual(encodings[0].rid, undefined, 'no rid on legacy single encoding');
}

async function testParseOfferPionSimulcastHasSsrcs() {
  const { mediaPlans } = parseOffer(PION_SIMULCAST_OFFER);
  const encodings = mediaPlans[0].rtpParameters.encodings;
  assert.strictEqual(encodings.length, 3);
  assert.strictEqual(encodings[0].ssrc, 1000);
  assert.strictEqual(encodings[0].rtx.ssrc, 1001);
  assert.strictEqual(encodings[2].ssrc, 3000);
}

// ──────────────────────────────────────────────────────────────────────
// Runner
// ──────────────────────────────────────────────────────────────────────

(async () => {
  const tests = [
    // parseSimulcast direct
    ['parseSimulcast handles Chrome 3-layer rid offer', testChromeSimulcast],
    ['parseSimulcast handles Firefox rid offer with restrictions', testFirefoxSimulcastWithRestrictions],
    ['parseSimulcast handles Pion numeric rids + per-rid ssrcs', testPionNumericRidsAndSsrcs],
    ['parseSimulcast returns null for legacy single-encoding offer', testLegacySingleEncodingFallback],
    ['parseSimulcast returns null when a=simulcast is missing', testMalformedSimulcastReturnsNull],
    ['parseSimulcast returns null for empty/missing media', testEmptyMediaReturnsNull],
    ['parseSimulcast ignores recv-direction simulcast (WHIP is send-only)', testSimulcastRecvDirectionIgnored],
    ['parseSimulcast picks first alternative on comma-grouped rids', testSimulcastWithAlternativeRids],
    ['parseSimulcast strips paused-rid ~ marker', testSimulcastPausedRidMarkerStripped],

    // parseOffer end-to-end
    ['parseOffer emits 3-encoding rtpParameters for Chrome simulcast', testParseOfferEmitsMultiEncodingForChromeSimulcast],
    ['parseOffer emits 3-encoding rtpParameters for Firefox simulcast', testParseOfferEmitsMultiEncodingForFirefoxSimulcast],
    ['parseOffer emits single-encoding for legacy offer (back-compat)', testParseOfferEmitsSingleEncodingForLegacyOffer],
    ['parseOffer surfaces Pion per-rid ssrcs on encodings', testParseOfferPionSimulcastHasSsrcs]
  ];

  let passed = 0;
  for (const [name, fn] of tests) {
    if (await runTest(name, fn)) passed++;
  }

  console.log(`\n${passed}/${tests.length} tests passed`);
  process.exit(passed === tests.length ? 0 : 1);
})();
