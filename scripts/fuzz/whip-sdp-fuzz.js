#!/usr/bin/env node
/**
 * WHIP SDP fuzzer
 *
 *   --local   : invoke src/whip/sdpUtils.js#parseOffer directly with
 *               mutated SDPs (fast feedback, ~1000 iters in seconds).
 *               Asserts: no uncaught throw, no hang >100ms, no
 *               malformed encoding (negative / non-numeric ssrc).
 *
 *   --cluster : kubectl exec sfu-0 → wget POST /api/channels/<arn>/whip
 *               with mutated SDPs. Asserts: no 5xx (4xx is acceptable).
 *               Rate-limited to <5 req/s to stay under whip.cold gate.
 *
 * Both modes save any failure-producing input under
 * scripts/fuzz/findings/<timestamp>-<n>.sdp + sibling .json metadata.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

const CORPUS_DIR = path.join(__dirname, 'whip-sdp-corpus');
const FINDINGS_DIR = path.join(__dirname, 'findings');
const PARSER_PATH = path.join(__dirname, '..', '..', 'src', 'whip', 'sdpUtils.js');

// --- args -------------------------------------------------------------
const argv = process.argv.slice(2);
const MODE = argv.includes('--cluster') ? 'cluster' : 'local';
const ITER_ARG = argv.find(a => a.startsWith('--iters='));
const ITERS = ITER_ARG ? parseInt(ITER_ARG.split('=')[1], 10)
                       : (MODE === 'cluster' ? 100 : 1000);
const SEED_ARG = argv.find(a => a.startsWith('--seed='));
const SEED = SEED_ARG ? parseInt(SEED_ARG.split('=')[1], 10) : Date.now();

// --- PRNG (deterministic by seed) ------------------------------------
let rngState = SEED >>> 0;
function rand() {
  // xorshift32
  let x = rngState;
  x ^= x << 13; x >>>= 0;
  x ^= x >>> 17;
  x ^= x << 5; x >>>= 0;
  rngState = x;
  return x / 0x100000000;
}
function randInt(n) { return Math.floor(rand() * n); }
function choice(arr) { return arr[randInt(arr.length)]; }

// --- corpus ----------------------------------------------------------
function loadCorpus() {
  const out = [];
  for (const f of fs.readdirSync(CORPUS_DIR)) {
    if (!f.endsWith('.sdp')) continue;
    out.push({
      name: f,
      sdp: fs.readFileSync(path.join(CORPUS_DIR, f), 'utf8')
    });
  }
  return out;
}

// --- mutators ---------------------------------------------------------
// Each takes (sdp:string) → string. Each is single-shot; we chain N of
// them per generation to amplify.

function mutBitFlip(sdp) {
  const buf = Buffer.from(sdp, 'utf8');
  if (buf.length === 0) return sdp;
  const idx = randInt(buf.length);
  buf[idx] ^= (1 << randInt(8));
  return buf.toString('utf8');
}

function mutDeleteLine(sdp) {
  const lines = sdp.split(/\r?\n/);
  if (lines.length <= 1) return sdp;
  const idx = randInt(lines.length);
  lines.splice(idx, 1);
  return lines.join('\n');
}

function mutDuplicateLine(sdp) {
  const lines = sdp.split(/\r?\n/);
  if (lines.length === 0) return sdp;
  const idx = randInt(lines.length);
  lines.splice(idx, 0, lines[idx]);
  return lines.join('\n');
}

function mutInsertGarbage(sdp) {
  const lines = sdp.split(/\r?\n/);
  const garbage = randomGarbageLine();
  const idx = randInt(lines.length + 1);
  lines.splice(idx, 0, garbage);
  return lines.join('\n');
}

function randomGarbageLine() {
  const families = [
    () => 'a=' + crypto.randomBytes(randInt(60) + 1).toString('hex'),
    () => 'm=' + crypto.randomBytes(randInt(60) + 1).toString('hex'),
    () => 'b=' + crypto.randomBytes(randInt(60) + 1).toString('hex'),
    () => Buffer.from(crypto.randomBytes(randInt(80) + 1)).toString('binary'),
    () => 'a=' + 'A'.repeat(randInt(2048) + 1),
    () => 'a=rtpmap:' + randInt(256) + ' BOGUS/' + randInt(192000),
    () => 'a=fmtp:' + randInt(256) + ' apt=' + randInt(65536) + ';garbage=' + crypto.randomBytes(8).toString('hex'),
    () => 'a=ssrc:' + (rand() > 0.5 ? '-1' : '99999999999999999') + ' cname:' + crypto.randomBytes(4).toString('hex'),
    () => 'a=ssrc-group:FID ' + (rand() > 0.5 ? '0 0' : 'NaN NaN'),
    () => 'a=mid:' + crypto.randomBytes(4).toString('hex'),
    () => 'a=extmap:' + randInt(256) + ' ' + 'X'.repeat(randInt(128) + 1),
    // unicode
    () => 'a=cname:\u{1f4a9}' + crypto.randomBytes(4).toString('hex'),
  ];
  return choice(families)();
}

function mutReplaceNumeric(sdp) {
  // Find a number → swap with edge value
  const re = /(\D)(\d+)(\D)/g;
  const edges = ['0', '-1', '2147483647', '4294967295', '99999999999999999', 'NaN', 'Infinity'];
  const matches = [];
  let m;
  while ((m = re.exec(sdp)) !== null) matches.push(m);
  if (matches.length === 0) return sdp;
  const pick = matches[randInt(matches.length)];
  const before = sdp.slice(0, pick.index + 1);
  const after = sdp.slice(pick.index + 1 + pick[2].length);
  return before + choice(edges) + after;
}

function mutTruncate(sdp) {
  if (sdp.length === 0) return sdp;
  return sdp.slice(0, randInt(sdp.length));
}

function mutOversize(sdp) {
  // 10KB+ garbage attribute
  const big = 'a=garbage:' + 'X'.repeat(10240 + randInt(20480));
  const lines = sdp.split(/\r?\n/);
  lines.splice(randInt(lines.length + 1), 0, big);
  return lines.join('\n');
}

function mutStripCriticalAttr(sdp) {
  // Drop one of the must-have attributes
  const patterns = [
    /^a=fingerprint:.*$/m,
    /^a=ice-ufrag:.*$/m,
    /^a=ice-pwd:.*$/m,
    /^a=rtpmap:.*$/m,
    /^a=setup:.*$/m,
    /^m=.*$/m,
    /^a=mid:.*$/m,
    /^v=0$/m,
    /^o=.*$/m,
  ];
  const p = choice(patterns);
  return sdp.replace(p, '');
}

function mutSemanticallyWrong(sdp) {
  // Inject structurally-valid-but-semantically-wrong things
  const injections = [
    'a=rtpmap:0 BOGUS/48000',
    'a=rtpmap:255 GHOST/-1',
    'a=fmtp:96 apt=999',                     // apt to nonexistent PT
    'a=ssrc-group:FID 11111',                 // missing second ssrc
    'a=ssrc-group:UNKNOWN 11111 22222',       // unknown semantic
    'a=fingerprint:sha-999 AA:BB:CC',         // bogus algorithm
    'a=setup:zombie',                         // invalid setup
    'a=mid:',                                 // empty mid
    'a=extmap:0 urn:nope',                    // id=0 reserved
  ];
  const lines = sdp.split(/\r?\n/);
  lines.splice(randInt(lines.length + 1), 0, choice(injections));
  return lines.join('\n');
}

const MUTATORS = [
  ['bitflip', mutBitFlip],
  ['del-line', mutDeleteLine],
  ['dup-line', mutDuplicateLine],
  ['ins-garbage', mutInsertGarbage],
  ['replace-num', mutReplaceNumeric],
  ['truncate', mutTruncate],
  ['oversize', mutOversize],
  ['strip-critical', mutStripCriticalAttr],
  ['semantic-wrong', mutSemanticallyWrong],
];

function generate(corpus) {
  const base = choice(corpus);
  const n = 1 + randInt(4);                  // chain 1-4 mutations
  let sdp = base.sdp;
  const applied = [];
  for (let i = 0; i < n; i++) {
    const [name, fn] = choice(MUTATORS);
    sdp = fn(sdp);
    applied.push(name);
  }
  // Rare: empty payload
  if (rand() < 0.01) sdp = '';
  return { sdp, base: base.name, applied };
}

// --- finding sink -----------------------------------------------------
function saveFinding(kind, iter, gen, extra) {
  if (!fs.existsSync(FINDINGS_DIR)) fs.mkdirSync(FINDINGS_DIR, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const stem = `${ts}-${kind}-${iter}`;
  const sdpPath = path.join(FINDINGS_DIR, stem + '.sdp');
  const metaPath = path.join(FINDINGS_DIR, stem + '.json');
  fs.writeFileSync(sdpPath, gen.sdp);
  fs.writeFileSync(metaPath, JSON.stringify({
    kind, iter, mode: MODE, seed: SEED,
    base: gen.base, mutations: gen.applied,
    ...extra
  }, null, 2));
  return stem;
}

// --- local mode -------------------------------------------------------
function runLocal(corpus) {
  const { parseOffer } = require(PARSER_PATH);
  const findings = { crashes: 0, hangs: 0, badEncodings: 0, stems: [] };

  for (let i = 0; i < ITERS; i++) {
    const gen = generate(corpus);
    const start = process.hrtime.bigint();
    let result, threw, hung = false;
    try {
      result = parseOffer(gen.sdp);
    } catch (err) {
      threw = err;
    }
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    // Hang detection needs confirmation: a single wall-clock measurement
    // over the threshold is usually a GC pause landing mid-parse (the
    // oversize mutation allocates megabytes of string garbage), not
    // input-driven complexity. Verified 2026-08-17: same-seed runs put
    // "hangs" on disjoint iterations, and every flagged input re-parsed
    // in ~1ms warm. So: only record a hang if the SAME input is slow on
    // a majority of immediate re-parses — GC won't strike thrice.
    if (elapsedMs > 100) {
      let slowCount = 0;
      for (let k = 0; k < 3; k++) {
        const t = process.hrtime.bigint();
        try { parseOffer(gen.sdp); } catch (_) { /* throw parity not needed here */ }
        if (Number(process.hrtime.bigint() - t) / 1e6 > 100) slowCount++;
      }
      hung = slowCount >= 2;
    }

    // Invariant: any thrown error must be a tame Error (not a TypeError
    // from undefined deref, not a RangeError) — but practically, the
    // contract is "no uncaught crash". We treat ANY throw as a finding
    // when the input doesn't visibly look malformed enough to warrant
    // it. The parser's own contract throws on "no DTLS fingerprint"
    // and "no usable codec" — those are EXPECTED and filtered out.
    if (threw) {
      const msg = threw.message || '';
      const expected = (
        msg.includes('no DTLS fingerprint') ||
        msg.includes('no usable codec') ||
        msg.includes('Invalid SDP') ||
        msg.startsWith('Cannot read')   // sdp-transform internal — sometimes legit
      );
      if (!expected) {
        findings.crashes++;
        const stem = saveFinding('crash', i, gen, {
          error: msg, stack: (threw.stack || '').split('\n').slice(0, 5)
        });
        findings.stems.push(stem);
      } else if (msg.startsWith('Cannot read')) {
        // null/undefined deref IS a defect even if it's from
        // inside sdp-transform — we want the SFU to handle it.
        findings.crashes++;
        const stem = saveFinding('null-deref', i, gen, {
          error: msg, stack: (threw.stack || '').split('\n').slice(0, 5)
        });
        findings.stems.push(stem);
      }
    }

    if (hung) {
      findings.hangs++;
      const stem = saveFinding('hang', i, gen, { elapsedMs });
      findings.stems.push(stem);
    }

    if (result && result.mediaPlans) {
      for (const plan of result.mediaPlans) {
        const enc = (plan.rtpParameters && plan.rtpParameters.encodings) || [];
        for (const e of enc) {
          if (e.ssrc !== undefined) {
            const ok = typeof e.ssrc === 'number' && Number.isFinite(e.ssrc) && e.ssrc >= 0;
            if (!ok) {
              findings.badEncodings++;
              const stem = saveFinding('bad-ssrc', i, gen, {
                ssrc: String(e.ssrc), mid: plan.mid
              });
              findings.stems.push(stem);
            }
          }
        }
      }
    }

    if ((i + 1) % 200 === 0) {
      process.stdout.write(`  [local] ${i + 1}/${ITERS} iters, ${findings.crashes} crashes, ${findings.hangs} hangs, ${findings.badEncodings} bad ssrc\n`);
    }
  }
  return findings;
}

