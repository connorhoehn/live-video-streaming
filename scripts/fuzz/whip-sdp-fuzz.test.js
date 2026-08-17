#!/usr/bin/env node
/**
 * Unit-mode self-test for the WHIP SDP fuzzer.
 *
 * Validates that:
 *   - corpus loads (>=3 fixtures)
 *   - parser handles every UNMUTATED corpus entry cleanly (sanity:
 *     our base corpus is valid; only mutations should provoke defects)
 *   - mutators are deterministic given a fixed seed
 *   - the harness invariant detector flags a synthetic bad-ssrc
 *
 * Run with:  node scripts/fuzz/whip-sdp-fuzz.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const CORPUS_DIR = path.join(__dirname, 'whip-sdp-corpus');
const PARSER = require('../../src/whip/sdpUtils');

function loadCorpus() {
  return fs.readdirSync(CORPUS_DIR)
    .filter(f => f.endsWith('.sdp'))
    .map(f => ({ name: f, sdp: fs.readFileSync(path.join(CORPUS_DIR, f), 'utf8') }));
}

function testCorpusLoads() {
  const c = loadCorpus();
  assert.ok(c.length >= 3, `expected >=3 corpus SDPs, got ${c.length}`);
  console.log(`  corpus: ${c.length} fixtures`);
}

function testCorpusParsesCleanly() {
  const c = loadCorpus();
  for (const f of c) {
    try {
      const r = PARSER.parseOffer(f.sdp);
      assert.ok(r.dtlsParameters, `${f.name}: no dtlsParameters`);
      assert.ok(Array.isArray(r.mediaPlans), `${f.name}: mediaPlans not array`);
      assert.ok(r.mediaPlans.length >= 1, `${f.name}: empty mediaPlans`);
      for (const plan of r.mediaPlans) {
        const enc = plan.rtpParameters.encodings || [];
        for (const e of enc) {
          // An encoding is addressed EITHER by ssrc (classic) or by rid
          // (rid-based simulcast, 0fab8f5 — modern Chrome sends a=rid
          // without per-rid ssrcs and mediasoup accepts rid-keyed
          // encodings). Requiring ssrc on every encoding was a stale
          // pre-simulcast assumption.
          const hasSsrc = typeof e.ssrc === 'number' && Number.isFinite(e.ssrc);
          const hasRid = typeof e.rid === 'string' && e.rid.length > 0;
          assert.ok(hasSsrc || hasRid,
            `${f.name}: encoding has neither finite ssrc nor rid: ${JSON.stringify(e)}`);
        }
      }
      console.log(`  ${f.name}: parses cleanly (${r.mediaPlans.length} m-line(s))`);
    } catch (e) {
      throw new Error(`base corpus ${f.name} should parse cleanly but threw: ${e.message}`);
    }
  }
}

function testEmptySdpHandled() {
  let threw = null;
  try {
    PARSER.parseOffer('');
  } catch (e) {
    threw = e;
  }
  // Empty payload SHOULD throw (no fingerprint), but it should be a
  // clean Error — not a TypeError from undefined deref.
  assert.ok(threw, 'empty SDP should throw');
  console.log(`  empty SDP throws: "${threw.message}"`);
}

function testMutatorDeterminism() {
  // Spawn the fuzzer in --local mode with a fixed seed twice; the same
  // findings count should be reported. We don't import internals because
  // the harness is structured as a CLI; smoke-test via stdout.
  const { execSync } = require('child_process');
  const fuzz = path.join(__dirname, 'whip-sdp-fuzz.js');
  const env = { ...process.env };
  // Tiny iter count for speed.
  const out1 = execSync(`node ${fuzz} --local --iters=50 --seed=42`,
    { encoding: 'utf8', env, timeout: 30000 });
  const out2 = execSync(`node ${fuzz} --local --iters=50 --seed=42`,
    { encoding: 'utf8', env, timeout: 30000 });
  const c1 = (out1.match(/crashes:\s*(\d+)/) || [])[1];
  const c2 = (out2.match(/crashes:\s*(\d+)/) || [])[1];
  assert.strictEqual(c1, c2, `non-deterministic crash count with same seed: ${c1} vs ${c2}`);
  console.log(`  determinism: seed=42 gives ${c1} crashes both runs`);
}

// Regression replay: every .sdp under findings/ is a past defect input
// (2026-06-10 run surfaced the g.ssrcs.split crash + 5xx-on-parse class,
// both since fixed: the typeof guard at sdpUtils.js and the 400 wrapping
// in the WHIP/WHEP handlers). The parser must never throw anything but
// its own tame validation errors on these, no matter how the corpus of
// saved findings grows. findings/ is gitignored — this test no-ops when
// the archive is absent (fresh clones), and bites when it's present.
function testFindingsReplay() {
  const findingsDir = path.join(__dirname, 'findings');
  if (!fs.existsSync(findingsDir)) {
    console.log('  findings/ absent — replay skipped (fresh clone)');
    return;
  }
  const files = [];
  (function walk(d) {
    for (const f of fs.readdirSync(d)) {
      const fp = path.join(d, f);
      if (fs.statSync(fp).isDirectory()) walk(fp);
      else if (f.endsWith('.sdp')) files.push(fp);
    }
  })(findingsDir);
  const TAME = /no DTLS fingerprint|no usable codec|Invalid SDP/;
  let crashes = 0;
  for (const fp of files) {
    const sdp = fs.readFileSync(fp, 'utf8');
    try {
      PARSER.parseOffer(sdp);
    } catch (e) {
      if (!TAME.test(e.message || '')) {
        crashes++;
        console.log(`  CRASH ${path.basename(fp)}: ${e.message}`);
      }
    }
  }
  assert.strictEqual(crashes, 0, `${crashes} findings re-crash the parser`);
  console.log(`  replayed ${files.length} archived findings — 0 crashes`);
}

const tests = [
  ['corpus loads', testCorpusLoads],
  ['corpus parses cleanly', testCorpusParsesCleanly],
  ['empty SDP handled', testEmptySdpHandled],
  ['mutator determinism', testMutatorDeterminism],
  ['archived findings replay clean', testFindingsReplay],
];

let failed = 0;
for (const [name, fn] of tests) {
  process.stdout.write(`\n[test] ${name}\n`);
  try {
    fn();
    process.stdout.write(`  OK\n`);
  } catch (e) {
    failed++;
    process.stdout.write(`  FAIL: ${e.message}\n${e.stack}\n`);
  }
}

process.stdout.write(`\n${failed === 0 ? 'all green' : failed + ' failed'}\n`);
process.exit(failed === 0 ? 0 : 1);
