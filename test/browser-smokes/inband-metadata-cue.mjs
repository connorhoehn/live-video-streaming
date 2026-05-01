// test/browser-smokes/inband-metadata-cue.mjs
//
// Browser-side TEXT_METADATA_CUE smoke for hub#148. Ships as a follow-up
// to hub#153 (server-side ffprobe check). Uses Playwright (peer-installed,
// not a hard dep of this repo) to drive a headless Chromium against the
// inband-metadata-cue.html page in this directory.
//
// Why not vendor Playwright into package.json: it pulls a ~150MB browser
// download that's wasted on every CI run that doesn't need it. Operators
// who want to run this smoke install Playwright themselves:
//
//     npm install -g playwright
//     playwright install chromium
//
// Then run the script:
//
//     node test/browser-smokes/inband-metadata-cue.mjs \
//       --arn=arn:local:ivs:channel/abc \
//       --base=http://localhost:3001 \
//       --admin-token=admin
//
// The script:
//   1. POSTs a known payload to /api/channels/<arn>/timed-metadata.
//   2. Loads inband-metadata-cue.html in a headless Chromium pointed at
//      the cluster's HLS playlist.
//   3. Polls window.__cues until the payload appears (or timeoutMs).
//   4. Exits 0 on success, 1 on timeout, 2 on harness setup failure.
//
// Pairs with scripts/validate-inband-metadata.sh — that script proves
// the encoder side; this one proves the player binding.

import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const argv = parseArgv(process.argv.slice(2));
const ARN          = argv.arn;
const BASE         = argv.base || 'http://localhost:3001';
const ADMIN_TOKEN  = argv['admin-token'] || process.env.ADMIN_TOKEN || 'admin';
const PAYLOAD      = argv.payload || `inband-cue-${Date.now()}`;
const TIMEOUT_MS   = parseInt(argv['timeout-ms'] || '30000', 10);

if (!ARN) {
  console.error('usage: inband-metadata-cue.mjs --arn=<channel arn> [--base=<sfu base>] [--admin-token=<token>]');
  process.exit(2);
}

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch (err) {
  console.error('Playwright not installed.\n  npm install -g playwright && playwright install chromium');
  process.exit(2);
}

const arnEnc = encodeURIComponent(ARN);
const playlist = `${BASE}/api/channels/${arnEnc}/hls/playlist.m3u8`;

console.log(`[smoke] arn=${ARN} payload=${PAYLOAD}`);
console.log(`[smoke] playlist=${playlist}`);

// 1. Post the payload up front so the encoder mux'es it onto an early
//    segment. Some implementations only attach metadata to the NEXT
//    segment so timing matters; we sleep ~3s before the player attaches
//    to make sure the cue is in a segment hls.js will fetch.
const postResp = await fetch(`${BASE}/api/channels/${arnEnc}/timed-metadata`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${ADMIN_TOKEN}` },
  body: JSON.stringify({ payload: PAYLOAD }),
});
if (!postResp.ok) {
  console.error(`[smoke] POST timed-metadata → ${postResp.status} ${postResp.statusText}`);
  process.exit(2);
}
const postBody = await postResp.json();
console.log(`[smoke] enqueued id=${postBody.id} startMs=${postBody.startMs}`);

// Lead the encoder by a couple seconds so the next segment definitely
// carries our payload before the player gets there.
await delay(3000);

// 2. Boot a headless browser pointed at the smoke page.
const here    = path.dirname(fileURLToPath(import.meta.url));
const pageUrl = 'file://' + path.join(here, 'inband-metadata-cue.html')
  + `?playlist=${encodeURIComponent(playlist)}&timeoutMs=${TIMEOUT_MS}`;

const browser = await chromium.launch({ headless: true });
const ctx     = await browser.newContext();
const page    = await ctx.newPage();
page.on('console', (msg) => console.log(`[browser] ${msg.text()}`));
await page.goto(pageUrl);

// 3. Poll window.__cues until the payload arrives.
const deadline = Date.now() + TIMEOUT_MS;
let found = null;
while (Date.now() < deadline) {
  const result = await page.evaluate(() => ({
    cues: window.__cues || [],
    error: window.__readyError,
    state: window.__playerState,
  }));
  if (result.error) {
    console.error(`[smoke] page setup failed: ${result.error}`);
    await browser.close();
    process.exit(2);
  }
  found = result.cues.find((c) => c && typeof c.text === 'string' && c.text.includes(PAYLOAD));
  if (found) break;
  await delay(500);
}

await browser.close();

if (!found) {
  console.error(`[smoke] FAIL: no TEXT_METADATA_CUE with payload ${PAYLOAD} in ${TIMEOUT_MS}ms`);
  process.exit(1);
}
console.log(`[smoke] PASS: TEXT_METADATA_CUE fired with text=${JSON.stringify(found.text)} at time=${found.time}`);
process.exit(0);

function parseArgv(args) {
  const out = {};
  for (const a of args) {
    if (!a.startsWith('--')) continue;
    const [k, v] = a.slice(2).split('=', 2);
    out[k] = v == null ? 'true' : v;
  }
  return out;
}
