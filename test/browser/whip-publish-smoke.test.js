/**
 * test/browser/whip-publish-smoke.test.js
 * Wave 9.10 — Chromium WHIP publish smoke
 *
 * Validates that a real Chromium browser can complete the full WHIP publish
 * cycle against the SFU cluster (getUserMedia → createOffer → WHIP POST →
 * setRemoteDescription → ICE connected → RTP flowing).
 *
 * This catches regressions that pass wcli / Pion but break under Chromium's
 * WebRTC stack (different SDP shape, a=setup:actpass DTLS semantics, etc.).
 *
 * ─── Opt-in ───────────────────────────────────────────────────────────────
 * Env gates (all must be set to run):
 *   LVS_BROWSER_SMOKE_ENABLED=1   — must be exactly "1" (guards normal `npm test`)
 *   LVS_NLB_URL                   — base URL of the SFU cluster
 *                                   (default: https://sfu-dev.connorhoehn.com)
 *   LVS_ADMIN_TOKEN               — Bearer token for /api/channels admin endpoint
 *                                   (default: admin)
 *
 * Run manually:
 *   LVS_BROWSER_SMOKE_ENABLED=1 \
 *   LVS_NLB_URL=https://sfu-dev.connorhoehn.com \
 *   LVS_ADMIN_TOKEN=<token> \
 *     npm run smoke:browser
 *
 * ─── Network gate ─────────────────────────────────────────────────────────
 * The test skips itself (not fails) if the SFU health endpoint does not
 * return HTTP 200 within 5 s. That way a CI matrix job that includes this
 * smoke doesn't brick on "no cluster available."
 *
 * ─── What it asserts ──────────────────────────────────────────────────────
 * 1. Channel created via POST /api/channels → arn + streamKey returned.
 * 2. whip-page.html loaded in Chromium with fake camera/mic media.
 * 3. WHIP POST returns 201 (SDP answer delivered to browser).
 * 4. iceConnectionState reaches 'connected' or 'completed' within 15 s.
 * 5. iceConnectionState never transitions to 'failed'.
 * 6. RTC stats show bytesSent > 0 (RTP packets actually left the browser).
 * 7. Created channel is deleted on teardown (best-effort cleanup).
 */

const { test, expect, chromium } = require('@playwright/test');
const path = require('path');

// ── configuration ────────────────────────────────────────────────────────────

const SMOKE_ENABLED = process.env.LVS_BROWSER_SMOKE_ENABLED === '1';
const BASE_URL      = (process.env.LVS_NLB_URL || 'https://sfu-dev.connorhoehn.com').replace(/\/$/, '');
const ADMIN_TOKEN   = process.env.LVS_ADMIN_TOKEN || 'admin';

const HEALTH_TIMEOUT_MS = 5_000;
const ICE_TIMEOUT_MS    = 15_000;   // max ms to wait for ICE 'connected'
const BYTES_POLL_MS     = 500;      // how often the in-page stats loop runs
const BYTES_WAIT_MS     = 3_000;    // how long to wait after ICE for RTP bytes
const FIXTURE_PAGE      = 'file://' + path.resolve(__dirname, 'fixtures/whip-page.html');

// ── health check helper ───────────────────────────────────────────────────────

async function clusterIsReachable() {
  try {
    const ac  = new AbortController();
    const tid = setTimeout(() => ac.abort(), HEALTH_TIMEOUT_MS);
    const res = await fetch(`${BASE_URL}/api/health`, { signal: ac.signal });
    clearTimeout(tid);
    return res.ok;
  } catch (_) {
    return false;
  }
}

// ── channel lifecycle helpers ─────────────────────────────────────────────────

