/**
 * Unit tests for Player SDK TEXT_METADATA_CUE extraction and ID3 decoding.
 *
 * Tests edge cases for extractTextMetadataCues (DATERANGE parsing) and
 * decodeId3SampleText (in-band ID3 parsing) to ensure ad-overlay integrations
 * handle malformed/missing metadata gracefully.
 */

import assert from 'assert';
import {
  extractTextMetadataCues,
  decodeId3SampleText,
} from '../src/index.js';

// ── extractTextMetadataCues tests ────────────────────────────────────────

function testExtractDaterangeHappyPath() {
  const details = {
    dateRanges: {
      'dr-1': {
        attr: { 'X-LIVE-VIDEO-PAYLOAD': '"ad-marker-123"', ID: 'dr-1' },
        startTime: 42.5,
      },
    },
  };
  const seen = new Set();
  const cues = extractTextMetadataCues(details, seen);
  assert.strictEqual(cues.length, 1);
  assert.strictEqual(cues[0].id, 'dr-1');
  assert.strictEqual(cues[0].text, 'ad-marker-123');
  assert.strictEqual(cues[0].time, 42.5);
  assert.strictEqual(cues[0].type, 'text');
  assert.ok(seen.has('dr-1'));
}

function testExtractDaterangeMissingPayload() {
  const details = {
    dateRanges: {
      'dr-empty': {
        attr: { ID: 'dr-empty' },
        startTime: 10,
      },
    },
  };
  const seen = new Set();
  const cues = extractTextMetadataCues(details, seen);
  assert.strictEqual(cues.length, 0, 'DATERANGE with no payload should be skipped');
}

function testExtractDaterangeMalformedStartDate() {
  const details = {
    dateRanges: {
      'dr-bad-date': {
        attr: { 'X-LIVE-VIDEO-PAYLOAD': '"fallback"', ID: 'dr-bad-date' },
        startDate: 'not-a-date',
      },
    },
  };
  const seen = new Set();
  const cues = extractTextMetadataCues(details, seen);
  assert.strictEqual(cues.length, 1);
  assert.strictEqual(cues[0].time, 0, 'malformed startDate should default time to 0');
}

function testExtractDaterangeDedupe() {
  const details = {
    dateRanges: {
      'dr-dup': {
        attr: { 'X-LIVE-VIDEO-PAYLOAD': '"payload"', ID: 'dr-dup' },
        startTime: 1,
      },
    },
  };
  const seen = new Set(['dr-dup']);
  const cues = extractTextMetadataCues(details, seen);
  assert.strictEqual(cues.length, 0, 'duplicate ID should be skipped via seen Set');
}

function testExtractDaterangeAsMap() {
  const details = {
    dateRanges: new Map([
      ['dr-map', {
        attr: { 'X-LIVE-VIDEO-PAYLOAD': '"map-payload"' },
        startTime: 100,
      }],
    ]),
  };
  const seen = new Set();
  const cues = extractTextMetadataCues(details, seen);
  assert.strictEqual(cues.length, 1);
  assert.strictEqual(cues[0].id, 'dr-map');
  assert.strictEqual(cues[0].text, 'map-payload');
}

function testExtractDaterangeList() {
  const details = {
    dateRangeList: [
      {
        id: 'dr-list-1',
        attr: { 'X-LIVE-VIDEO-PAYLOAD': '"list-payload"', ID: 'dr-list-1' },
        startTime: 50,
      },
    ],
  };
  const seen = new Set();
  const cues = extractTextMetadataCues(details, seen);
  assert.strictEqual(cues.length, 1);
  assert.strictEqual(cues[0].id, 'dr-list-1');
  assert.strictEqual(cues[0].text, 'list-payload');
}

function testExtractDaterangeClientAttributes() {
  const details = {
    dateRanges: {
      'dr-client': {
        clientAttributes: { 'X-CUSTOM': '"client-attr"' },
        startTime: 25,
      },
    },
  };
  const seen = new Set();
  const cues = extractTextMetadataCues(details, seen);
  assert.strictEqual(cues.length, 1);
  assert.strictEqual(cues[0].text, 'client-attr');
}

function testExtractDaterangeQuotedPayload() {
  const details = {
    dateRanges: {
      'dr-quoted': {
        attr: { 'X-LIVE-VIDEO-PAYLOAD': '"escaped\\"quote"', ID: 'dr-quoted' },
        startTime: 0,
      },
    },
  };
  const seen = new Set();
  const cues = extractTextMetadataCues(details, seen);
  assert.strictEqual(cues.length, 1);
  assert.strictEqual(cues[0].text, 'escaped"quote', 'should unescape quoted payload');
}