// --- cluster mode -----------------------------------------------------
function shellEscapeSingle(s) {
  return s.replace(/'/g, `'"'"'`);
}

function createChannelOnCluster(adminToken) {
  // POST /api/channels via kubectl exec sfu-0 to itself.
  const body = JSON.stringify({ name: `fuzz-${Date.now()}-${randInt(1e6)}` });
  const cmd = `kubectl ${process.env.KUBECTL_CONTEXT?"--context="+process.env.KUBECTL_CONTEXT:""} exec -n live-streaming sfu-0 -- wget -q -O - ` +
    `--header="Authorization: Bearer ${adminToken}" ` +
    `--header="Content-Type: application/json" ` +
    `--post-data='${shellEscapeSingle(body)}' ` +
    `http://localhost:3001/api/channels`;
  const out = execSync(cmd, { encoding: 'utf8', timeout: 15000 });
  const obj = JSON.parse(out);
  return obj.arn;
}

function postWhipOnCluster(adminToken, arn, sdp) {
  // wget on busybox doesn't support reading body from stdin reliably,
  // and the SDP can contain shell-evil chars (we mutate to garbage).
  // Stage the SDP in /tmp on the pod first via base64 to neutralize all
  // shell-evil chars, then wget with --post-file.
  const b64 = Buffer.from(sdp, 'utf8').toString('base64');
  const arnEnc = encodeURIComponent(arn);
  const stage = `kubectl ${process.env.KUBECTL_CONTEXT?"--context="+process.env.KUBECTL_CONTEXT:""} exec -n live-streaming sfu-0 -- sh -c 'echo ${b64} | base64 -d > /tmp/fuzz.sdp'`;
  execSync(stage, { timeout: 15000 });
  // wget on the pod busybox returns nonzero on 4xx/5xx, hiding the
  // status. Capture status with curl-style if available; busybox wget
  // does -S to print headers to stderr. Use a sh -c that prints the
  // HTTP status from the headers stderr.
  const cmd = `kubectl ${process.env.KUBECTL_CONTEXT?"--context="+process.env.KUBECTL_CONTEXT:""} exec -n live-streaming sfu-0 -- sh -c ` +
    `'wget -S -q -O /tmp/fuzz.resp ` +
    `--header="Authorization: Bearer ${adminToken}" ` +
    `--header="Content-Type: application/sdp" ` +
    `--post-file=/tmp/fuzz.sdp ` +
    `http://localhost:3001/api/channels/${arnEnc}/whip 2>&1 ; echo __EXIT__=$?'`;
  let stdout;
  try {
    stdout = execSync(cmd, { encoding: 'utf8', timeout: 20000, stdio: ['pipe','pipe','pipe'] });
  } catch (e) {
    // execSync throws on nonzero exit; wget -S writes status to stderr
    // and we merged 2>&1 into stdout. Use the combined output.
    stdout = (e.stdout || '') + (e.stderr || '') + (e.message || '');
  }
  // Extract HTTP/1.x <status>
  const m = stdout.match(/HTTP\/1\.[01]\s+(\d{3})/);
  const status = m ? parseInt(m[1], 10) : null;
  return { status, raw: stdout };
}

function deleteChannelOnCluster(adminToken, arn) {
  try {
    const arnEnc = encodeURIComponent(arn);
    execSync(`kubectl ${process.env.KUBECTL_CONTEXT?"--context="+process.env.KUBECTL_CONTEXT:""} exec -n live-streaming sfu-0 -- wget -q -O /dev/null ` +
      `--method=DELETE --header="Authorization: Bearer ${adminToken}" ` +
      `http://localhost:3001/api/channels/${arnEnc}`,
      { timeout: 10000, stdio: 'ignore' });
  } catch (_) { /* best-effort */ }
}

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function runCluster(corpus) {
  const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
  if (!ADMIN_TOKEN) {
    throw new Error('ADMIN_TOKEN env var required for --cluster mode');
  }
  const findings = { fivexx: 0, errors: 0, stems: [] };
  // Channel-create endpoint has a 30/min rate-limit gate (verified at
  // wave6-fix4). Spacing 2.5s/iter keeps us comfortably under it; total
  // WHIP req/s is well below the <5/s constraint.
  const minIntervalMs = 2500;
  let lastReqAt = 0;

  for (let i = 0; i < ITERS; i++) {
    // Rate limit
    const dt = Date.now() - lastReqAt;
    if (dt < minIntervalMs) await sleep(minIntervalMs - dt);
    lastReqAt = Date.now();

    const gen = generate(corpus);

    // Fresh channel each iter to avoid the WHIP ownership gate
    // re-claiming the same arn (would inflate proxy 421/proxied paths
    // and make 5xx attribution noisy). DELETE after.
    let arn;
    try {
      arn = createChannelOnCluster(ADMIN_TOKEN);
    } catch (e) {
      findings.errors++;
      process.stderr.write(`  [cluster] iter ${i}: channel create failed: ${e.message.slice(0, 120)}\n`);
      continue;
    }

    let resp;
    try {
      resp = postWhipOnCluster(ADMIN_TOKEN, arn, gen.sdp);
    } catch (e) {
      findings.errors++;
      process.stderr.write(`  [cluster] iter ${i}: post failed: ${e.message.slice(0, 120)}\n`);
      deleteChannelOnCluster(ADMIN_TOKEN, arn);
      continue;
    }

    if (resp.status && resp.status >= 500) {
      findings.fivexx++;
      const stem = saveFinding('5xx', i, gen, {
        status: resp.status,
        arn,
        rawTail: resp.raw.slice(-1000)
      });
      findings.stems.push(stem);
    }

    deleteChannelOnCluster(ADMIN_TOKEN, arn);

    if ((i + 1) % 20 === 0) {
      process.stdout.write(`  [cluster] ${i + 1}/${ITERS} iters, ${findings.fivexx} 5xx, ${findings.errors} send errors\n`);
    }
  }
  return findings;
}

// --- main -------------------------------------------------------------
async function main() {
  const corpus = loadCorpus();
  process.stdout.write(`fuzz mode=${MODE} iters=${ITERS} seed=${SEED} corpus=${corpus.length}\n`);

  if (MODE === 'local') {
    const findings = runLocal(corpus);
    process.stdout.write(`\n[local] done\n`);
    process.stdout.write(`  crashes: ${findings.crashes}\n`);
    process.stdout.write(`  hangs:   ${findings.hangs}\n`);
    process.stdout.write(`  bad-ssrc: ${findings.badEncodings}\n`);
    if (findings.stems.length) {
      process.stdout.write(`  findings saved (${findings.stems.length}):\n`);
      for (const s of findings.stems.slice(0, 10)) process.stdout.write(`    ${s}\n`);
      if (findings.stems.length > 10) process.stdout.write(`    ... and ${findings.stems.length - 10} more\n`);
    }
    process.exit(findings.crashes > 0 ? 1 : 0);
  } else {
    const findings = await runCluster(corpus);
    process.stdout.write(`\n[cluster] done\n`);
    process.stdout.write(`  5xx responses: ${findings.fivexx}\n`);
    process.stdout.write(`  send errors:   ${findings.errors}\n`);
    if (findings.stems.length) {
      process.stdout.write(`  findings saved:\n`);
      for (const s of findings.stems) process.stdout.write(`    ${s}\n`);
    }
    process.exit(findings.fivexx > 0 ? 1 : 0);
  }
}

main().catch(err => {
  process.stderr.write(`FATAL: ${err.stack || err.message}\n`);
  process.exit(2);
});