async function createChannel() {
  const res = await fetch(`${BASE_URL}/api/channels`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${ADMIN_TOKEN}`,
    },
    body: JSON.stringify({ name: `browser-whip-smoke-${Date.now()}` }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`POST /api/channels → ${res.status}: ${body.slice(0, 200)}`);
  }
  return res.json();   // { arn, streamKey, ... }
}

async function deleteChannel(arn) {
  const arnEnc = encodeURIComponent(arn);
  await fetch(`${BASE_URL}/api/channels/${arnEnc}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` },
  }).catch(() => { /* best-effort cleanup */ });
}

// ── test suite ────────────────────────────────────────────────────────────────

test.describe('browser WHIP publish smoke', () => {
  // Skip the entire suite if the env gate is not set.
  test.beforeEach(async () => {
    if (!SMOKE_ENABLED) {
      test.skip(true, 'Set LVS_BROWSER_SMOKE_ENABLED=1 to run this smoke');
    }
  });

  test('Chromium can publish via WHIP and RTP flows', async () => {
    // ── 1. Network gate ───────────────────────────────────────────────────────
    const reachable = await clusterIsReachable();
    if (!reachable) {
      test.skip(true, `SFU cluster at ${BASE_URL} is not reachable (health check timed out)`);
    }

    // ── 2. Create a test channel ──────────────────────────────────────────────
    const channel = await createChannel();
    const { arn, streamKey } = channel;
    expect(arn,        'channel arn must be returned').toBeTruthy();
    expect(streamKey,  'channel streamKey must be returned').toBeTruthy();

    const arnEnc  = encodeURIComponent(arn);
    const whipUrl = `${BASE_URL}/api/channels/${arnEnc}/whip`;

    // ── 3. Launch Chromium with fake media device flags ───────────────────────
    const browser = await chromium.launch({
      headless: true,
      args: [
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        '--allow-file-access-from-files',
        // Disable GPU acceleration (irrelevant for fake video, but avoids
        // sandbox issues in headless Linux environments).
        '--disable-gpu',
        '--no-sandbox',
      ],
    });

    let page;
    try {
      const ctx = await browser.newContext({
        permissions: ['camera', 'microphone'],
        ignoreHTTPSErrors: true,   // dev cluster may use a self-signed cert
      });

      page = await ctx.newPage();

      // Forward browser console to test output for debugging.
      page.on('console', (msg) => {
        if (msg.type() !== 'error') return;   // only errors to reduce noise
        console.log(`[browser:${msg.type()}] ${msg.text()}`);
      });
      page.on('pageerror', (err) => {
        console.error(`[browser:pageerror] ${err.message}`);
      });

      // ── 4. Navigate to the fixture page ────────────────────────────────────
      const pageUrl = FIXTURE_PAGE
        + `?whipUrl=${encodeURIComponent(whipUrl)}`
        + `&streamKey=${encodeURIComponent(streamKey)}`
        + `&timeoutMs=${ICE_TIMEOUT_MS}`;

      await page.goto(pageUrl, { waitUntil: 'domcontentloaded' });

      // ── 5. Wait for ICE 'connected' or 'completed' ─────────────────────────
      let connected = false;
      const iceDeadline = Date.now() + ICE_TIMEOUT_MS;
      while (Date.now() < iceDeadline) {
        const result = await page.evaluate(() => ({
          connected:  window.__connected   || false,
          iceStates:  window.__iceStates   || [],
          error:      window.__error       || null,
          bytesSent:  window.__bytesSent   || 0,
        }));

        if (result.error) {
          throw new Error(`whip-page reported error: ${result.error}`);
        }

        // Fail fast on ICE failure state.
        if (result.iceStates.includes('failed')) {
          throw new Error(
            `ICE reached 'failed' — states: [${result.iceStates.join(' → ')}]`
          );
        }

        if (result.connected) {
          connected = true;
          console.log(`[smoke] ICE connected — states: [${result.iceStates.join(' → ')}]`);
          break;
        }

        await new Promise((r) => setTimeout(r, 250));
      }

      // ── 6. Assert ICE connected ───────────────────────────────────────────
      if (!connected) {
        const final = await page.evaluate(() => ({
          iceStates: window.__iceStates || [],
          error:     window.__error     || null,
        }));
        throw new Error(
          `ICE did not reach 'connected' within ${ICE_TIMEOUT_MS}ms. ` +
          `states=[${final.iceStates.join(' → ')}] error=${final.error}`
        );
      }

      expect(connected, 'ICE must reach connected or completed').toBe(true);

      // ── 7. Wait for RTP bytes to flow ─────────────────────────────────────
      // Give the media pipeline a moment to produce outbound RTP packets.
      await new Promise((r) => setTimeout(r, BYTES_WAIT_MS));

      const { bytesSent, iceStates } = await page.evaluate(() => ({
        bytesSent: window.__bytesSent || 0,
        iceStates: window.__iceStates || [],
      }));

      console.log(`[smoke] bytesSent=${bytesSent} iceStates=[${iceStates.join(' → ')}]`);

      // Assert no ICE failure occurred during the RTP window.
      expect(
        iceStates.includes('failed'),
        'ICE must not fail during RTP observation window'
      ).toBe(false);

      expect(bytesSent, 'bytesSent must be > 0 — RTP must flow from browser').toBeGreaterThan(0);

    } finally {
      // ── 8. Teardown: close browser + delete channel ───────────────────────
      await browser.close().catch(() => {});
      await deleteChannel(arn);
    }
  });
});