function testExtractDaterangeEmptyDetails() {
  const seen = new Set();
  assert.deepStrictEqual(extractTextMetadataCues(null, seen), []);
  assert.deepStrictEqual(extractTextMetadataCues({}, seen), []);
  assert.deepStrictEqual(extractTextMetadataCues({ dateRanges: {} }, seen), []);
}

// ── decodeId3SampleText tests ────────────────────────────────────────────

function testDecodeId3SampleFramesValue() {
  const sample = {
    frames: [{ value: 'frame-text-payload' }],
  };
  const text = decodeId3SampleText(sample);
  assert.strictEqual(text, 'frame-text-payload');
}

function testDecodeId3SampleFramesInfo() {
  const sample = {
    frames: [{ info: 'info-payload' }],
  };
  const text = decodeId3SampleText(sample);
  assert.strictEqual(text, 'info-payload');
}

function testDecodeId3SampleTextProperty() {
  const sample = { text: 'direct-text' };
  const text = decodeId3SampleText(sample);
  assert.strictEqual(text, 'direct-text');
}

function testDecodeId3SampleRawUint8ArrayWithHeader() {
  // ID3 header: 0x49 0x44 0x33 + 7 more bytes, then UTF-8 "raw-payload"
  const bytes = new Uint8Array([
    0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0b,
    0x72, 0x61, 0x77, 0x2d, 0x70, 0x61, 0x79, 0x6c, 0x6f, 0x61, 0x64,
  ]);
  const sample = { data: bytes };
  const text = decodeId3SampleText(sample);
  assert.strictEqual(text, 'raw-payload', 'should skip 10-byte ID3 header');
}

function testDecodeId3SampleRawUint8ArrayNoHeader() {
  // No ID3 header, just UTF-8 "no-header"
  const bytes = new Uint8Array([0x6e, 0x6f, 0x2d, 0x68, 0x65, 0x61, 0x64, 0x65, 0x72]);
  const sample = { data: bytes };
  const text = decodeId3SampleText(sample);
  assert.strictEqual(text, 'no-header', 'should decode without ID3 header');
}

function testDecodeId3SampleInvalid() {
  assert.strictEqual(decodeId3SampleText(null), null);
  assert.strictEqual(decodeId3SampleText({}), null);
  assert.strictEqual(decodeId3SampleText({ data: [] }), null);
  assert.strictEqual(decodeId3SampleText({ frames: [] }), null);
}

function testDecodeId3SampleEmptyData() {
  const sample = { data: new Uint8Array(0) };
  const text = decodeId3SampleText(sample);
  assert.strictEqual(text, null, 'empty Uint8Array should return null');
}

// ── Test runner ──────────────────────────────────────────────────────────

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

async function main() {
  console.log('\n=== Player SDK TEXT_METADATA_CUE edge cases ===');
  const results = [];

  // extractTextMetadataCues tests
  results.push(await runTest('extractTextMetadataCues: happy path with X-LIVE-VIDEO-PAYLOAD', testExtractDaterangeHappyPath));
  results.push(await runTest('extractTextMetadataCues: missing payload attribute', testExtractDaterangeMissingPayload));
  results.push(await runTest('extractTextMetadataCues: malformed startDate defaults to 0', testExtractDaterangeMalformedStartDate));
  results.push(await runTest('extractTextMetadataCues: dedupe via seen Set', testExtractDaterangeDedupe));
  results.push(await runTest('extractTextMetadataCues: dateRanges as Map', testExtractDaterangeAsMap));
  results.push(await runTest('extractTextMetadataCues: dateRangeList array', testExtractDaterangeList));
  results.push(await runTest('extractTextMetadataCues: clientAttributes fallback', testExtractDaterangeClientAttributes));
  results.push(await runTest('extractTextMetadataCues: quoted payload with escaped quotes', testExtractDaterangeQuotedPayload));
  results.push(await runTest('extractTextMetadataCues: null/empty details', testExtractDaterangeEmptyDetails));

  // decodeId3SampleText tests
  results.push(await runTest('decodeId3SampleText: frames array with value', testDecodeId3SampleFramesValue));
  results.push(await runTest('decodeId3SampleText: frames array with info', testDecodeId3SampleFramesInfo));
  results.push(await runTest('decodeId3SampleText: direct text property', testDecodeId3SampleTextProperty));
  results.push(await runTest('decodeId3SampleText: raw Uint8Array with ID3 header', testDecodeId3SampleRawUint8ArrayWithHeader));
  results.push(await runTest('decodeId3SampleText: raw Uint8Array no header', testDecodeId3SampleRawUint8ArrayNoHeader));
  results.push(await runTest('decodeId3SampleText: invalid/null samples', testDecodeId3SampleInvalid));
  results.push(await runTest('decodeId3SampleText: empty Uint8Array', testDecodeId3SampleEmptyData));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
