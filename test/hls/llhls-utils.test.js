/**
 * Unit tests for llhlsUtils (LL-HLS playlist injection)
 * Refs hub#893
 */

'use strict';

const { strict: assert } = require('assert');
const { injectServerControl, injectPreloadHint, watchAndInject } = require('../../src/hls/llhlsUtils');

describe('llhlsUtils', () => {
  describe('injectServerControl', () => {
    it('should inject SERVER-CONTROL after EXT-X-VERSION', () => {
      const input = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:6
#EXTINF:6.0
segment0.ts`;

      const result = injectServerControl(input);

      assert.ok(result.includes('#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,CAN-SKIP-UNTIL=6.0,PART-HOLD-BACK=1.0'));
      const lines = result.split('\n');
      const versionIdx = lines.findIndex(l => l.startsWith('#EXT-X-VERSION'));
      const controlIdx = lines.findIndex(l => l.startsWith('#EXT-X-SERVER-CONTROL'));
      assert.ok(controlIdx === versionIdx + 1, 'SERVER-CONTROL should be right after VERSION');
    });

    it('should inject SERVER-CONTROL after EXT-X-TARGETDURATION when VERSION missing', () => {
      const input = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXTINF:6.0
segment0.ts`;

      const result = injectServerControl(input);

      assert.ok(result.includes('#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,CAN-SKIP-UNTIL=6.0,PART-HOLD-BACK=1.0'));
      const lines = result.split('\n');
      const targetDurationIdx = lines.findIndex(l => l.startsWith('#EXT-X-TARGETDURATION'));
      const controlIdx = lines.findIndex(l => l.startsWith('#EXT-X-SERVER-CONTROL'));
      assert.ok(controlIdx === targetDurationIdx + 1, 'SERVER-CONTROL should be after TARGETDURATION');
    });

    it('should return unmodified playlist when SERVER-CONTROL already present', () => {
      const input = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,CAN-SKIP-UNTIL=6.0,PART-HOLD-BACK=1.0
#EXT-X-TARGETDURATION:6
#EXTINF:6.0
segment0.ts`;

      const result = injectServerControl(input);

      assert.strictEqual(result, input);
    });

    it('should handle empty playlist', () => {
      const input = '';
      const result = injectServerControl(input);
      assert.strictEqual(result, '');
    });

    it('should handle playlist with only #EXTM3U', () => {
      const input = '#EXTM3U';
      const result = injectServerControl(input);
      // Should not inject if no VERSION or TARGETDURATION
      assert.strictEqual(result, input);
    });

    it('should inject only once even with multiple VERSION lines', () => {
      const input = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:7`;

      const result = injectServerControl(input);

      const matches = (result.match(/#EXT-X-SERVER-CONTROL/g) || []).length;
      assert.strictEqual(matches, 1, 'should inject SERVER-CONTROL only once');
    });
  });

  describe('injectPreloadHint', () => {
    it('should inject PRELOAD-HINT before EXT-X-ENDLIST', () => {
      const input = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:6
#EXTINF:6.0
segment0.ts
#EXT-X-ENDLIST`;

      const result = injectPreloadHint(input, 'segment1-part0.m4s');

      assert.ok(result.includes('#EXT-X-PRELOAD-HINT:TYPE=PART,URI="segment1-part0.m4s"'));
      const lines = result.split('\n');
      const endlistIdx = lines.findIndex(l => l.startsWith('#EXT-X-ENDLIST'));
      const hintIdx = lines.findIndex(l => l.startsWith('#EXT-X-PRELOAD-HINT'));
      assert.ok(hintIdx < endlistIdx, 'PRELOAD-HINT should be before ENDLIST');
    });

    it('should inject PRELOAD-HINT before EOF when ENDLIST missing', () => {
      const input = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:6
#EXTINF:6.0
segment0.ts`;

      const result = injectPreloadHint(input, 'segment1-part0.m4s');

      assert.ok(result.includes('#EXT-X-PRELOAD-HINT:TYPE=PART,URI="segment1-part0.m4s"'));
      const lines = result.split('\n');
      const hintIdx = lines.findIndex(l => l.startsWith('#EXT-X-PRELOAD-HINT'));
      assert.ok(hintIdx === lines.length - 2, 'PRELOAD-HINT should be second-to-last line');
    });

    it('should return unmodified when nextPartUri is null', () => {
      const input = `#EXTM3U
#EXT-X-VERSION:6
#EXTINF:6.0
segment0.ts`;

      const result = injectPreloadHint(input, null);

      assert.strictEqual(result, input);
    });

    it('should return unmodified when nextPartUri is undefined', () => {
      const input = `#EXTM3U
#EXT-X-VERSION:6
#EXTINF:6.0
segment0.ts`;

      const result = injectPreloadHint(input, undefined);

      assert.strictEqual(result, input);
    });

    it('should return unmodified when nextPartUri is empty string', () => {
      const input = `#EXTM3U
#EXT-X-VERSION:6
#EXTINF:6.0
segment0.ts`;

      const result = injectPreloadHint(input, '');

      assert.strictEqual(result, input);
    });

    it('should handle empty playlist', () => {
      const input = '';
      const result = injectPreloadHint(input, 'part0.m4s');
      // Empty playlist, can't inject meaningfully
      assert.ok(result.includes('#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part0.m4s"'));
    });
  });

  describe('watchAndInject', () => {
    let originalFsWatch;
    let originalReadFileSync;
    let originalWriteFileSync;
    let watchCallback;
    let readFileContents;
    let writeFileCalls;

    beforeEach(() => {
      const fs = require('fs');
      originalFsWatch = fs.watch;
      originalReadFileSync = fs.readFileSync;
      originalWriteFileSync = fs.writeFileSync;

      watchCallback = null;
      readFileContents = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:6`;
      writeFileCalls = [];

      fs.watch = (path, options, callback) => {
        watchCallback = callback;
        return {
          close: () => {}
        };
      };

      fs.readFileSync = (path, encoding) => {
        return readFileContents;
      };

      fs.writeFileSync = (path, data, encoding) => {
        writeFileCalls.push({ path, data, encoding });
      };
    });

    afterEach(() => {
      const fs = require('fs');
      if (originalFsWatch) fs.watch = originalFsWatch;
      if (originalReadFileSync) fs.readFileSync = originalReadFileSync;
      if (originalWriteFileSync) fs.writeFileSync = originalWriteFileSync;
    });

    it('should return null when options.enabled is false', () => {
      const watcher = watchAndInject('/path/to/playlist.m3u8', { enabled: false });
      assert.strictEqual(watcher, null);
    });

    it('should return null when options.enabled is undefined', () => {
      const watcher = watchAndInject('/path/to/playlist.m3u8', {});
      assert.strictEqual(watcher, null);
    });

    it('should create fs.watch when enabled', () => {
      const watcher = watchAndInject('/path/to/playlist.m3u8', { enabled: true });
      assert.ok(watcher !== null);
      assert.ok(watchCallback !== null, 'watch callback should be registered');
    });

    it('should inject SERVER-CONTROL on file change event', () => {
      watchAndInject('/path/to/playlist.m3u8', { enabled: true });

      // Trigger change event
      watchCallback('change');

      assert.equal(writeFileCalls.length, 1, 'writeFileSync should be called once');
      assert.ok(writeFileCalls[0].data.includes('#EXT-X-SERVER-CONTROL'));
    });

    it('should not write file if SERVER-CONTROL already present', () => {
      readFileContents = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,CAN-SKIP-UNTIL=6.0,PART-HOLD-BACK=1.0
#EXT-X-TARGETDURATION:6`;

      watchAndInject('/path/to/playlist.m3u8', { enabled: true });

      watchCallback('change');

      assert.equal(writeFileCalls.length, 0, 'writeFileSync should not be called when directive present');
    });

    it('should ignore non-change events', () => {
      watchAndInject('/path/to/playlist.m3u8', { enabled: true });

      watchCallback('rename');

      assert.equal(writeFileCalls.length, 0, 'should not process rename events');
    });

    it('should handle readFileSync errors gracefully', () => {
      const fs = require('fs');
      fs.readFileSync = () => {
        throw new Error('ENOENT');
      };

      watchAndInject('/path/to/playlist.m3u8', { enabled: true });

      // Should not throw
      watchCallback('change');

      assert.equal(writeFileCalls.length, 0, 'should not write when read fails');
    });

    it('should handle writeFileSync errors gracefully', () => {
      const fs = require('fs');
      fs.writeFileSync = () => {
        throw new Error('EACCES');
      };

      watchAndInject('/path/to/playlist.m3u8', { enabled: true });

      // Should not throw
      assert.doesNotThrow(() => {
        watchCallback('change');
      });
    });
  });
});
