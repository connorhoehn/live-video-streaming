/**
 * Unit tests for src/hls/TimedMetadata.js (hub#141).
 *
 * Vanilla node — no test runner. Exercises the queue + render +
 * inject helpers against synthetic playlist text.
 */

'use strict';

const assert = require('assert');
const {
  TimedMetadataQueue,
  renderDaterange,
  injectDateranges,
  DEFAULT_RETENTION_MS,
} = require('../src/hls/TimedMetadata');

// ── Test data ─────────────────────────────────────────────────────────

const SAMPLE_PLAYLIST = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:42
#EXT-X-PROGRAM-DATE-TIME:2024-01-01T00:00:00.000Z
#EXTINF:2.000,
seg_00042.ts
#EXT-X-PROGRAM-DATE-TIME:2024-01-01T00:00:02.000Z
#EXTINF:2.000,
seg_00043.ts
`;

// ── Tests ─────────────────────────────────────────────────────────────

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

async function testEnqueueAndActive() {
  const q = new TimedMetadataQueue();
  const e = q.enqueue('arn:a', { payload: 'hello' });
  assert.ok(e.id && e.id.length > 0, 'id should be auto-generated');
  assert.strictEqual(e.payload, 'hello');
  assert.ok(typeof e.startMs === 'number' && e.startMs > 0);

  const active = q.active('arn:a');
  assert.strictEqual(active.length, 1);
  assert.strictEqual(active[0].id, e.id);
}

async function testWhenIso() {
  const q = new TimedMetadataQueue();
  const future = new Date(Date.now() + 5_000).toISOString();
  const e = q.enqueue('arn:a', { payload: 'soon', when: future });
  assert.strictEqual(typeof e.startMs, 'number');
  assert.ok(Math.abs(e.startMs - Date.parse(future)) < 50);
}

async function testStaleEntriesPruned() {
  const q = new TimedMetadataQueue({ retentionMs: 100 });
  q.enqueue('arn:a', { payload: 'stale' });
  // Force startMs into the past beyond retention.
  const list = q._byArn.get('arn:a');
  list[0].startMs = Date.now() - 1000;
  const active = q.active('arn:a');
  assert.strictEqual(active.length, 0, 'stale entry should be pruned');
  assert.ok(!q._byArn.has('arn:a'), 'internal list should be drained');
}

async function testInvalidInputRejected() {
  const q = new TimedMetadataQueue();
  assert.throws(() => q.enqueue('arn:a', null), /input object required/);
  assert.throws(() => q.enqueue('arn:a', { payload: '' }), /payload required/);
  assert.throws(() => q.enqueue('arn:a', { payload: 'x', when: 'never' }), /invalid 'when'/);
  assert.throws(() => q.enqueue('', { payload: 'x' }), /arn required/);
}

async function testRenderDaterange() {
  const entries = [
    { id: 'a1', payload: 'hello', startMs: 1700000000000 },
    { id: 'a2', payload: 'with "quotes"', startMs: 1700000005000 },
  ];
  const out = renderDaterange(entries);
  assert.ok(out.includes('#EXT-X-DATERANGE'));
  assert.ok(out.includes('ID="a1"'));
  assert.ok(out.includes('ID="a2"'));
  // An HLS quoted-string cannot contain '"' and has no escape syntax
  // (RFC 8216 §4.2), so the payload is percent-encoded.
  assert.ok(out.includes('X-COM-LIVE-VIDEO-PAYLOAD="with%20%22quotes%22"'),
    `expected a percent-encoded payload; got: ${out}`);
  // ISO timestamp present.
  assert.ok(out.includes('START-DATE="2023-11-14T'));
}

async function testRenderEmptyIsEmptyString() {
  assert.strictEqual(renderDaterange([]), '');
  assert.strictEqual(renderDaterange(null), '');
}

async function testInjectInsertsBeforeFirstExtinf() {
  const entries = [
    { id: 'x1', payload: 'foo', startMs: Date.parse('2024-01-01T00:00:00Z') },
  ];
  const out = injectDateranges(SAMPLE_PLAYLIST, entries);
  // The DATERANGE block must appear before the first segment.
  const drIdx = out.indexOf('#EXT-X-DATERANGE');
  const extInfIdx = out.indexOf('#EXTINF');
  assert.ok(drIdx > 0, 'DATERANGE should be present');
  assert.ok(drIdx < extInfIdx, 'DATERANGE should precede the first #EXTINF');
  // Original playlist content should remain intact.
  assert.ok(out.includes('#EXT-X-MEDIA-SEQUENCE:42'));
  assert.ok(out.includes('seg_00042.ts'));
  assert.ok(out.includes('seg_00043.ts'));
}

async function testInjectNoEntriesIsNoOp() {
  const out = injectDateranges(SAMPLE_PLAYLIST, []);
  assert.strictEqual(out, SAMPLE_PLAYLIST);
}

async function testRoundTripEnqueueRender() {
  const q = new TimedMetadataQueue();
  q.enqueue('arn:a', { payload: 'first' });
  q.enqueue('arn:a', { payload: 'second' });
  const active = q.active('arn:a');
  assert.strictEqual(active.length, 2);
  const out = injectDateranges(SAMPLE_PLAYLIST, active);
  assert.ok(/X-COM-LIVE-VIDEO-PAYLOAD="first"/.test(out));
  assert.ok(/X-COM-LIVE-VIDEO-PAYLOAD="second"/.test(out));
}

async function testIsolationAcrossArns() {
  const q = new TimedMetadataQueue();
  q.enqueue('arn:a', { payload: 'A1' });
  q.enqueue('arn:b', { payload: 'B1' });
  const aActive = q.active('arn:a');
  const bActive = q.active('arn:b');
  assert.strictEqual(aActive.length, 1);
  assert.strictEqual(bActive.length, 1);
  assert.strictEqual(aActive[0].payload, 'A1');
  assert.strictEqual(bActive[0].payload, 'B1');
}

async function testDefaultRetentionIsExported() {
  assert.strictEqual(typeof DEFAULT_RETENTION_MS, 'number');
  assert.ok(DEFAULT_RETENTION_MS > 0);
}

async function main() {
  console.log('\n=== timed-metadata (hub#141) ===');
  const results = [];
  results.push(await runTest('enqueue + active happy path', testEnqueueAndActive));
  results.push(await runTest("when=ISO string parses correctly", testWhenIso));
  results.push(await runTest('stale entries pruned by retention window', testStaleEntriesPruned));
  results.push(await runTest('invalid input rejected', testInvalidInputRejected));
  results.push(await runTest('renderDaterange formats DATERANGE lines', testRenderDaterange));
  results.push(await runTest('renderDaterange empty input → empty string', testRenderEmptyIsEmptyString));
  results.push(await runTest('inject places DATERANGE before #EXTINF', testInjectInsertsBeforeFirstExtinf));
  results.push(await runTest('inject with no entries is a no-op', testInjectNoEntriesIsNoOp));
  results.push(await runTest('end-to-end: enqueue + active + inject', testRoundTripEnqueueRender));
  results.push(await runTest('arns are isolated', testIsolationAcrossArns));
  results.push(await runTest('DEFAULT_RETENTION_MS exported', testDefaultRetentionIsExported));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
