/**
 * E2E test for end-to-end WebRTC flow: publish via Studio, watch in viewer tab
 *
 * Verifies:
 * 1. Studio page can publish with bitrate > 0
 * 2. Watch page connects and renders video (videoWidth > 0)
 * 3. Recording writes .ts segments to /tmp/recordings
 */

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3901';
const PUBLISH_WAIT_MS = 10000; // Wait up to 10s for publish to start
const PLAYBACK_WAIT_MS = 15000; // Wait up to 15s for video to render

test.describe('WebRTC end-to-end flow', () => {
  test('should publish via Studio and play in Watch tab with recording', async ({ browser }) => {
    // Skip in local dev - requires controlled network environment
    test.skip(!process.env.CI, 'E2E test requires CI environment with proper network setup');
    // Create two browser contexts to simulate publisher and viewer
    const publisherContext = await browser.newContext({
      permissions: ['camera', 'microphone'],
    });
    const viewerContext = await browser.newContext();

    const publisherPage = await publisherContext.newPage();
    const viewerPage = await viewerContext.newPage();

    // Mock getUserMedia to provide a fake media stream
    await publisherPage.addInitScript(() => {
      // Create a fake media stream with video and audio tracks
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 480;
      const ctx = canvas.getContext('2d');

      // Draw a test pattern
      let frame = 0;
      const drawFrame = () => {
        ctx.fillStyle = `hsl(${frame % 360}, 100%, 50%)`;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = 'white';
        ctx.font = '48px Arial';
        ctx.fillText(`Frame ${frame}`, 50, 50);
        frame++;
      };

      // Create a stream from the canvas
      const stream = canvas.captureStream(30);

      // Add a fake audio track
      const audioContext = new AudioContext();
      const oscillator = audioContext.createOscillator();
      const dest = audioContext.createMediaStreamDestination();
      oscillator.connect(dest);
      oscillator.start();
      stream.addTrack(dest.stream.getAudioTracks()[0]);

      // Start drawing frames
      setInterval(drawFrame, 33); // ~30fps

      // Override getUserMedia
      navigator.mediaDevices.getUserMedia = async () => stream;
    });

    try {
      // Step 1: Navigate to Studio and start publishing
      await publisherPage.goto(`${BASE_URL}/admin/studio.html`);

      // Wait for the page to load
      await publisherPage.waitForSelector('#btn-primary', { timeout: 5000 });

      // Select a channel from the combobox
      // First, click the channel input to open the dropdown
      const channelInput = publisherPage.locator('.combobox input');
      await channelInput.click();

      // Wait for channel list to appear and select the first channel
      await publisherPage.waitForSelector('.combobox-item', { timeout: 5000 });
      const firstChannel = publisherPage.locator('.combobox-item').first();
      await firstChannel.click();

      // Wait a moment for the selection to register
      await publisherPage.waitForTimeout(500);

      // Grant fake media stream (Playwright provides a fake camera/mic)
      await publisherPage.route('**/*', route => route.continue());

      // Click "Go Live" button (should now be enabled)
      const goLiveButton = publisherPage.locator('#btn-primary');
      await expect(goLiveButton).toBeEnabled({ timeout: 3000 });
      await goLiveButton.click();

      // Wait for stats to show bitrate > 0
      console.log('Waiting for publish to start (bitrate > 0)...');
      await publisherPage.waitForFunction(
        () => {
          const statsText = document.querySelector('#stats-text');
          if (!statsText) return false;
          const text = statsText.textContent || '';
          // Stats text format typically includes bitrate like "1.2 Mbps" or "500 kbps"
          const match = text.match(/(\d+(?:\.\d+)?)\s*(kbps|Mbps)/i);
          if (!match) return false;
          const value = parseFloat(match[1]);
          const unit = match[2].toLowerCase();
          const bitrateKbps = unit === 'mbps' ? value * 1000 : value;
          return bitrateKbps > 0;
        },
        { timeout: PUBLISH_WAIT_MS }
      );

      console.log('✓ Studio publishing with bitrate > 0');

      // Get the channel name/ARN from the combobox input value
      const channelValue = await channelInput.inputValue();

      if (!channelValue) {
        throw new Error('Could not extract channel from Studio page');
      }

      // If it's just a name (not a full ARN), construct the ARN
      let channelArn = channelValue;
      if (!channelValue.startsWith('arn:')) {
        channelArn = `arn:local:ivs:channel/${channelValue}`;
      }

      console.log(`  Channel ARN: ${channelArn}`);

      // Step 2: Open Watch tab and verify video playback
      const watchUrl = `${BASE_URL}/admin/watch.html?channel=${encodeURIComponent(channelArn)}`;
      await viewerPage.goto(watchUrl);

      await viewerPage.waitForSelector('#video', { timeout: 5000 });

      console.log('Waiting for video to render (videoWidth > 0)...');
      await viewerPage.waitForFunction(
        () => {
          const video = document.querySelector('#video');
          if (!video) return false;
          return video.videoWidth > 0 && video.videoHeight > 0;
        },
        { timeout: PLAYBACK_WAIT_MS }
      );

      const videoSize = await viewerPage.evaluate(() => {
        const video = document.querySelector('#video');
        return { width: video.videoWidth, height: video.videoHeight };
      });

      console.log(`✓ Watch tab rendering video: ${videoSize.width}x${videoSize.height}`);

      // Step 3: Verify recording files exist
      // Extract a safe filename from the channel ARN
      const arnSafe = channelArn.replace(/:/g, '_').replace(/\//g, '_');
      const recordingsBase = '/tmp/recordings';
      const channelRecordingDir = path.join(recordingsBase, arnSafe);

      // Wait a bit for recording segments to be written
      await new Promise(resolve => setTimeout(resolve, 3000));

      console.log(`Checking for recording segments in ${channelRecordingDir}...`);

      let segmentFiles = [];
      if (fs.existsSync(channelRecordingDir)) {
        const findSegments = (dir) => {
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              findSegments(fullPath);
            } else if (entry.name.endsWith('.ts')) {
              segmentFiles.push(fullPath);
            }
          }
        };
        findSegments(channelRecordingDir);
      }

      expect(segmentFiles.length).toBeGreaterThan(0);
      console.log(`✓ Recording has ${segmentFiles.length} .ts segment(s)`);

      // Clean up: stop publishing
      await publisherPage.evaluate(() => {
        const stopBtn = document.querySelector('#btn-primary');
        if (stopBtn && stopBtn.textContent.includes('Stop')) {
          stopBtn.click();
        }
      });

    } finally {
      await publisherContext.close();
      await viewerContext.close();
    }
  });
});
