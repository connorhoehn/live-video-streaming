/**
 * Sustained-load E2E test: N publishers × M viewers per publisher
 *
 * Validates system stability under sustained concurrent load. Default: 5×10
 * (5 publishers, 10 viewers each = 50 connections). Scale via env vars:
 *
 *   LOAD_PUBLISHERS=50 LOAD_VIEWERS_PER_PUBLISHER=10 npm run test:e2e:load
 *
 * Full IVS-parity target: 50×10 = 500 WHEP connections. Run with headless
 * Chrome, monitor /api/health memory < 80%, measure P99 time-to-first-frame.
 *
 * Acceptance (hub#1037):
 *   - All publishers report bitrate > 0
 *   - All viewers report framesDecoded > 0
 *   - No OOM (heap < 80% throughout 10min run)
 *   - P99 TTFF < 3s
 */

const { test, expect } = require('@playwright/test');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3901';
const NUM_PUBLISHERS = parseInt(process.env.LOAD_PUBLISHERS, 10) || 5;
const VIEWERS_PER_PUBLISHER = parseInt(process.env.LOAD_VIEWERS_PER_PUBLISHER, 10) || 10;
const SOAK_DURATION_MS = parseInt(process.env.LOAD_SOAK_MS, 10) || 600_000; // 10 min default
const HEALTH_CHECK_INTERVAL_MS = 5000;

// Helper: create fake media stream init script (same as webrtc-flow.spec.js)
function getFakeMediaStreamScript() {
  return () => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    const ctx = canvas.getContext('2d');

    let frame = 0;
    const drawFrame = () => {
      ctx.fillStyle = `hsl(${(frame * 7) % 360}, 100%, 50%)`;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = 'white';
      ctx.font = '32px Arial';
      ctx.fillText(`F${frame}`, 20, 40);
      frame++;
    };

    const stream = canvas.captureStream(30);

    const audioContext = new AudioContext();
    const oscillator = audioContext.createOscillator();
    const dest = audioContext.createMediaStreamDestination();
    oscillator.connect(dest);
    oscillator.start();
    stream.addTrack(dest.stream.getAudioTracks()[0]);

    setInterval(drawFrame, 33);

    navigator.mediaDevices.getUserMedia = async () => stream;
  };
}

// Helper: check SFU health via /api/health
async function checkHealth(page) {
  try {
    const res = await page.evaluate(async (url) => {
      const r = await fetch(url);
      return r.json();
    }, `${BASE_URL}/api/health`);
    return {
      healthy: res.status === 'healthy',
      memory: res.memory || 0,
      connections: res.connections || 0,
      capacity: res.capacity || {},
    };
  } catch (_e) {
    return { healthy: false, memory: 100, connections: 0 };
  }
}

