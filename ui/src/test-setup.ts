// Test setup: mock browser APIs not available in happy-dom

import { vi } from 'vitest';

// Mock navigator.clipboard
Object.defineProperty(navigator, 'clipboard', {
  value: { writeText: vi.fn(() => Promise.resolve()) },
  writable: true,
});

// Mock HTMLVideoElement methods not available in happy-dom
HTMLVideoElement.prototype.play = vi.fn(() => Promise.resolve());
HTMLVideoElement.prototype.pause = vi.fn();
HTMLVideoElement.prototype.load = vi.fn();

HTMLVideoElement.prototype.canPlayType = vi.fn((type: string) => {
  if (type === 'application/vnd.apple.mpegurl') return 'maybe';
  return '';
});
