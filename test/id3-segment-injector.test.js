/**
 * Unit tests for src/hls/Id3SegmentInjector.js + the new
 * TimedMetadataQueue.drainForSegment helper (hub#148).
 *
 * Mocks fs.watch + child_process.spawn. Verifies:
 *   - drainForSegment removes entries it returns (no double-serve with
 *     the playlist DATERANGE injector)
 *   - on a new .ts file, the injector writes the id3-NNN.bin sidecar +
 *     spawns ffmpeg with the expected -map 1:0 / -f mpegts args
 *   - segments without due payloads short-circuit (no spawn)
 *   - the ID3v2 frame buffer parses to the expected structure
 */

'use strict';

const assert = require('assert');
const path = require('path');
const Id3SegmentInjector = require('../src/hls/Id3SegmentInjector');
const { TimedMetadataQueue } = require('../src/hls/TimedMetadata');
const { buildId3v2 } = Id3SegmentInjector;

// ── Mock fs ───────────────────────────────────────────────────────────

function makeMockFs() {
  const files = new Map(); // path -> Buffer | string
  let watcher = null;
  return {
    files,
    existsSync(p) { return files.has(p); },
    writeFileSync(p, data) { files.set(p, data); },
    renameSync(from, to) {
      if (!files.has(from)) throw new Error('ENOENT');
      files.set(to, files.get(from));
      files.delete(from);
    },
    unlinkSync(p) { files.delete(p); },
    watch(_dir, cb) {
      watcher = { cb, closed: false, close() { this.closed = true; } };
      return watcher;
    },
    _watcher() { return watcher; },
    _seed(p, data) { this.writeFileSync(p, data || Buffer.alloc(8)); },
  };
}

function makeMockSpawn() {
  const calls = [];
  let nextExitCode = 0;
  const spawn = (bin, args, _opts) => {
    calls.push({ bin, args: [...args] });
    return {
      stderr: { on() {} },
      on(event, cb) {
        if (event === 'exit') {
          // Schedule async exit so the awaiting Promise resolves cleanly.
          setImmediate(() => cb(nextExitCode));
        }
      },
    };
  };
  return {
    spawn,
    calls,
    setExitCode(c) { nextExitCode = c; },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

// ── drainForSegment ───────────────────────────────────────────────────

async function testDrainForSegmentRemovesEntries() {
  const q = new TimedMetadataQueue();
  q.enqueue('arn:a', { payload: 'a' });
  q.enqueue('arn:a', { payload: 'b' });
  const out = q.drainForSegment('arn:a');
  assert.strictEqual(out.length, 2);
  // Second drain: list now empty (no double-serve).
  assert.strictEqual(q.drainForSegment('arn:a').length, 0);
}

async function testDrainForSegmentLeavesFutureEntries() {
  const q = new TimedMetadataQueue();
  const now = Date.parse('2024-06-01T00:00:00Z');
  // Pass the synthetic clock to enqueue too: enqueue prunes entries past
  // retention relative to `now`, and 2024 is long past the real clock.
  q.enqueue('arn:a', { payload: 'past', when: now - 1000 }, now);
  q.enqueue('arn:a', { payload: 'future', when: now + 5000 }, now);
  const out = q.drainForSegment('arn:a', now);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].payload, 'past');
  // Future entry survives.
  assert.strictEqual(q._byArn.get('arn:a').length, 1);
  assert.strictEqual(q._byArn.get('arn:a')[0].payload, 'future');
}

// ── buildId3v2 ────────────────────────────────────────────────────────

async function testBuildId3FrameStructure() {
  const buf = buildId3v2([{ payload: 'hello' }]);
  assert.ok(Buffer.isBuffer(buf));
  // First 3 bytes are 'ID3'.
  assert.strictEqual(buf.slice(0, 3).toString('ascii'), 'ID3');
  // Version: 2.4.0
  assert.strictEqual(buf[3], 0x04);
  assert.strictEqual(buf[4], 0x00);
  // Frame ID 'TXXX' starts at byte 10.
  assert.strictEqual(buf.slice(10, 14).toString('ascii'), 'TXXX');
  // Payload 'hello' appears somewhere in the buffer.
  assert.ok(buf.includes(Buffer.from('hello', 'utf8')));
  // X-COM-LIVE-VIDEO-PAYLOAD description present.
  assert.ok(buf.includes(Buffer.from('X-COM-LIVE-VIDEO-PAYLOAD', 'utf8')));
}

async function testBuildId3EmptyReturnsNull() {
  assert.strictEqual(buildId3v2([]), null);
  assert.strictEqual(buildId3v2(null), null);
}

// ── Injector lifecycle ────────────────────────────────────────────────