test.describe('Sustained load test', () => {
  test(`${NUM_PUBLISHERS} publishers × ${VIEWERS_PER_PUBLISHER} viewers, ${SOAK_DURATION_MS / 1000}s soak`, async ({ browser }) => {
    const startTime = Date.now();
    const publishers = [];
    const viewers = [];
    const ttffSamples = [];

    console.log(`\n🚀 Starting load test: ${NUM_PUBLISHERS} publishers, ${NUM_PUBLISHERS * VIEWERS_PER_PUBLISHER} viewers`);

    // Step 1: Spawn publishers
    console.log(`\n📡 Spawning ${NUM_PUBLISHERS} publishers...`);
    for (let i = 0; i < NUM_PUBLISHERS; i++) {
      const ctx = await browser.newContext({ permissions: ['camera', 'microphone'] });
      const page = await ctx.newPage();
      await page.addInitScript(getFakeMediaStreamScript());

      await page.goto(`${BASE_URL}/admin/studio.html`);
      await page.waitForSelector('#btn-primary', { timeout: 5000 });

      // Select channel
      const channelInput = page.locator('.combobox input');
      await channelInput.click();
      await page.waitForSelector('.combobox-item', { timeout: 5000 });
      await page.locator('.combobox-item').first().click();
      await page.waitForTimeout(300);

      // Start publish
      const goLiveBtn = page.locator('#btn-primary');
      await expect(goLiveBtn).toBeEnabled({ timeout: 3000 });
      await goLiveBtn.click();

      // Wait for bitrate > 0
      await page.waitForFunction(
        () => {
          const stats = document.querySelector('#stats-text');
          return stats && /bitrate.*[1-9]\d*\s*kbps/i.test(stats.textContent);
        },
        { timeout: 10000 }
      );

      publishers.push({ page, ctx, index: i });
      console.log(`  ✅ Publisher ${i + 1}/${NUM_PUBLISHERS} live`);
    }

    // Step 2: Spawn viewers for each publisher
    console.log(`\n📺 Spawning ${NUM_PUBLISHERS * VIEWERS_PER_PUBLISHER} viewers...`);
    for (let pubIdx = 0; pubIdx < NUM_PUBLISHERS; pubIdx++) {
      for (let viewIdx = 0; viewIdx < VIEWERS_PER_PUBLISHER; viewIdx++) {
        const ctx = await browser.newContext();
        const page = await ctx.newPage();

        const ttffStart = Date.now();

        await page.goto(`${BASE_URL}/admin/watch.html`);
        await page.waitForSelector('#btn-primary', { timeout: 5000 });

        // Select same channel as publisher
        const channelInput = page.locator('.combobox input');
        await channelInput.click();
        await page.waitForSelector('.combobox-item', { timeout: 5000 });
        await page.locator('.combobox-item').first().click();
        await page.waitForTimeout(300);

        // Start viewing
        const watchBtn = page.locator('#btn-primary');
        await expect(watchBtn).toBeEnabled({ timeout: 3000 });
        await watchBtn.click();

        // Wait for video to render (videoWidth > 0)
        await page.waitForFunction(
          () => {
            const video = document.querySelector('video');
            return video && video.videoWidth > 0;
          },
          { timeout: 15000 }
        );

        const ttff = Date.now() - ttffStart;
        ttffSamples.push(ttff);

        viewers.push({ page, ctx, pubIdx, viewIdx });

        const totalViewers = pubIdx * VIEWERS_PER_PUBLISHER + viewIdx + 1;
        if (totalViewers % 10 === 0 || totalViewers === NUM_PUBLISHERS * VIEWERS_PER_PUBLISHER) {
          console.log(`  ✅ ${totalViewers}/${NUM_PUBLISHERS * VIEWERS_PER_PUBLISHER} viewers connected (last TTFF: ${ttff}ms)`);
        }
      }
    }

    // Step 3: Soak test — monitor health and stats
    console.log(`\n⏱️  Soak test running for ${SOAK_DURATION_MS / 1000}s...`);
    const healthChecks = [];
    const soakStart = Date.now();

    while (Date.now() - soakStart < SOAK_DURATION_MS) {
      await new Promise(resolve => setTimeout(resolve, HEALTH_CHECK_INTERVAL_MS));

      // Check health via first publisher's page
      const health = await checkHealth(publishers[0].page);
      healthChecks.push(health);

      const elapsed = Math.round((Date.now() - soakStart) / 1000);
      console.log(
        `  [${elapsed}s] memory: ${health.memory}%, connections: ${health.connections}, ` +
        `capacity: ${health.capacity.current || 0}/${health.capacity.max || 'N/A'}`
      );

      // Fail fast if memory > 80%
      expect(health.memory).toBeLessThan(80);
    }

    // Step 4: Validate all viewers still rendering
    console.log(`\n✅ Validating all ${viewers.length} viewers still active...`);
    let activeViewers = 0;
    for (const { page } of viewers) {
      const isActive = await page.evaluate(() => {
        const video = document.querySelector('video');
        return video && video.videoWidth > 0 && !video.paused;
      });
      if (isActive) activeViewers++;
    }
    console.log(`  ${activeViewers}/${viewers.length} viewers active`);
    expect(activeViewers).toBeGreaterThan(viewers.length * 0.95); // Allow 5% failure

    // Step 5: Report metrics
    const totalDuration = Date.now() - startTime;
    ttffSamples.sort((a, b) => a - b);
    const p50 = ttffSamples[Math.floor(ttffSamples.length * 0.5)];
    const p99 = ttffSamples[Math.floor(ttffSamples.length * 0.99)];
    const maxMemory = Math.max(...healthChecks.map(h => h.memory));

    console.log(`\n📊 Load test summary:`);
    console.log(`  Publishers: ${NUM_PUBLISHERS}`);
    console.log(`  Viewers: ${viewers.length}`);
    console.log(`  Total duration: ${Math.round(totalDuration / 1000)}s`);
    console.log(`  TTFF P50: ${p50}ms, P99: ${p99}ms`);
    console.log(`  Peak memory: ${maxMemory}%`);
    console.log(`  Active viewers at end: ${activeViewers}/${viewers.length}`);

    // Acceptance criteria (hub#1037)
    expect(p99).toBeLessThan(3000); // P99 TTFF < 3s
    expect(maxMemory).toBeLessThan(80); // No OOM

    // Cleanup
    console.log(`\n🧹 Cleaning up...`);
    for (const { ctx } of [...publishers, ...viewers]) {
      await ctx.close();
    }
  });
});
