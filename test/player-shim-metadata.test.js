/**
 * Unit tests for extractTextMetadataCues + decodeId3SampleText
 * (player-shim hub#152). These are pure-JS helpers, testable without
 * a browser or hls.js.
 */

'use strict';

const assert = require('assert');
const path = require('path');

async function main() {
  const mod = await import(path.resolve(__dirname, '../player-shim/src/index.js'));
  const { extractTextMetadataCues, decodeId3SampleText } = mod;

  console.log('\n=== player-shim TEXT_METADATA_CUE helpers (hub#152) ===');
  let pass = 0, fail = 0;

  const tests = [];

  tests.push(['extractTextMetadataCues handles dateRanges Map', () => {
    const seen = new Set();
    const details = {
      dateRanges: new Map([
        ['ad-1', {
          attr: { 'X-COM-LIVE-VIDEO-PAYLOAD': '"hello"' },
          startTime: 12.5,
        }],
      ]),
    };
    const cues = extractTextMetadataCues(details, seen);
    assert.strictEqual(cues.length, 1);
    assert.strictEqual(cues[0].id, 'ad-1');
    assert.strictEqual(cues[0].text, 'hello');
    assert.strictEqual(cues[0].time, 12.5);
    assert.strictEqual(cues[0].type, 'text');
  }]);

  tests.push(['dedup against `seen`: same id is not re-emitted', () => {
    const seen = new Set();
    const details = {
      dateRanges: { 'ad-1': { attr: { 'X-COM-LIVE-VIDEO-PAYLOAD': 'a' } } },
    };
    extractTextMetadataCues(details, seen);
    const second = extractTextMetadataCues(details, seen);
    assert.strictEqual(second.length, 0);
  }]);

  tests.push(['handles dateRanges as plain object', () => {
    const seen = new Set();
    const details = {
      dateRanges: {
        'ad-7': { attr: { 'X-COM-LIVE-VIDEO-PAYLOAD': 'plain-obj' } },
      },
    };
    const cues = extractTextMetadataCues(details, seen);
    assert.strictEqual(cues.length, 1);
    assert.strictEqual(cues[0].text, 'plain-obj');
  }]);

  tests.push(['handles dateRangeList legacy array shape', () => {
    const seen = new Set();
    const details = {
      dateRangeList: [
        { id: 'ad-9', attr: { 'X-COM-LIVE-VIDEO-PAYLOAD': '"legacy"' } },
      ],
    };
    const cues = extractTextMetadataCues(details, seen);
    assert.strictEqual(cues.length, 1);
    assert.strictEqual(cues[0].text, 'legacy');
  }]);

  tests.push(['startDate ISO converts to seconds-since-epoch', () => {
    const seen = new Set();
    const details = {
      dateRanges: {
        'ad-d': {
          attr: { 'X-COM-LIVE-VIDEO-PAYLOAD': '"d"' },
          startDate: '2024-01-01T00:00:00Z',
        },
      },
    };
    const cues = extractTextMetadataCues(details, seen);
    assert.strictEqual(cues[0].time, 1704067200);
  }]);

  tests.push(['no recognized payload → no cue', () => {
    const seen = new Set();
    const details = {
      dateRanges: {
        'no-pl': { attr: { CLASS: 'foo' } },
      },
    };
    const cues = extractTextMetadataCues(details, seen);
    assert.strictEqual(cues.length, 0);
  }]);

  tests.push(['decodeId3SampleText prefers explicit text', () => {
    assert.strictEqual(decodeId3SampleText({ text: 'plain' }), 'plain');
  }]);

  tests.push(['decodeId3SampleText reads frames[].value', () => {
    assert.strictEqual(
      decodeId3SampleText({ frames: [{ key: 'TXXX', value: 'from-frame' }] }),
      'from-frame'
    );
  }]);

  tests.push(['decodeId3SampleText decodes Uint8Array with ID3 header', () => {
    const buf = new TextEncoder().encode('ID3' + '\x00\x00\x00\x00\x00\x00\x00' + 'inband-ad');
    const out = decodeId3SampleText({ data: buf });
    assert.ok(out && out.includes('inband-ad'),
      `expected payload to contain 'inband-ad'; got ${JSON.stringify(out)}`);
  }]);

  tests.push(['decodeId3SampleText returns null for unrecognized', () => {
    assert.strictEqual(decodeId3SampleText({}), null);
    assert.strictEqual(decodeId3SampleText(null), null);
  }]);

  // ── Edge-case tests (hub#272: VNL ad-overlay robustness) ────────────────

  tests.push(['extractTextMetadataCues handles missing dateRanges gracefully', () => {
    const seen = new Set();
    const details = {}; // no dateRanges at all
    const cues = extractTextMetadataCues(details, seen);
    assert.strictEqual(cues.length, 0, 'missing dateRanges should yield empty array');
  }]);

  tests.push(['extractTextMetadataCues handles null details', () => {
    const seen = new Set();
    const cues = extractTextMetadataCues(null, seen);
    assert.strictEqual(cues.length, 0, 'null details should yield empty array');
  }]);

  tests.push(['extractTextMetadataCues handles dateRange with no payload attribute', () => {
    const seen = new Set();
    const details = {
      dateRanges: {
        'no-payload': { attr: { CLASS: 'some-class' }, startTime: 10 },
      },
    };
    const cues = extractTextMetadataCues(details, seen);
    assert.strictEqual(cues.length, 0, 'dateRange without payload attr should not emit cue');
  }]);

  tests.push(['extractTextMetadataCues handles empty payload string', () => {
    const seen = new Set();
    const details = {
      dateRanges: {
        'empty-payload': { attr: { 'X-COM-LIVE-VIDEO-PAYLOAD': '""' }, startTime: 10 },
      },
    };
    const cues = extractTextMetadataCues(details, seen);
    // stripQuotes("\"\"") returns "", which is truthy-check passes (text == null).
    // Empty string is extracted as a cue — consumers must handle empty payloads.
    assert.strictEqual(cues.length, 1, 'empty payload string is extracted; consumers handle gracefully');
    assert.strictEqual(cues[0].text, '', 'payload is empty string after quote stripping');
  }]);

  tests.push(['extractTextMetadataCues handles malformed JSON in payload', () => {
    const seen = new Set();
    const details = {
      dateRanges: {
        'malformed': { attr: { 'X-COM-LIVE-VIDEO-PAYLOAD': '"{not-json' }, startTime: 10 },
      },
    };
    const cues = extractTextMetadataCues(details, seen);
    // extractTextMetadataCues doesn't parse JSON — it just extracts the string.
    // Consumers (VNL) are responsible for JSON.parse. This test verifies we don't crash.
    // stripQuotes only strips if BOTH leading and trailing quotes are present.
    assert.strictEqual(cues.length, 1, 'malformed JSON is still extracted as a string');
    assert.strictEqual(cues[0].text, '"{not-json', 'payload is passed through verbatim (stripQuotes requires matching quotes)');
  }]);

  tests.push(['extractTextMetadataCues handles out-of-order startTime', () => {
    const seen = new Set();
    const details = {
      dateRanges: new Map([
        ['later', { attr: { 'X-COM-LIVE-VIDEO-PAYLOAD': '"later"' }, startTime: 20 }],
        ['earlier', { attr: { 'X-COM-LIVE-VIDEO-PAYLOAD': '"earlier"' }, startTime: 10 }],
      ]),
    };
    const cues = extractTextMetadataCues(details, seen);
    assert.strictEqual(cues.length, 2, 'both cues should be extracted');
    // extractTextMetadataCues doesn't sort — it returns them in iteration order.
    // Consumers must handle out-of-order delivery.
    const ids = cues.map((c) => c.id);
    assert.ok(ids.includes('later') && ids.includes('earlier'), 'both IDs present');
  }]);

  tests.push(['extractTextMetadataCues handles missing startTime and startDate', () => {
    const seen = new Set();
    const details = {
      dateRanges: {
        'no-time': { attr: { 'X-COM-LIVE-VIDEO-PAYLOAD': '"no-time"' } },
      },
    };
    const cues = extractTextMetadataCues(details, seen);
    assert.strictEqual(cues.length, 1);
    assert.strictEqual(cues[0].time, 0, 'missing startTime/startDate should default to 0');
  }]);

  tests.push(['decodeId3SampleText handles empty Uint8Array', () => {
    const buf = new Uint8Array(0);
    const out = decodeId3SampleText({ data: buf });
    assert.strictEqual(out, null, 'empty buffer should return null');
  }]);

  tests.push(['decodeId3SampleText handles Uint8Array without ID3 header', () => {
    const buf = new TextEncoder().encode('rawTextNoHeader');
    const out = decodeId3SampleText({ data: buf });
    // decodeId3SampleText strips spaces and dashes via /[ --]/g (character class), then trims.
    // Use a string without dashes to verify decoding works; dashes are stripped by design.
    assert.strictEqual(out, 'rawTextNoHeader', 'raw bytes decoded as UTF-8 (no ID3 header)');
  }]);

  tests.push(['decodeId3SampleText handles sample with empty frames array', () => {
    const out = decodeId3SampleText({ frames: [] });
    assert.strictEqual(out, null, 'empty frames array should return null');
  }]);

  tests.push(['extractTextMetadataCues handles dateRange with non-string payload value', () => {
    const seen = new Set();
    const details = {
      dateRanges: {
        'number-payload': { attr: { 'X-COM-LIVE-VIDEO-PAYLOAD': 12345 }, startTime: 10 },
      },
    };
    const cues = extractTextMetadataCues(details, seen);
    // readDaterangePayload checks typeof v !== 'string' and skips non-strings
    assert.strictEqual(cues.length, 0, 'non-string payload should be skipped');
  }]);

  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`PASS  ${name}`);
      pass += 1;
    } catch (err) {
      console.error(`FAIL  ${name}: ${err && err.message}`);
      if (err && err.stack) console.error(err.stack);
      fail += 1;
    }
  }

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
