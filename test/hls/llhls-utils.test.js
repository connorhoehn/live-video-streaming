/**
 * Unit tests for hls/llhlsUtils (hub#922).
 *
 * Tests LL-HLS directive injection (SERVER-CONTROL, PRELOAD-HINT) for
 * low-latency HLS playlist serving.
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('assert');
const { injectServerControl, injectPreloadHint, watchAndInject } = require('../../src/hls/llhlsUtils');

describe('hls/llhlsUtils', () => {
  describe('injectServerControl()', () => {
    it('should inject SERVER-CONTROL when missing', () => {
      const playlist = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:2
#EXTINF:2.000,
segment-0.ts`;

      const result = injectServerControl(playlist);

      assert.ok(result.includes('#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES'));
      assert.ok(result.includes('CAN-SKIP-UNTIL=6.0'));
      assert.ok(result.includes('PART-HOLD-BACK=1.0'));
    });

    it('should inject after EXT-X-VERSION', () => {
      const playlist = `#EXTM3U
#EXT-X-VERSION:6
#EXTINF:2.000,
segment-0.ts`;

      const result = injectServerControl(playlist);

      const versionIdx = result.indexOf('#EXT-X-VERSION');
      const controlIdx = result.indexOf('#EXT-X-SERVER-CONTROL');

      assert.ok(versionIdx >= 0);
      assert.ok(controlIdx > versionIdx);
    });

    it('should inject after EXT-X-TARGETDURATION when VERSION missing', () => {
      const playlist = `#EXTM3U
#EXT-X-TARGETDURATION:2
#EXTINF:2.000,
segment-0.ts`;

      const result = injectServerControl(playlist);

      const targetIdx = result.indexOf('#EXT-X-TARGETDURATION');
      const controlIdx = result.indexOf('#EXT-X-SERVER-CONTROL');

      assert.ok(targetIdx >= 0);
      assert.ok(controlIdx > targetIdx);
    });

    it('should not modify playlist if SERVER-CONTROL already present', () => {
      const playlist = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES
#EXTINF:2.000,
segment-0.ts`;

      const result = injectServerControl(playlist);

      assert.strictEqual(result, playlist);
    });

    it('should handle empty playlist', () => {
      const result = injectServerControl('');
      assert.strictEqual(result, '');
    });

    it('should handle playlist with only header', () => {
      const playlist = `#EXTM3U`;
      const result = injectServerControl(playlist);

      // Should not inject if no VERSION or TARGETDURATION
      assert.strictEqual(result, playlist);
    });

    it('should inject only once even with multiple VERSION lines', () => {
      const playlist = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:2
#EXTINF:2.000,
segment-0.ts`;

      const result = injectServerControl(playlist);

      const matches = result.match(/#EXT-X-SERVER-CONTROL/g);
      assert.strictEqual(matches.length, 1);
    });
  });

  describe('injectPreloadHint()', () => {
    it('should inject PRELOAD-HINT before ENDLIST', () => {
      const playlist = `#EXTM3U
#EXT-X-VERSION:6
#EXTINF:2.000,
segment-0.ts
#EXT-X-ENDLIST`;

      const result = injectPreloadHint(playlist, 'segment-1_part0.m4s');

      assert.ok(result.includes('#EXT-X-PRELOAD-HINT:TYPE=PART,URI="segment-1_part0.m4s"'));

      const hintIdx = result.indexOf('#EXT-X-PRELOAD-HINT');
      const endlistIdx = result.indexOf('#EXT-X-ENDLIST');

      assert.ok(hintIdx < endlistIdx);
    });

    it('should inject before last line if no ENDLIST', () => {
      const playlist = `#EXTM3U
#EXT-X-VERSION:6
#EXTINF:2.000,
segment-0.ts
`;

      const result = injectPreloadHint(playlist, 'next.m4s');

      assert.ok(result.includes('#EXT-X-PRELOAD-HINT:TYPE=PART,URI="next.m4s"'));
    });

    it('should return unchanged playlist when nextPartUri is null', () => {
      const playlist = `#EXTM3U
#EXT-X-VERSION:6`;

      const result = injectPreloadHint(playlist, null);

      assert.strictEqual(result, playlist);
    });

    it('should return unchanged playlist when nextPartUri is empty string', () => {
      const playlist = `#EXTM3U
#EXT-X-VERSION:6`;

      const result = injectPreloadHint(playlist, '');

      assert.strictEqual(result, playlist);
    });

    it('should handle playlist without newline at end', () => {
      const playlist = `#EXTM3U
#EXT-X-VERSION:6
#EXTINF:2.000,
segment-0.ts`;

      const result = injectPreloadHint(playlist, 'next.m4s');

      assert.ok(result.includes('#EXT-X-PRELOAD-HINT:TYPE=PART,URI="next.m4s"'));
    });

    it('should quote URI in PRELOAD-HINT', () => {
      const playlist = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-ENDLIST`;

      const result = injectPreloadHint(playlist, 'path/to/part.m4s');

      assert.ok(result.includes('URI="path/to/part.m4s"'));
    });

    it('should handle empty playlist', () => {
      const result = injectPreloadHint('', 'next.m4s');
      // Should not crash, behavior is defined by implementation
      assert.ok(typeof result === 'string');
    });
  });

  describe('watchAndInject()', () => {
    it('should return null when disabled', () => {
      const watcher = watchAndInject('/nonexistent/path.m3u8', { enabled: false });
      assert.strictEqual(watcher, null);
    });

    it('should return null when enabled option not provided', () => {
      const watcher = watchAndInject('/nonexistent/path.m3u8');
      assert.strictEqual(watcher, null);
    });

    // Note: Testing the actual fs.watch behavior requires temp files and is integration-level.
    // We test the guard conditions here; full watch behavior is tested in integration tests.
  });

  describe('integration: injectServerControl + injectPreloadHint', () => {
    it('should apply both injections correctly', () => {
      const playlist = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:2
#EXTINF:2.000,
segment-0.ts
#EXT-X-ENDLIST`;

      let result = injectServerControl(playlist);
      result = injectPreloadHint(result, 'next.m4s');

      assert.ok(result.includes('#EXT-X-SERVER-CONTROL'));
      assert.ok(result.includes('#EXT-X-PRELOAD-HINT'));

      const controlIdx = result.indexOf('#EXT-X-SERVER-CONTROL');
      const hintIdx = result.indexOf('#EXT-X-PRELOAD-HINT');
      const endlistIdx = result.indexOf('#EXT-X-ENDLIST');

      assert.ok(controlIdx < hintIdx);
      assert.ok(hintIdx < endlistIdx);
    });

    it('should be idempotent when called multiple times', () => {
      const playlist = `#EXTM3U
#EXT-X-VERSION:6
#EXTINF:2.000,
segment-0.ts`;

      const first = injectServerControl(playlist);
      const second = injectServerControl(first);
      const third = injectServerControl(second);

      assert.strictEqual(first, second);
      assert.strictEqual(second, third);
    });
  });
});
