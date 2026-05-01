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