async function testInjectorRunsRemuxOnNewSegment() {
  const fsMock = makeMockFs();
  const spawnMock = makeMockSpawn();
  const q = new TimedMetadataQueue();
  q.enqueue('arn:test', { payload: 'ad-1' });

  const segDir = '/tmp/hls/arn-test';
  fsMock._seed(segDir); // make existsSync(segDir) true
  const inj = new Id3SegmentInjector({
    segmentDir: segDir,
    arn: 'arn:test',
    queue: q,
    spawnImpl: spawnMock.spawn,
    fsImpl: fsMock,
  });
  inj.start();

  // Simulate ffmpeg writing a new segment.
  const segName = 'seg_00042.ts';
  const segPath = path.join(segDir, segName);
  fsMock._seed(segPath);
  fsMock._watcher().cb('rename', segName);

  // Wait for debounce + remux.
  await sleep(400);

  // Sanity: ffmpeg was invoked exactly once with our id3 input mapped.
  assert.strictEqual(spawnMock.calls.length, 1);
  const args = spawnMock.calls[0].args;
  assert.ok(args.includes('-f') && args.includes('mpegts'));
  assert.ok(args.includes('-map') && args.includes('1:0'),
    `expected -map 1:0 in args; got: ${args.join(' ')}`);

  // The id3 sidecar was written + cleaned up.
  const id3Path = path.join(segDir, `id3-${segName}.bin`);
  assert.ok(!fsMock.files.has(id3Path), 'id3 sidecar should be cleaned up');

  // Queue is now empty (drained).
  assert.strictEqual((q._byArn.get('arn:test') || []).length, 0);

  inj.stop();
}

async function testInjectorSkipsWhenNoEntries() {
  const fsMock = makeMockFs();
  const spawnMock = makeMockSpawn();
  const q = new TimedMetadataQueue();
  // No entries enqueued.

  const segDir = '/tmp/hls/empty';
  fsMock._seed(segDir);
  const inj = new Id3SegmentInjector({
    segmentDir: segDir,
    arn: 'arn:empty',
    queue: q,
    spawnImpl: spawnMock.spawn,
    fsImpl: fsMock,
  });
  inj.start();

  fsMock._seed(path.join(segDir, 'seg_00001.ts'));
  fsMock._watcher().cb('rename', 'seg_00001.ts');
  await sleep(400);

  assert.strictEqual(spawnMock.calls.length, 0,
    'ffmpeg should NOT be spawned when there are no due entries');
  inj.stop();
}

async function testInjectorIgnoresNonTsFiles() {
  const fsMock = makeMockFs();
  const spawnMock = makeMockSpawn();
  const q = new TimedMetadataQueue();
  q.enqueue('arn:x', { payload: 'p' });

  const segDir = '/tmp/hls/ignore';
  fsMock._seed(segDir);
  const inj = new Id3SegmentInjector({
    segmentDir: segDir,
    arn: 'arn:x',
    queue: q,
    spawnImpl: spawnMock.spawn,
    fsImpl: fsMock,
  });
  inj.start();

  fsMock._watcher().cb('rename', 'playlist.m3u8');
  fsMock._watcher().cb('rename', 'init.mp4');
  await sleep(400);

  assert.strictEqual(spawnMock.calls.length, 0,
    'non-.ts events should not trigger ffmpeg');
  inj.stop();
}

async function testStopClosesWatcher() {
  const fsMock = makeMockFs();
  const inj = new Id3SegmentInjector({
    segmentDir: '/tmp/hls/stop',
    arn: 'arn',
    queue: new TimedMetadataQueue(),
    spawnImpl: makeMockSpawn().spawn,
    fsImpl: fsMock,
  });
  fsMock._seed('/tmp/hls/stop');
  inj.start();
  inj.stop();
  assert.ok(fsMock._watcher() && fsMock._watcher().closed,
    'watcher.close() should have been called');
}

async function main() {
  console.log('\n=== id3-segment-injector (hub#148) ===');
  const results = [];
  results.push(await runTest('drainForSegment removes returned entries', testDrainForSegmentRemovesEntries));
  results.push(await runTest('drainForSegment leaves future entries in queue', testDrainForSegmentLeavesFutureEntries));
  results.push(await runTest('buildId3v2 produces valid ID3v2 envelope', testBuildId3FrameStructure));
  results.push(await runTest('buildId3v2 returns null for empty input', testBuildId3EmptyReturnsNull));
  results.push(await runTest('injector spawns ffmpeg on new .ts with payload', testInjectorRunsRemuxOnNewSegment));
  results.push(await runTest('injector short-circuits when queue empty', testInjectorSkipsWhenNoEntries));
  results.push(await runTest('injector ignores non-.ts file events', testInjectorIgnoresNonTsFiles));
  results.push(await runTest('stop() closes watcher', testStopClosesWatcher));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
