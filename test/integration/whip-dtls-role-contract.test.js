/**
 * Regression contract test: WHIP a=setup → mediasoup dtlsParameters.role mapping.
 *
 * BUG HISTORY (commit f161753, diagnosed 2026-06-13):
 *   The original `dtlsRoleFromOffer` returned the WRONG value. mediasoup's
 *   `transport.connect({ dtlsParameters: { role } })` interprets `role` as
 *   THE REMOTE PEER'S ROLE, not mediasoup's own role. The buggy code was:
 *
 *     setup:actpass  → 'server'   ← WRONG: told mediasoup remote=server
 *     setup:active   → 'client'   ← accidentally correct
 *     setup:passive  → 'client'   ← WRONG: told mediasoup remote=client
 *
 *   With setup:actpass (the overwhelming majority of WHIP offers from
 *   browsers and Pion), mediasoup believed the remote would act as server
 *   (passive, waiting). So mediasoup acted as CLIENT and sent a ClientHello.
 *   Pion, having offered actpass and receiving a passive answer, also
 *   elected to send a ClientHello. Both endpoints sent ClientHello
 *   simultaneously; OpenSSL on the mediasoup side emitted a Fatal
 *   UnexpectedMessage Alert at t≈218ms after ICE connected, killing every
 *   1-peer cluster smoke test.
 *
 *   pcap evidence: .agent/DTLS-FAILURE-DIAGNOSIS-2026-06-13.md
 *   Fix: invert the mapping — role= is the REMOTE's role, not ours.
 *
 * MEDIASOUP CONVENTION (do not invert again):
 *   `transport.connect({ dtlsParameters: { role } })` — role is REMOTE peer's role.
 *   mediasoup picks the OPPOSITE for itself.
 *
 *   offer a=setup:active   → remote WILL send ClientHello  → role='client'  (mediasoup: server/passive)
 *   offer a=setup:passive  → remote WAITS for ClientHello  → role='server'  (mediasoup: client/active)
 *   offer a=setup:actpass  → remote is flexible; convention picks remote=client → role='client' (mediasoup: server/passive)
 *
 * If you find yourself about to flip 'client'↔'server' in dtlsRoleFromOffer —
 * read this comment block and the pcap diagnosis first. The mapping is NOT
 * intuitive; the REMOTE's role (not mediasoup's) is the contract.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { parseOffer } = require('../../src/whip/sdpUtils');

// ── SDP fixture factory ───────────────────────────────────────────────────────

/**
 * Build a minimal but valid WHIP offer with a given a=setup value.
 * The m-line carries enough codec/ICE/fingerprint info for parseOffer to succeed.
 */
function makeOffer(setup) {
  return [
    'v=0',
    'o=- 123 1 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'a=group:BUNDLE 0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'c=IN IP4 0.0.0.0',
    'a=rtcp:9 IN IP4 0.0.0.0',
    'a=ice-ufrag:dtls1',
    'a=ice-pwd:dtlsregression1234567890ab',
    'a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
    `a=setup:${setup}`,
    'a=mid:0',
    'a=sendonly',
    'a=rtcp-mux',
    'a=rtpmap:96 VP8/90000',
    'a=rtcp-fb:96 nack',
    'a=ssrc:12345 cname:dtls-test',
    '',
  ].join('\r\n');
}

// ── Test helpers ──────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✔ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✘ ${name}`);
    console.error(`    ${err.message}`);
    if (err.stack) console.error(err.stack.split('\n').slice(1).map(l => `    ${l}`).join('\n'));
    failed++;
  }
}

// ── Core mapping assertions ───────────────────────────────────────────────────

/**
 * These three are the load-bearing contract assertions.
 * If dtlsRoleFromOffer is re-inverted (i.e. the f161753 bug reintroduced),
 * these tests will fail:
 *   - actpass: returns 'server' instead of 'client'
 *   - passive: returns 'client' instead of 'server'
 *   - active:  (would remain 'client' coincidentally, but covered for completeness)
 */

