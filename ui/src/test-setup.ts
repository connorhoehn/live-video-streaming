// Test setup: mock browser APIs not available in happy-dom

import { vi } from 'vitest';

// Mock navigator.clipboard
Object.defineProperty(navigator, 'clipboard', {
  value: {
    writeText: vi.fn(() => Promise.resolve()),
  },
  writable: true,
});

// Mock HTMLVideoElement methods not in happy-dom
HTMLVideoElement.prototype.play = vi.fn(() => Promise.resolve());
HTMLVideoElement.prototype.pause = vi.fn();
HTMLVideoElement.prototype.load = vi.fn();

// Mock getVideoPlaybackQuality (used by useHls stats)
HTMLVideoElement.prototype.getVideoPlaybackQuality = vi.fn(() => ({
  totalVideoFrames: 100,
  droppedVideoFrames: 0,
  corruptedVideoFrames: 0,
  creationTime: Date.now(),
}));

// Mock canPlayType for Safari HLS detection
HTMLVideoElement.prototype.canPlayType = vi.fn((type: string) => {
  if (type === 'application/vnd.apple.mpegurl') return 'maybe';
  return '';
});

// Mock hls.js
vi.mock('hls.js', () => {
  const mockHls = vi.fn() as any;
  mockHls.prototype.loadSource = vi.fn();
  mockHls.prototype.attachMedia = vi.fn();
  mockHls.prototype.destroy = vi.fn();
  mockHls.prototype.on = vi.fn();
  mockHls.prototype.latency = null;
  mockHls.prototype.bandwidthEstimate = 0;
  mockHls.prototype.currentLevel = -1;
  mockHls.prototype.levels = [];
  mockHls.isSupported = vi.fn(() => true);
  mockHls.Events = {
    MANIFEST_PARSED: 'hlsManifestParsed',
    ERROR: 'hlsError',
  };
  return { default: mockHls };
});
