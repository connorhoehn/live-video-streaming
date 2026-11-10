/**
 * Unit tests for DvrPlaylist DVR window synthesis (hub#557).
 *
 * Tests the VOD-style HLS playlist builder that synthesizes m3u8 from
 * past recordings overlapping a [from, to] time window.
 */

'use strict';

const assert = require('assert');
const { describe, it, beforeEach, afterEach } = require('node:test');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { synthesize, arnSafe } = require('../../src/dvr/DvrPlaylist');

describe('DvrPlaylist', () => {
  describe('arnSafe', () => {
    it('should sanitize ARN with colons and slashes', () => {
      assert.strictEqual(arnSafe('arn:aws:ivs:us-west-2:123/channel'), 'arn_aws_ivs_us-west-2_123_channel');
    });

    it('should preserve alphanumeric, dots, underscores, hyphens', () => {
      assert.strictEqual(arnSafe('test-123_abc.def'), 'test-123_abc.def');
    });

    it('should replace special characters with underscores', () => {
      assert.strictEqual(arnSafe('hello@world#test'), 'hello_world_test');
    });
  });

  describe('synthesize', () => {
    let tmpDir;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dvr-test-'));
    });

    afterEach(() => {
      // Clean up temp directory
      if (tmpDir && fs.existsSync(tmpDir)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    function makeMockRedis(recordings) {
      return {
        connected: true,
        client: {
          async lRange(key, start, end) {
            return recordings.map(r => JSON.stringify(r));
          }
        }
      };
    }

    function makeMockChannelStore(recordings) {
      return {
        redis: makeMockRedis(recordings)
      };
    }

    function createTestFile(filePath, mtimeMs) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, 'fake-video-data');
      // Set mtime
      const atime = new Date(mtimeMs);
      const mtime = new Date(mtimeMs);
      fs.utimesSync(filePath, atime, mtime);
    }

    it('should synthesize playlist from single recording', async () => {
      const arn = 'arn:test:channel-1';
      const recordingPath = path.join(tmpDir, 'rec1.mp4');
      createTestFile(recordingPath, Date.now() - 60000);

      const recordings = [{
        path: recordingPath,
        startedAt: new Date(Date.now() - 60000).toISOString(),
        endedAt: new Date(Date.now()).toISOString()
      }];

      const channelStore = makeMockChannelStore(recordings);
      const result = await synthesize({
        arn,
        fromIso: new Date(Date.now() - 120000).toISOString(),
        toIso: new Date(Date.now()).toISOString(),
        channelStore,
        recordingDir: tmpDir
      });

      assert(result.body.includes('#EXTM3U'));
      assert(result.body.includes('#EXT-X-PLAYLIST-TYPE:VOD'));
      assert(result.body.includes('#EXT-X-ENDLIST'));
      assert(result.body.includes('segments/0'));
      assert.strictEqual(result.segments.length, 1);
      assert.strictEqual(result.segments[0].path, recordingPath);
    });

    it('should order multiple recordings by startedAt', async () => {
      const arn = 'arn:test:channel-2';
      const rec1Path = path.join(tmpDir, 'rec1.mp4');
      const rec2Path = path.join(tmpDir, 'rec2.mp4');
      const rec3Path = path.join(tmpDir, 'rec3.mp4');

      const now = Date.now();
      createTestFile(rec1Path, now - 180000);
      createTestFile(rec2Path, now - 120000);
      createTestFile(rec3Path, now - 60000);

      const recordings = [
        {
          path: rec2Path,
          startedAt: new Date(now - 120000).toISOString(),
          endedAt: new Date(now - 60000).toISOString()
        },
        {
          path: rec1Path,
          startedAt: new Date(now - 180000).toISOString(),
          endedAt: new Date(now - 120000).toISOString()
        },
        {
          path: rec3Path,
          startedAt: new Date(now - 60000).toISOString(),
          endedAt: new Date(now).toISOString()
        }
      ];

      const channelStore = makeMockChannelStore(recordings);
      const result = await synthesize({
        arn,
        fromIso: new Date(now - 200000).toISOString(),
        toIso: new Date(now).toISOString(),
        channelStore,
        recordingDir: tmpDir
      });

      assert.strictEqual(result.segments.length, 3);
      // Should be ordered by startedAt (oldest first)
      assert.strictEqual(result.segments[0].path, rec1Path);
      assert.strictEqual(result.segments[1].path, rec2Path);
      assert.strictEqual(result.segments[2].path, rec3Path);
    });

    it('should handle ongoing recording without endedAt', async () => {
      const arn = 'arn:test:channel-3';
      const recordingPath = path.join(tmpDir, 'ongoing.mp4');
      const startedAt = Date.now() - 60000;
      createTestFile(recordingPath, startedAt);

      const recordings = [{
        path: recordingPath,
        startedAt: new Date(startedAt).toISOString(),
        endedAt: null // ongoing
      }];

      const channelStore = makeMockChannelStore(recordings);
      const result = await synthesize({
        arn,
        fromIso: new Date(Date.now() - 120000).toISOString(),
        toIso: new Date(Date.now()).toISOString(),
        channelStore,
        recordingDir: tmpDir
      });

      assert.strictEqual(result.segments.length, 1);
      // Duration should be calculated from startedAt to toIso (current time)
      assert(result.segments[0].durationSec >= 60);
    });

    it('should throw BAD_RANGE when from > to', async () => {
      const arn = 'arn:test:channel-4';
      const channelStore = makeMockChannelStore([]);

      await assert.rejects(
        async () => {
          await synthesize({
            arn,
            fromIso: new Date(Date.now()).toISOString(),
            toIso: new Date(Date.now() - 60000).toISOString(),
            channelStore,
            recordingDir: tmpDir
          });
        },
        (err) => {
          assert.strictEqual(err.code, 'BAD_RANGE');
          assert(err.message.includes('from must be <= to'));
          return true;
        }
      );
    });

    it('should throw NO_SEGMENTS when no recordings overlap window', async () => {
      const arn = 'arn:test:channel-5';
      const recordingPath = path.join(tmpDir, 'old.mp4');
      createTestFile(recordingPath, Date.now() - 300000);

      const recordings = [{
        path: recordingPath,
        startedAt: new Date(Date.now() - 300000).toISOString(),
        endedAt: new Date(Date.now() - 240000).toISOString()
      }];

      const channelStore = makeMockChannelStore(recordings);

      await assert.rejects(
        async () => {
          await synthesize({
            arn,
            fromIso: new Date(Date.now() - 60000).toISOString(),
            toIso: new Date(Date.now()).toISOString(),
            channelStore,
            recordingDir: tmpDir
          });
        },
        (err) => {
          assert.strictEqual(err.code, 'NO_SEGMENTS');
          assert(err.message.includes('no recordings overlap'));
          return true;
        }
      );
    });

    it('should discover in-flight mp4 files not in Redis', async () => {
      const arn = 'arn:test:channel-6';
      const arnDir = path.join(tmpDir, arnSafe(arn));
      const inFlightPath = path.join(arnDir, 'recording_001.mp4');
      const now = Date.now();
      createTestFile(inFlightPath, now - 30000);

      const channelStore = makeMockChannelStore([]);

      const result = await synthesize({
        arn,
        fromIso: new Date(now - 60000).toISOString(),
        toIso: new Date(now).toISOString(),
        channelStore,
        recordingDir: tmpDir
      });

      assert.strictEqual(result.segments.length, 1);
      assert.strictEqual(result.segments[0].path, inFlightPath);
      // Discovered files get default 10s duration
      assert.strictEqual(result.segments[0].durationSec, 10);
    });

    it('should skip zero-byte files', async () => {
      const arn = 'arn:test:channel-7';
      const validPath = path.join(tmpDir, 'valid.mp4');
      const emptyPath = path.join(tmpDir, 'empty.mp4');

      const now = Date.now();
      createTestFile(validPath, now - 60000);
      fs.mkdirSync(path.dirname(emptyPath), { recursive: true });
      fs.writeFileSync(emptyPath, ''); // zero bytes

      const recordings = [
        {
          path: validPath,
          startedAt: new Date(now - 60000).toISOString(),
          endedAt: new Date(now).toISOString()
        },
        {
          path: emptyPath,
          startedAt: new Date(now - 60000).toISOString(),
          endedAt: new Date(now).toISOString()
        }
      ];

      const channelStore = makeMockChannelStore(recordings);
      const result = await synthesize({
        arn,
        fromIso: new Date(now - 120000).toISOString(),
        toIso: new Date(now).toISOString(),
        channelStore,
        recordingDir: tmpDir
      });

      // Only the valid file should be included
      assert.strictEqual(result.segments.length, 1);
      assert.strictEqual(result.segments[0].path, validPath);
    });

    it('should handle missing Redis connection gracefully', async () => {
      const arn = 'arn:test:channel-8';
      const arnDir = path.join(tmpDir, arnSafe(arn));
      const filePath = path.join(arnDir, 'recording_001.mp4');
      const now = Date.now();
      createTestFile(filePath, now - 30000);

      const channelStore = {
        redis: {
          connected: false
        }
      };

      // Should still find discovered files
      const result = await synthesize({
        arn,
        fromIso: new Date(now - 60000).toISOString(),
        toIso: new Date(now).toISOString(),
        channelStore,
        recordingDir: tmpDir
      });

      assert.strictEqual(result.segments.length, 1);
    });

    it('should use default time window when ISO strings are null', async () => {
      const arn = 'arn:test:channel-9';
      const recordingPath = path.join(tmpDir, 'recent.mp4');
      const now = Date.now();
      createTestFile(recordingPath, now - 30000);

      const recordings = [{
        path: recordingPath,
        startedAt: new Date(now - 30000).toISOString(),
        endedAt: new Date(now).toISOString()
      }];

      const channelStore = makeMockChannelStore(recordings);

      // fromIso null defaults to now - 1 hour
      const result = await synthesize({
        arn,
        fromIso: null,
        toIso: null,
        channelStore,
        recordingDir: tmpDir
      });

      assert.strictEqual(result.segments.length, 1);
    });

    it('should discover m4s segment files (Phase F4)', async () => {
      const arn = 'arn:test:channel-10';
      const arnDir = path.join(tmpDir, arnSafe(arn));
      const recDir = path.join(arnDir, 'rec123');
      const seg1 = path.join(recDir, 'segment_001.m4s');
      const seg2 = path.join(recDir, 'segment_002.m4s');

      const now = Date.now();
      createTestFile(seg1, now - 40000);
      createTestFile(seg2, now - 30000);

      const channelStore = makeMockChannelStore([]);

      const result = await synthesize({
        arn,
        fromIso: new Date(now - 60000).toISOString(),
        toIso: new Date(now).toISOString(),
        channelStore,
        recordingDir: tmpDir
      });

      assert.strictEqual(result.segments.length, 2);
      assert.strictEqual(result.segments[0].path, seg1);
      assert.strictEqual(result.segments[1].path, seg2);
    });

    // An arn of '.' or '..' survives arnSafe() and would make the channel
    // directory the recording root itself or its parent, exposing every
    // channel's (or unrelated) .mp4 files through /dvr/segments/:idx.
    for (const arn of ['.', '..']) {
      it(`refuses an arn of '${arn}' instead of walking outside the channel directory`, async () => {
        const recRoot = path.join(tmpDir, 'recordings');
        const now = Date.now();
        createTestFile(path.join(tmpDir, 'outside.mp4'), now - 30000);
        createTestFile(path.join(recRoot, 'other-channel', 'r1', 'recording_001.mp4'), now - 30000);

        await assert.rejects(
          synthesize({
            arn,
            fromIso: new Date(now - 60000).toISOString(),
            toIso: new Date(now).toISOString(),
            channelStore: makeMockChannelStore([]),
            recordingDir: recRoot,
          }),
          (err) => err.code === 'BAD_ARN',
        );
      });
    }

    it('channelDir maps an arn inside the root and refuses the root or its parent', () => {
      const { channelDir } = require('../../src/dvr/DvrPlaylist');
      const root = path.join(tmpDir, 'recordings');
      assert.strictEqual(channelDir(root, 'arn:a/b'), path.join(root, 'arn_a_b'));
      assert.strictEqual(channelDir(root, '.'), null);
      assert.strictEqual(channelDir(root, '..'), null);
      assert.strictEqual(channelDir(root, ''), null);
    });
  });
});