async function testActpassYieldsClient() {
  // setup:actpass → remote is flexible; SFU convention: remote=client, mediasoup=server (passive).
  // Bug f161753: this returned 'server', making mediasoup act as DTLS-client
  // and send ClientHello. Pion also sent ClientHello → collision → Fatal Alert.
  const { dtlsParameters } = parseOffer(makeOffer('actpass'));
  assert.strictEqual(
    dtlsParameters.role,
    'client',
    'setup:actpass must yield role=client (remote is client; mediasoup acts as server/passive). ' +
    'Bug f161753 returned "server" here — if this fails the bug is reintroduced.'
  );
}

async function testActiveYieldsClient() {
  // setup:active → remote WILL send ClientHello first → remote=client → role='client'.
  // mediasoup acts as server (passive, waits for the ClientHello).
  const { dtlsParameters } = parseOffer(makeOffer('active'));
  assert.strictEqual(
    dtlsParameters.role,
    'client',
    'setup:active must yield role=client (remote is the DTLS client). ' +
    'mediasoup will be server (passive).'
  );
}

async function testPassiveYieldsServer() {
  // setup:passive → remote WAITS (is server, passive). mediasoup must initiate
  // (act as client, active). So role passed to mediasoup is 'server' (remote's role).
  // Bug f161753: this was also returning 'client' for passive (swapped).
  const { dtlsParameters } = parseOffer(makeOffer('passive'));
  assert.strictEqual(
    dtlsParameters.role,
    'server',
    'setup:passive must yield role=server (remote is the DTLS server/passive; ' +
    'mediasoup acts as client/active). Bug f161753 returned "client" here.'
  );
}

// ── Exhaustive 3×3 valid-combination matrix ───────────────────────────────────
//
// For every (setup value, expected mediasoup role) combination, assert the full
// triangle: correct value, NOT the wrong value, and NOT null/undefined.

async function testExhaustiveCombinationMatrix() {
  // [ offer setup, expected role passed to mediasoup ]
  const CASES = [
    ['actpass', 'client'],   // remote flexible → SFU picks remote=client
    ['active',  'client'],   // remote is active (client) → mediasoup is passive (server)
    ['passive', 'server'],   // remote is passive (server) → mediasoup is active (client)
  ];

  const WRONG_ROLE = { client: 'server', server: 'client' };

  for (const [setup, expectedRole] of CASES) {
    const { dtlsParameters } = parseOffer(makeOffer(setup));

    assert.strictEqual(
      typeof dtlsParameters.role,
      'string',
      `setup:${setup} → dtlsParameters.role must be a string, got ${typeof dtlsParameters.role}`
    );

    assert.strictEqual(
      dtlsParameters.role,
      expectedRole,
      `setup:${setup} → expected role='${expectedRole}' (remote peer's role), got '${dtlsParameters.role}'. ` +
      'Remember: role is the REMOTE peer\'s role, NOT mediasoup\'s role.'
    );

    assert.notStrictEqual(
      dtlsParameters.role,
      WRONG_ROLE[expectedRole],
      `setup:${setup} → role must NOT be '${WRONG_ROLE[expectedRole]}' (that is mediasoup\'s role, not the remote\'s). ` +
      'This is exactly the f161753 inversion bug.'
    );
  }
}

// ── mediasoup direction implication test ──────────────────────────────────────
//
// The DTLS handshake direction is fully determined by the role:
//   role='client' → mediasoup is server (passive, waits for ClientHello)
//   role='server' → mediasoup is client (active, sends ClientHello)
//
// We assert this by checking the OPPOSITE never fires for the dominant path
// (actpass → 'client') to make the failure mode concrete.

async function testActpassNeverYieldsServerRole() {
  // This is the most common offer (browsers + Pion default to actpass).
  // The f161753 bug: dtlsRoleFromOffer('actpass') returned 'server'.
  // That caused both Pion AND mediasoup to send ClientHello → collision.
  const { dtlsParameters } = parseOffer(makeOffer('actpass'));
  assert.notStrictEqual(
    dtlsParameters.role,
    'server',
    'setup:actpass must NEVER return role=server. ' +
    'role=server tells mediasoup the remote is a server (waiting), so mediasoup ' +
    'sends ClientHello. Pion (with actpass) also sends ClientHello → collision → Fatal Alert. ' +
    'This is bug f161753. If this assertion fails, the bug is back.'
  );
}

