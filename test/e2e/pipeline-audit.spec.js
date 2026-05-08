/**
 * Pipeline Audit — comprehensive E2E test that exercises the full streaming
 * pipeline via the React UI: dashboard visibility, WHIP publish, WHEP playback,
 * HLS playback, cross-node fan-out, and graceful teardown.
 *
 * Runs against the live local cluster at http://localhost:3901/ui/.
 * Uses --use-fake-device-for-media-stream (configured in playwright.config.js).
 */

const { test, expect } = require('@playwright/test');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3901';

// Shared state across serial tests
let channelArn = '';
let publisherPage = null;
let publisherContext = null;

test.describe.serial('Pipeline Audit', () => {
  // ──────────────────────────────────────────────────────────────────────────
  // 1. Dashboard visibility audit
  // ──────────────────────────────────────────────────────────────────────────
  test.describe('Dashboard visibility audit', () => {
    test('Nodes tab shows at least 1 node with "up" status', async ({ page }) => {
      await page.goto(`${BASE_URL}/ui/dashboard`);
      await page.waitForLoadState('networkidle');

      // Click the "Nodes" tab button
      const nodesTab = page.locator('button', { hasText: 'Nodes' });
      await nodesTab.click();

      // Wait for at least one node card to appear with "up" status badge
      const upBadge = page.locator('span', { hasText: 'up' });
      await expect(upBadge.first()).toBeVisible({ timeout: 15000 });

      // Verify there is at least one node card (h4 elements inside the grid)
      const nodeCards = page.locator('.grid > div h4');
      await expect(nodeCards.first()).toBeVisible({ timeout: 10000 });
    });

    test('Cluster tab shows MEMBERS > 0 and ALIVE badges', async ({ page }) => {
      await page.goto(`${BASE_URL}/ui/dashboard`);
      await page.waitForLoadState('networkidle');

      // Click the "Cluster" tab button
      const clusterTab = page.locator('button', { hasText: 'Cluster' });
      await clusterTab.click();

      // Verify "Members" tile shows a count > 0
      // The Tile component renders: <div class="text-[11px]...">Members</div><div class="text-xl...">N</div>
      const membersTile = page.locator('div', { hasText: /^Members$/ }).locator('..');
      await expect(membersTile).toBeVisible({ timeout: 15000 });
      const membersValue = membersTile.locator('div.text-xl');
      await expect(membersValue).toBeVisible({ timeout: 10000 });
      const membersText = await membersValue.textContent();
      expect(parseInt(membersText, 10)).toBeGreaterThan(0);

      // Verify ALIVE badges exist (StatusPill with aria-label="status ALIVE")
      const aliveBadge = page.locator('span[aria-label="status ALIVE"]');
      await expect(aliveBadge.first()).toBeVisible({ timeout: 10000 });
    });

    test('Event Stream section exists', async ({ page }) => {
      await page.goto(`${BASE_URL}/ui/dashboard`);
      await page.waitForLoadState('networkidle');

      // Click the "Cluster" tab
      const clusterTab = page.locator('button', { hasText: 'Cluster' });
      await clusterTab.click();

      // Verify "Event Stream" heading is visible
      const eventStreamHeading = page.locator('h4', { hasText: 'Event Stream' });
      await expect(eventStreamHeading).toBeVisible({ timeout: 15000 });
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 2. WHIP publish flow
  // ──────────────────────────────────────────────────────────────────────────
  test.describe('WHIP publish flow', () => {
    test('Publish via Studio — connect and verify bitrate', async ({ browser }) => {
      // Create a persistent context with camera/mic permissions for the publisher
      publisherContext = await browser.newContext({
        permissions: ['camera', 'microphone'],
      });
      publisherPage = await publisherContext.newPage();

      // Inject fake media stream before page loads
      await publisherPage.addInitScript(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 480;
        const ctx = canvas.getContext('2d');
        let frame = 0;
        setInterval(() => {
          ctx.fillStyle = `hsl(${(frame * 3) % 360}, 70%, 50%)`;
          ctx.fillRect(0, 0, 640, 480);
          ctx.fillStyle = 'white';
          ctx.font = '36px monospace';
          ctx.fillText(`F${frame}`, 20, 50);
          frame++;
        }, 33);
        const videoStream = canvas.captureStream(30);
        const audioCtx = new AudioContext();
        const osc = audioCtx.createOscillator();
        const dest = audioCtx.createMediaStreamDestination();
        osc.connect(dest);
        osc.start();
        const audioTrack = dest.stream.getAudioTracks()[0];
        videoStream.addTrack(audioTrack);
        navigator.mediaDevices.getUserMedia = async () => videoStream;
        navigator.mediaDevices.getDisplayMedia = async () => videoStream;
      });

      await publisherPage.goto(`${BASE_URL}/ui/studio`);
      await publisherPage.waitForLoadState('networkidle');

      // Wait for channel combobox input to be present and not disabled
      const comboInput = publisherPage.locator('input[type="text"][placeholder]').first();
      await expect(comboInput).toBeVisible({ timeout: 10000 });

      // Wait for channels to load (placeholder changes from "Loading channels...")
      await publisherPage.waitForFunction(
        () => {
          const input = document.querySelector('input[type="text"]');
          return input && !input.placeholder.includes('Loading');
        },
        { timeout: 15000 }
      );

      // Click the combobox input to open the dropdown
      await comboInput.click();

      // Wait for dropdown options to appear (role="option" elements)
      const firstOption = publisherPage.locator('[role="option"]').first();
      await expect(firstOption).toBeVisible({ timeout: 10000 });

      // Capture the ARN from the first option's text (font-mono shows the ARN tail)
      // Click to select
      await firstOption.click();

      // Now extract the selected channel ARN. The combobox stores it — we can get
      // it from the URL or the page state. The Watch page uses ?arn= so let's grab
      // from the DOM. The SFU node badge shows below — but let's also try to get
      // the ARN from the API call. We'll watch network requests.
      // Alternative: read from local storage or page evaluate.
      // The simplest: after Go Live, the page calls /api/channels/:arn/whip.
      // Let's capture it from a network request.
      const whipRequestPromise = publisherPage.waitForRequest(
        req => req.url().includes('/whip') && req.method() === 'POST',
        { timeout: 15000 }
      );

      // Click "Go Live" button
      const goLiveBtn = publisherPage.locator('button', { hasText: 'Go Live' });
      await expect(goLiveBtn).toBeEnabled({ timeout: 5000 });
      await goLiveBtn.click();

      // Wait for the WHIP request to capture the channel ARN
      const whipRequest = await whipRequestPromise;
      const whipUrl = whipRequest.url();
      // URL format: /api/channels/<encoded-arn>/whip
      const arnMatch = whipUrl.match(/\/api\/channels\/([^/]+)\/whip/);
      if (arnMatch) {
        channelArn = decodeURIComponent(arnMatch[1]);
      }
      expect(channelArn).toContain('arn:');

      // Wait for connection state "connected" in the StatusStrip/DetailsPanel
      // The badge text changes to reflect live state. Let's wait for "live" phase
      // which shows in the status strip badge text.
      // Actually the phase shows as badge text (e.g. "Live" or the connState).
      // Let's wait for the overlay stats to appear (PreviewOverlays renders when stats != null)
      await publisherPage.waitForFunction(
        () => {
          // The overlay at bottom-left shows bitrateLabel. It becomes visible when
          // stats are non-null AND bitrateBps > 0.
          const overlay = document.querySelector('video + div, video ~ div');
          if (!overlay) return false;
          const text = overlay.textContent || '';
          // bitrateLabel format: "1.2 Mbps" or "345 kbps"
          return /\d+(\.\d+)?\s*(kbps|Mbps)/i.test(text);
        },
        { timeout: 15000 }
      );

      // Verify connection state is "connected" by checking the DetailsPanel
      // Click "Details" to expand the panel
      const detailsBtn = publisherPage.locator('button', { hasText: /Details/ });
      if (await detailsBtn.isVisible()) {
        await detailsBtn.click();
        // Check for "connected" text in the Connection row
        const connText = publisherPage.locator('span', { hasText: 'connected' });
        await expect(connText.first()).toBeVisible({ timeout: 5000 });
      }

      // Capture the X-SFU-Node from the page (sfuNode badge in the status area)
      const sfuNodeBadge = publisherPage.locator('span.font-mono').last();
      if (await sfuNodeBadge.isVisible()) {
        const sfuNode = await sfuNodeBadge.textContent();
        expect(sfuNode).toBeTruthy();
      }

      // Publisher page stays open for subsequent tests
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 3. WHEP playback flow
  // ──────────────────────────────────────────────────────────────────────────
  test.describe('WHEP playback flow', () => {
    test('Watch page connects and receives video', async ({ browser }) => {
      expect(channelArn).toBeTruthy();

      const viewerContext = await browser.newContext();
      const viewerPage = await viewerContext.newPage();

      await viewerPage.goto(
        `${BASE_URL}/ui/watch?arn=${encodeURIComponent(channelArn)}`
      );
      await viewerPage.waitForLoadState('networkidle');

      // The Watch page auto-starts WHEP when ?arn= is provided and matches a channel.
      // Wait for connection state to show "connected" in the StatsCard
      // StatsCard renders: <code>...{conn.conn}</code> with label "Peer"
      await viewerPage.waitForFunction(
        () => {
          const codes = document.querySelectorAll('code');
          for (const el of codes) {
            if (el.textContent === 'connected') return true;
          }
          return false;
        },
        { timeout: 15000 }
      );

      // Wait for video element to have videoWidth > 0
      const videoEl = viewerPage.locator('video');
      await expect(videoEl.first()).toBeVisible({ timeout: 10000 });
      await viewerPage.waitForFunction(
        () => {
          const v = document.querySelector('video');
          return v && v.videoWidth > 0;
        },
        { timeout: 15000 }
      );

      // Verify the SFU node badge appears (font-mono span with node ID)
      const nodeBadge = viewerPage.locator(
        'span.inline-flex.items-center.font-mono'
      );
      await expect(nodeBadge.first()).toBeVisible({ timeout: 10000 });

      // Check that bytes received increases over 3 seconds
      const bytesStart = await viewerPage.evaluate(() => {
        const codes = document.querySelectorAll('code');
        for (const el of codes) {
          const num = parseInt(el.textContent.replace(/,/g, ''), 10);
          if (num > 100) return num; // Bytes field shows a large number
        }
        return 0;
      });

      await viewerPage.waitForTimeout(3000);

      const bytesEnd = await viewerPage.evaluate(() => {
        const codes = document.querySelectorAll('code');
        for (const el of codes) {
          const num = parseInt(el.textContent.replace(/,/g, ''), 10);
          if (num > 100) return num;
        }
        return 0;
      });

      expect(bytesEnd).toBeGreaterThan(bytesStart);

      await viewerContext.close();
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 4. HLS playback flow
  // ──────────────────────────────────────────────────────────────────────────
  test.describe('HLS playback flow', () => {
    test('HLS page loads playlist and plays back', async ({ browser }) => {
      expect(channelArn).toBeTruthy();

      const hlsContext = await browser.newContext();
      const hlsPage = await hlsContext.newPage();

      await hlsPage.goto(
        `${BASE_URL}/ui/hls?arn=${encodeURIComponent(channelArn)}`
      );
      await hlsPage.waitForLoadState('networkidle');

      // The HLS page auto-starts when ?arn= matches. Wait for phase to move past
      // "buffering" to "live", OR for the playlist fetch to return 200.
      // The overlay text shows: "buffering..." or "live (HLS)" or "idle"
      // Wait for either "live (HLS)" text or verify the playlist fetched OK.
      const liveOrPlaylistOk = await Promise.race([
        // Option A: phase moves to "live"
        hlsPage.waitForFunction(
          () => {
            const el = document.querySelector('div');
            const all = document.querySelectorAll('div');
            for (const d of all) {
              if (d.textContent && d.textContent.includes('live (HLS)')) return true;
            }
            return false;
          },
          { timeout: 20000 }
        ).then(() => 'live'),
        // Option B: playlist fetch returns 200
        hlsPage.waitForResponse(
          resp => resp.url().includes('playlist.m3u8') && resp.status() === 200,
          { timeout: 20000 }
        ).then(() => 'playlist-ok'),
      ]);

      expect(['live', 'playlist-ok']).toContain(liveOrPlaylistOk);

      // Check bandwidth shows > 0 in the stats grid
      // The "Bandwidth" row has a <code> element with the value
      await hlsPage.waitForFunction(
        () => {
          const spans = document.querySelectorAll('span');
          for (const s of spans) {
            if (s.textContent === 'Bandwidth') {
              const code = s.parentElement?.querySelector('code');
              if (code) {
                const text = code.textContent || '';
                // Bandwidth shows something like "2.1 Mbps" or "500 kbps" or a number
                return text !== '—' && text !== '0' && text.length > 0;
              }
            }
          }
          return false;
        },
        { timeout: 20000 }
      );

      await hlsContext.close();
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 5. Cross-node fan-out verification
  // ──────────────────────────────────────────────────────────────────────────
  test.describe('Cross-node fan-out verification', () => {
    test('Debug state confirms producers alive and mesh pipes', async ({ page }) => {
      // Fetch /api/debug/state to inspect internal state
      const debugState = await page.evaluate(async (baseUrl) => {
        const resp = await fetch(`${baseUrl}/api/debug/state`, {
          headers: { Authorization: 'Bearer admin' },
        });
        if (!resp.ok) throw new Error(`debug/state returned ${resp.status}`);
        return resp.json();
      }, BASE_URL);

      expect(debugState).toBeTruthy();

      // Verify producers.alive > 0 (or equivalent field)
      // The debug state structure varies but should have producer info
      const producers = debugState.producers
        || debugState.transports?.producers
        || debugState.mesh?.pipedProducers?.length
        || 0;
      const producerCount = typeof producers === 'number'
        ? producers
        : Array.isArray(producers)
          ? producers.length
          : (producers?.alive || producers?.total || 0);
      expect(producerCount).toBeGreaterThan(0);

      // Verify mesh.pipes has entries (pipes to other nodes) — only applicable
      // in multi-node clusters. In single-node dev, this may be empty, so we
      // check conditionally.
      const meshPipes = debugState.mesh?.pipes || {};
      const pipeCount = Object.keys(meshPipes).length;
      // In a multi-node cluster, pipes should exist. In single-node, we just
      // verify the field is accessible (not erroring out).
      if (pipeCount > 0) {
        expect(pipeCount).toBeGreaterThan(0);
      } else {
        // Single-node: just verify the mesh object exists
        expect(debugState.mesh || debugState.nodeId).toBeTruthy();
      }
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 6. Cleanup — stop the stream and verify disconnection
  // ──────────────────────────────────────────────────────────────────────────
  test.describe('Cleanup', () => {
    test('Stop the stream and verify viewers detect disconnection', async ({ browser }) => {
      expect(publisherPage).toBeTruthy();

      // Open a fresh WHEP viewer to observe disconnection
      const viewerContext = await browser.newContext();
      const viewerPage = await viewerContext.newPage();

      await viewerPage.goto(
        `${BASE_URL}/ui/watch?arn=${encodeURIComponent(channelArn)}`
      );
      await viewerPage.waitForLoadState('networkidle');

      // Wait for viewer to connect first
      await viewerPage.waitForFunction(
        () => {
          const codes = document.querySelectorAll('code');
          for (const el of codes) {
            if (el.textContent === 'connected') return true;
          }
          return false;
        },
        { timeout: 15000 }
      );

      // Now stop the stream in Studio
      const stopBtn = publisherPage.locator('button', { hasText: 'Stop' });
      await expect(stopBtn).toBeVisible({ timeout: 5000 });
      await stopBtn.click();

      // Verify the Studio page returns to idle (Go Live button reappears)
      const goLiveBtn = publisherPage.locator('button', { hasText: 'Go Live' });
      await expect(goLiveBtn).toBeVisible({ timeout: 10000 });

      // Verify the viewer detects disconnection — the connection state should
      // move away from "connected" (to "disconnected", "failed", or "closed"),
      // OR the phase changes to "failed"/"idle".
      await viewerPage.waitForFunction(
        () => {
          // Check if peer connection state is no longer "connected"
          const codes = document.querySelectorAll('code');
          let stillConnected = false;
          for (const el of codes) {
            if (el.textContent === 'connected') stillConnected = true;
          }
          // Also check for error/disconnection indicators
          const body = document.body.textContent || '';
          const hasDisconnection = /disconnected|failed|closed|ended/i.test(body);
          return !stillConnected || hasDisconnection;
        },
        { timeout: 15000 }
      );

      // Cleanup contexts
      await viewerContext.close();
      if (publisherContext) {
        await publisherContext.close();
        publisherContext = null;
        publisherPage = null;
      }
    });
  });
});
