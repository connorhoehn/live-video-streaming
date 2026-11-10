/**
 * Unit tests for hls/TimedMetadata (hub#921).
 *
 * Tests HLS timed metadata queue (DATERANGE injection for ad markers, cue points),
 * including enqueue, active/drain operations, retention, and DATERANGE rendering.
 */

'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('assert');
const { TimedMetadataQueue, renderDaterange, injectDateranges, DEFAULT_RETENTION_MS } = require('../../src/hls/TimedMetadata');

describe('hls/TimedMetadata', () => {
  describe('TimedMetadataQueue', () => {
    let queue;

    beforeEach(() => {
      queue = new TimedMetadataQueue();
    });

    describe('enqueue()', () => {
      it('should enqueue entry with when="now"', () => {
        const before = Date.now();
        const entry = queue.enqueue('arn:test:channel:1', { payload: 'ad-marker-1', when: 'now' });
        const after = Date.now();

        assert.ok(entry.id);
        assert.strictEqual(entry.payload, 'ad-marker-1');
        assert.ok(entry.startMs >= before && entry.startMs <= after);
      });

      it('should enqueue entry with when=undefined (defaults to now)', () => {
        const before = Date.now();
        const entry = queue.enqueue('arn:test:channel:1', { payload: 'marker' });
        const after = Date.now();

        assert.ok(entry.startMs >= before && entry.startMs <= after);
      });

      it('should enqueue entry with when=epoch-ms number', () => {
        const timestamp = 1609459200000; // 2021-01-01 00:00:00 UTC
        const entry = queue.enqueue('arn:test:channel:1', { payload: 'marker', when: timestamp });

        assert.strictEqual(entry.startMs, timestamp);
      });

      it('should enqueue entry with when=ISO8601 string', () => {
        const isoString = '2021-01-01T00:00:00.000Z';
        const expectedMs = Date.parse(isoString);
        const entry = queue.enqueue('arn:test:channel:1', { payload: 'marker', when: isoString });

        assert.strictEqual(entry.startMs, expectedMs);
      });

      it('should auto-generate ID when not provided', () => {
        const entry1 = queue.enqueue('arn:test:channel:1', { payload: 'marker-1' });
        const entry2 = queue.enqueue('arn:test:channel:1', { payload: 'marker-2' });

        assert.ok(entry1.id);
        assert.ok(entry2.id);
        assert.notStrictEqual(entry1.id, entry2.id);
        assert.match(entry1.id, /^[0-9a-f]{16}$/); // 8 random bytes, hex
      });

      it('should use explicit ID when provided', () => {
        const entry = queue.enqueue('arn:test:channel:1', { payload: 'marker', id: 'custom-id-123' });

        assert.strictEqual(entry.id, 'custom-id-123');
      });

      it('should isolate queues per channel ARN', () => {
        queue.enqueue('arn:test:channel:1', { payload: 'marker-1' });
        queue.enqueue('arn:test:channel:2', { payload: 'marker-2' });

        const active1 = queue.active('arn:test:channel:1');
        const active2 = queue.active('arn:test:channel:2');

        assert.strictEqual(active1.length, 1);
        assert.strictEqual(active2.length, 1);
        assert.strictEqual(active1[0].payload, 'marker-1');
        assert.strictEqual(active2[0].payload, 'marker-2');
      });

      it('should reject missing arn', () => {
        assert.throws(
          () => queue.enqueue(null, { payload: 'marker' }),
          { name: 'TypeError', message: /arn required/ }
        );
      });

      it('should reject missing payload', () => {
        assert.throws(
          () => queue.enqueue('arn:test:channel:1', { when: 'now' }),
          { name: 'TypeError', message: /payload required/ }
        );
      });

      it('should reject invalid when value', () => {
        assert.throws(
          () => queue.enqueue('arn:test:channel:1', { payload: 'marker', when: 'invalid-date' }),
          { name: 'TypeError', message: /invalid 'when' value/ }
        );
      });

      it('should stringify non-string payload', () => {
        const entry = queue.enqueue('arn:test:channel:1', { payload: 12345 });
        assert.strictEqual(entry.payload, '12345');
      });
    });

    describe('active()', () => {
      it('should return entries within retention window', () => {
        const now = Date.now();
        queue.enqueue('arn:test:channel:1', { payload: 'marker-1', when: now - 30000 }); // 30s ago
        queue.enqueue('arn:test:channel:1', { payload: 'marker-2', when: now });
        queue.enqueue('arn:test:channel:1', { payload: 'marker-3', when: now + 30000 }); // 30s future

        const active = queue.active('arn:test:channel:1', now);

        assert.strictEqual(active.length, 3); // all within ±60s default retention
        assert.ok(active.find((e) => e.payload === 'marker-1'));
        assert.ok(active.find((e) => e.payload === 'marker-2'));
        assert.ok(active.find((e) => e.payload === 'marker-3'));
      });

      it('should prune entries older than retention window', () => {
        const now = Date.now();
        queue.enqueue('arn:test:channel:1', { payload: 'stale', when: now - 120000 }); // 2 min ago
        queue.enqueue('arn:test:channel:1', { payload: 'fresh', when: now });

        const active = queue.active('arn:test:channel:1', now);

        assert.strictEqual(active.length, 1);
        assert.strictEqual(active[0].payload, 'fresh');
      });

      it('should return empty array for nonexistent channel', () => {
        const active = queue.active('arn:test:channel:999');
        assert.strictEqual(active.length, 0);
      });

      it('should respect custom retentionMs', () => {
        const customQueue = new TimedMetadataQueue({ retentionMs: 30000 }); // 30s retention
        const now = Date.now();

        customQueue.enqueue('arn:test:channel:1', { payload: 'marker-1', when: now - 20000 }); // within 30s
        customQueue.enqueue('arn:test:channel:1', { payload: 'marker-2', when: now - 40000 }); // outside 30s

        const active = customQueue.active('arn:test:channel:1', now);

        assert.strictEqual(active.length, 1);
        assert.strictEqual(active[0].payload, 'marker-1');
      });

      it('should include future entries within retention window', () => {
        const now = Date.now();
        queue.enqueue('arn:test:channel:1', { payload: 'future-1', when: now + 40000 }); // 40s future
        queue.enqueue('arn:test:channel:1', { payload: 'future-2', when: now + 120000 }); // 2 min future

        const active = queue.active('arn:test:channel:1', now);

        assert.strictEqual(active.length, 1);
        assert.strictEqual(active[0].payload, 'future-1'); // within ±60s
      });
    });

    describe('drainForSegment()', () => {
      it('should drain entries up to now and remove them', () => {
        const now = Date.now();
        queue.enqueue('arn:test:channel:1', { payload: 'marker-1', when: now - 10000 });
        queue.enqueue('arn:test:channel:1', { payload: 'marker-2', when: now });

        const drained = queue.drainForSegment('arn:test:channel:1', now);

        assert.strictEqual(drained.length, 2);
        assert.ok(drained.find((e) => e.payload === 'marker-1'));
        assert.ok(drained.find((e) => e.payload === 'marker-2'));

        // Should be removed from queue
        const remaining = queue.active('arn:test:channel:1', now);
        assert.strictEqual(remaining.length, 0);
      });

      it('should not drain future entries', () => {
        const now = Date.now();
        queue.enqueue('arn:test:channel:1', { payload: 'future', when: now + 10000 });

        const drained = queue.drainForSegment('arn:test:channel:1', now);

        assert.strictEqual(drained.length, 0);

        // Future entry should remain
        const remaining = queue.active('arn:test:channel:1', now);
        assert.strictEqual(remaining.length, 1);
      });

      it('should prune stale entries during drain', () => {
        const now = Date.now();
        queue.enqueue('arn:test:channel:1', { payload: 'stale', when: now - 120000 });
        queue.enqueue('arn:test:channel:1', { payload: 'fresh', when: now });

        const drained = queue.drainForSegment('arn:test:channel:1', now);

        assert.strictEqual(drained.length, 1);
        assert.strictEqual(drained[0].payload, 'fresh');
      });

      it('should return empty array for nonexistent channel', () => {
        const drained = queue.drainForSegment('arn:test:channel:999');
        assert.strictEqual(drained.length, 0);
      });
    });

    describe('clear()', () => {
      it('should clear entries for specific channel', () => {
        queue.enqueue('arn:test:channel:1', { payload: 'marker-1' });
        queue.enqueue('arn:test:channel:2', { payload: 'marker-2' });

        queue.clear('arn:test:channel:1');

        assert.strictEqual(queue.active('arn:test:channel:1').length, 0);
        assert.strictEqual(queue.active('arn:test:channel:2').length, 1);
      });

      it('should clear all channels when no arn provided', () => {
        queue.enqueue('arn:test:channel:1', { payload: 'marker-1' });
        queue.enqueue('arn:test:channel:2', { payload: 'marker-2' });

        queue.clear();

        assert.strictEqual(queue.active('arn:test:channel:1').length, 0);
        assert.strictEqual(queue.active('arn:test:channel:2').length, 0);
      });
    });
  });

  describe('renderDaterange()', () => {
    it('should render single entry as DATERANGE', () => {
      const entries = [
        { id: 'ad-1', payload: 'ad-marker', startMs: Date.parse('2021-01-01T00:00:00.000Z') },
      ];

      const result = renderDaterange(entries);

      assert.ok(result.includes('#EXT-X-DATERANGE'));
      assert.ok(result.includes('ID="ad-1"'));
      assert.ok(result.includes('START-DATE="2021-01-01T00:00:00.000Z"'));
      assert.ok(result.includes('X-COM-LIVE-VIDEO-PAYLOAD="ad-marker"'));
      assert.ok(result.endsWith('\n'));
    });

    it('should render multiple entries', () => {
      const entries = [
        { id: 'ad-1', payload: 'marker-1', startMs: Date.parse('2021-01-01T00:00:00.000Z') },
        { id: 'ad-2', payload: 'marker-2', startMs: Date.parse('2021-01-01T00:01:00.000Z') },
      ];

      const result = renderDaterange(entries);

      assert.ok(result.includes('ID="ad-1"'));
      assert.ok(result.includes('ID="ad-2"'));
      assert.ok(result.includes('marker-1'));
      assert.ok(result.includes('marker-2'));
    });

    it('should percent-encode the payload (HLS quoted-strings cannot hold quotes, CR or LF)', () => {
      const entries = [
        { id: 'ad-1', payload: 'message with "quotes"\nand a newline', startMs: Date.now() },
      ];

      const result = renderDaterange(entries);

      assert.ok(result.includes('X-COM-LIVE-VIDEO-PAYLOAD="message%20with%20%22quotes%22%0Aand%20a%20newline"'));
      assert.strictEqual(result.split('\n').filter(Boolean).length, 1, 'one tag line, no injected lines');
    });

    it('should round-trip a JSON payload through decodeURIComponent', () => {
      const payload = JSON.stringify({ poll: 'Who wins?', options: ['A', 'B'], note: 'back\\slash' });
      const result = renderDaterange([{ id: 'p-1', payload, startMs: Date.now() }]);
      const m = result.match(/X-COM-LIVE-VIDEO-PAYLOAD="([^"]*)"/);
      assert.ok(m);
      assert.strictEqual(decodeURIComponent(m[1]), payload);
    });

    it('should return empty string for empty array', () => {
      const result = renderDaterange([]);
      assert.strictEqual(result, '');
    });

    it('should return empty string for null input', () => {
      const result = renderDaterange(null);
      assert.strictEqual(result, '');
    });
  });

  describe('injectDateranges()', () => {
    it('should inject DATERANGE before the first segment', () => {
      const playlist = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-PROGRAM-DATE-TIME:2021-01-01T00:00:00.000Z
#EXTINF:2.000,
segment-0.ts
#EXTINF:2.000,
segment-1.ts`;

      const entries = [
        { id: 'ad-1', payload: 'marker', startMs: Date.parse('2021-01-01T00:00:01.000Z') },
      ];

      const result = injectDateranges(playlist, entries);

      const pdtIdx = result.indexOf('#EXT-X-PROGRAM-DATE-TIME');
      const daterangeIdx = result.indexOf('#EXT-X-DATERANGE');

      assert.ok(daterangeIdx > 0);
      assert.ok(daterangeIdx < pdtIdx);
      assert.ok(result.includes('ID="ad-1"'));
    });

    it('should leave a playlist without PROGRAM-DATE-TIME unchanged (RFC 8216 §4.4.5.1)', () => {
      const playlist = `#EXTM3U
#EXT-X-VERSION:3
#EXTINF:2.000,
segment-0.ts`;

      const entries = [
        { id: 'ad-1', payload: 'marker', startMs: Date.now() },
      ];

      assert.strictEqual(injectDateranges(playlist, entries), playlist);
    });

    it('should return unchanged playlist for empty entries', () => {
      const playlist = `#EXTM3U
#EXT-X-VERSION:3`;

      const result = injectDateranges(playlist, []);

      assert.strictEqual(result, playlist);
    });

    it('should return unchanged playlist for null entries', () => {
      const playlist = `#EXTM3U
#EXT-X-VERSION:3`;

      const result = injectDateranges(playlist, null);

      assert.strictEqual(result, playlist);
    });
  });

  describe('DEFAULT_RETENTION_MS', () => {
    it('should export default retention value', () => {
      assert.strictEqual(DEFAULT_RETENTION_MS, 60000);
    });
  });
});