async function testPassiveNeverYieldsClientRole() {
  // Remote passive means the remote IS the server (waiting). mediasoup must
  // initiate (send ClientHello). Role must be 'server' (remote's role = server).
  const { dtlsParameters } = parseOffer(makeOffer('passive'));
  assert.notStrictEqual(
    dtlsParameters.role,
    'client',
    'setup:passive must NEVER return role=client. ' +
    'role=client tells mediasoup the remote will send ClientHello; ' +
    'but a passive remote is WAITING — nobody sends ClientHello → handshake hangs. ' +
    'This is the passive-side inversion of the f161753 bug.'
  );
}

// ── Documentation regression guard ───────────────────────────────────────────
//
// The dtlsRoleFromOffer function MUST carry an explanation of the mediasoup
// convention in its comment block. Future refactors that strip the comment
// are more likely to re-introduce the inversion bug.
// This test reads the source file and asserts the critical keywords are present.

async function testSdpUtilsCommentBlockContainsKeywords() {
  const sdpUtilsPath = path.join(__dirname, '../../src/whip/sdpUtils.js');
  const src = fs.readFileSync(sdpUtilsPath, 'utf8');

  // Find the dtlsRoleFromOffer function region (comment + function body).
  const fnIdx = src.indexOf('function dtlsRoleFromOffer');
  assert.ok(fnIdx !== -1, 'dtlsRoleFromOffer function must exist in src/whip/sdpUtils.js');

  // The comment block immediately preceding the function.
  const commentRegion = src.slice(Math.max(0, fnIdx - 2000), fnIdx + 200);

  assert.ok(
    commentRegion.includes('REMOTE'),
    'The comment block above dtlsRoleFromOffer must include the word "REMOTE" ' +
    'to make clear that role= is the remote peer\'s role, not mediasoup\'s. ' +
    'Stripping this explanation increases the risk of re-introducing bug f161753.'
  );

  assert.ok(
    commentRegion.includes('convention'),
    'The comment block above dtlsRoleFromOffer must include the word "convention" ' +
    '(documenting the WebRTC/SFU convention for actpass→client). ' +
    'This is a documentation regression guard for bug f161753.'
  );
}

// ── Fingerprint passthrough (sanity) ─────────────────────────────────────────
//
// Verify that the DTLS role fix did not accidentally break fingerprint extraction.
// A regression here would cause transport.connect() to throw on a bad fingerprint.

async function testFingerprintExtractedCorrectlyAlongsideRole() {
  const { dtlsParameters } = parseOffer(makeOffer('actpass'));
  assert.ok(
    Array.isArray(dtlsParameters.fingerprints) && dtlsParameters.fingerprints.length > 0,
    'dtlsParameters.fingerprints must be a non-empty array'
  );
  const fp = dtlsParameters.fingerprints[0];
  assert.strictEqual(fp.algorithm, 'sha-256', 'fingerprint algorithm must be sha-256');
  assert.ok(
    typeof fp.value === 'string' && fp.value.length > 0,
    'fingerprint value must be a non-empty string'
  );
}

// ── Runner ────────────────────────────────────────────────────────────────────

(async () => {
  console.log('\nDTLS role-mapping regression contract (bug f161753)\n');

  await test('setup:actpass → role=client (remote is DTLS-client; mediasoup is server)', testActpassYieldsClient);
  await test('setup:active  → role=client (remote sends ClientHello; mediasoup waits)', testActiveYieldsClient);
  await test('setup:passive → role=server (remote waits; mediasoup sends ClientHello)', testPassiveYieldsServer);
  await test('exhaustive 3×3 setup→role matrix (correct value + not-wrong-value + not-null)', testExhaustiveCombinationMatrix);
  await test('setup:actpass must NEVER yield role=server (the f161753 collision path)', testActpassNeverYieldsServerRole);
  await test('setup:passive must NEVER yield role=client (passive-side inversion guard)', testPassiveNeverYieldsClientRole);
  await test('sdpUtils.js comment block retains REMOTE + convention keywords (doc regression guard)', testSdpUtilsCommentBlockContainsKeywords);
  await test('fingerprint extracted correctly alongside role (no regression in extractDtlsParameters)', testFingerprintExtractedCorrectlyAlongsideRole);

  console.log(`\n${passed}/${passed + failed} tests passed`);
  process.exit(failed > 0 ? 1 : 0);
})();
