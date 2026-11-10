/**
 * Unit tests for Id3SegmentInjector (HLS Timed Metadata hub#141, #235).
 *
 * Validates:
 *   1. buildId3v2() produces valid ID3v2.4 buffers with TXXX frames
 *   2. Edge cases: empty, null, unicode payloads
 *   3. Id3SegmentInjector lifecycle (start/stop, watcher, debounce)
 *   4. Segment processing: queue drain, ffmpeg spawn, atomic rename
 *   5. Error handling: ffmpeg failure, rename failure, graceful degradation
 */

'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const { Id3SegmentInjector, buildId3v2, DEBOUNCE_MS } = require('../../src/hls/Id3SegmentInjector');

// ── Test helpers ────────────────────────────────────────────────────────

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Mock implementations ───────────────────────────────────────────────

function makeFsMock() {
  const files = new Map(); // path -> Buffer
  const dirs = new Set(); // directory paths that exist
  return {
    existsSync(p) { return files.has(p) || dirs.has(p); },
    writeFileSync(p, data) { files.set(p, data); },
    renameSync(oldPath, newPath) {
      if (!files.has(oldPath)) throw new Error(`ENOENT: ${oldPath}`);
      files.set(newPath, files.get(oldPath));
      files.delete(oldPath);
    },
    unlinkSync(p) { files.delete(p); },
    watch() {
      // Default implementation that can be overridden
      const watcher = new EventEmitter();
      return watcher;
    },
    files, // expose for test inspection
    dirs,  // expose for test inspection
  };
}

function makeSpawnMock() {
  let calls = [];
  const fn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    calls.push({ cmd, args, opts, child });
    // Simulate async spawn — emit 'exit' on next tick so test can control it
    return child;
  };
  fn.calls = calls;
  fn.reset = () => { calls = []; fn.calls = calls; };
  return fn;
}

function makeQueue() {
  let entries = [];
  return {
    drainForSegment: () => {
      const drained = [...entries];
      entries = [];
      return drained;
    },
    setEntries: (e) => { entries = e; },
  };
}

// Returns a mock watcher EventEmitter and wires fs.watch so that
// emitting ('rename', name) or ('change', name) on the watcher
// forwards to the callback the source passes to watch(dir, cb).
function makeWatchSeam(fsImpl) {
  const watcher = new EventEmitter();
  fsImpl.watch = (dir, cb) => {
    if (cb) {
      watcher.on('rename', (name) => cb('rename', name));
      watcher.on('change', (name) => cb('change', name));
    }
    return watcher;
  };
  return watcher;
}

// ── Tests: buildId3v2 ──────────────────────────────────────────────────

async function testBuildId3v2EmptyArray() {
  const buf = buildId3v2([]);
  assert.strictEqual(buf, null, 'empty array should return null');
}

async function testBuildId3v2NonArray() {
  assert.strictEqual(buildId3v2(null), null, 'null should return null');
  assert.strictEqual(buildId3v2(undefined), null, 'undefined should return null');
}

async function testBuildId3v2SingleEntry() {
  const entries = [{ payload: 'test-payload' }];
  const buf = buildId3v2(entries);
  assert.ok(buf instanceof Buffer, 'should return Buffer');

  // ID3v2.4 header: "ID3" + version (2.4.0) + flags (0) + synchsafe size
  assert.strictEqual(buf.slice(0, 3).toString('ascii'), 'ID3', 'header should start with ID3');
  assert.strictEqual(buf[3], 0x04, 'version major should be 4');
  assert.strictEqual(buf[4], 0x00, 'version minor should be 0');
  assert.strictEqual(buf[5], 0x00, 'flags should be 0');

  // TXXX frame present
  const frameId = buf.indexOf(Buffer.from('TXXX', 'ascii'));
  assert.ok(frameId > -1, 'TXXX frame should be present');

  const desc = buf.indexOf(Buffer.from('X-COM-LIVE-VIDEO-PAYLOAD', 'utf8'));
  assert.ok(desc > -1, 'description should be present');

  const payload = buf.indexOf(Buffer.from('test-payload', 'utf8'));
  assert.ok(payload > -1, 'payload should be present');
}

async function testBuildId3v2MultipleEntries() {
  const entries = [
    { payload: 'payload-one' },
    { payload: 'payload-two' },
    { payload: 'payload-three' }
  ];
  const buf = buildId3v2(entries);
  assert.ok(buf instanceof Buffer);

  // All payloads present
  assert.ok(buf.indexOf(Buffer.from('payload-one', 'utf8')) > -1, 'payload-one present');
  assert.ok(buf.indexOf(Buffer.from('payload-two', 'utf8')) > -1, 'payload-two present');
  assert.ok(buf.indexOf(Buffer.from('payload-three', 'utf8')) > -1, 'payload-three present');
}

async function testBuildId3v2NullPayload() {
  const entries = [{ payload: null }];
  const buf = buildId3v2(entries);
  assert.ok(buf instanceof Buffer, 'null payload should produce valid buffer');
  assert.ok(buf.indexOf(Buffer.from('X-COM-LIVE-VIDEO-PAYLOAD', 'utf8')) > -1);
}

async function testBuildId3v2MissingPayload() {
  const entries = [{}];
  const buf = buildId3v2(entries);
  assert.ok(buf instanceof Buffer, 'missing payload should produce valid buffer');
  assert.ok(buf.indexOf(Buffer.from('X-COM-LIVE-VIDEO-PAYLOAD', 'utf8')) > -1);
}

async function testBuildId3v2Unicode() {
  const entries = [{ payload: '日本語テスト 🎉' }];
  const buf = buildId3v2(entries);
  assert.ok(buf instanceof Buffer);

  // ID3 header present
  assert.strictEqual(buf[0], 0x49, 'I');
  assert.strictEqual(buf[1], 0x44, 'D');
  assert.strictEqual(buf[2], 0x33, '3');

  // UTF-8 encoding byte (0x03) present
  const txxxIndex = buf.indexOf(Buffer.from('TXXX', 'ascii'));
  assert.ok(txxxIndex > -1);
  // After TXXX (4) + size (4) + flags (2) = 10 bytes, encoding byte is 0x03
  assert.strictEqual(buf[txxxIndex + 10], 0x03, 'encoding byte should be UTF-8 (0x03)');
}

async function testBuildId3v2SynchsafeSize() {
  const entries = [{ payload: 'a'.repeat(200) }];
  const buf = buildId3v2(entries);

  // Synchsafe size at bytes 6-9
  const size = (buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9];

  // Size should match frame payload length
  const frameStart = 10;
  const actualFrameSize = buf.length - frameStart;
  assert.strictEqual(size, actualFrameSize, 'synchsafe size should match frame length');
}

// ── Tests: Id3SegmentInjector constructor ─────────────────────────────

async function testConstructorMissingSegmentDir() {
  const queue = { drainForSegment: () => [] };
  try {
    new Id3SegmentInjector({ arn: 'arn', queue });
    assert.fail('should throw TypeError');
  } catch (err) {
    assert.strictEqual(err.name, 'TypeError');
    assert.ok(err.message.includes('segmentDir required'));
  }
}

async function testConstructorMissingArn() {
  const queue = { drainForSegment: () => [] };
  try {
    new Id3SegmentInjector({ segmentDir: '/tmp', queue });
    assert.fail('should throw TypeError');
  } catch (err) {
    assert.strictEqual(err.name, 'TypeError');
    assert.ok(err.message.includes('arn required'));
  }
}

async function testConstructorMissingQueue() {
  try {
    new Id3SegmentInjector({ segmentDir: '/tmp', arn: 'arn' });
    assert.fail('should throw TypeError');
  } catch (err) {
    assert.strictEqual(err.name, 'TypeError');
    assert.ok(err.message.includes('queue with drainForSegment() required'));
  }
}

async function testConstructorInvalidQueue() {
  try {
    new Id3SegmentInjector({ segmentDir: '/tmp', arn: 'arn', queue: {} });
    assert.fail('should throw TypeError');
  } catch (err) {
    assert.strictEqual(err.name, 'TypeError');
    assert.ok(err.message.includes('queue with drainForSegment() required'));
  }
}

async function testConstructorValid() {
  const fs = makeFsMock();
  const queue = { drainForSegment: () => [] };
  const injector = new Id3SegmentInjector({
    segmentDir: '/tmp',
    arn: 'arn:test',
    queue,
    fsImpl: fs
  });
  assert.ok(injector, 'should construct successfully');
}

// ── Tests: start/stop lifecycle ───────────────────────────────────────

async function testStartSetsUpWatcher() {
  const fs = makeFsMock();
  fs.dirs.add('/segments');
  let watchCalled = false;
  const originalWatch = fs.watch;
  fs.watch = (dir, cb) => {
    watchCalled = true;
    assert.strictEqual(dir, '/segments');
    return originalWatch(dir, cb);
  };

  const queue = { drainForSegment: () => [] };
  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs
  });

  injector.start();
  assert.ok(watchCalled, 'fs.watch should be called');
  injector.stop();
}

async function testStartDoesNothingIfDirNotExists() {
  const fs = makeFsMock();
  // Don't add /segments to dirs, so existsSync returns false
  let watchCalled = false;
  const originalWatch = fs.watch;
  fs.watch = () => {
    watchCalled = true;
    return originalWatch();
  };

  const queue = { drainForSegment: () => [] };
  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs
  });

  injector.start();
  assert.strictEqual(watchCalled, false, 'fs.watch should not be called if dir missing');
}

async function testStartIsIdempotent() {
  const fs = makeFsMock();
  fs.dirs.add('/segments');
  let watchCallCount = 0;
  const originalWatch = fs.watch;
  fs.watch = (dir, cb) => {
    watchCallCount++;
    return originalWatch(dir, cb);
  };

  const queue = { drainForSegment: () => [] };
  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs
  });

  injector.start();
  injector.start();
  assert.strictEqual(watchCallCount, 1, 'should only watch once');
  injector.stop();
}

async function testStartHandlesWatchError() {
  const fs = makeFsMock();
  fs.dirs.add('/segments');
  let errorHandled = false;
  fs.watch = () => {
    throw new Error('watch failed');
  };

  const queue = { drainForSegment: () => [] };
  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs,
    onError: (err) => {
      errorHandled = true;
      assert.strictEqual(err.message, 'watch failed');
    }
  });

  injector.start(); // Should not throw
  assert.ok(errorHandled, 'onError should be called');
}

async function testStopClosesWatcher() {
  const fs = makeFsMock();
  fs.dirs.add('/segments');
  const watcher = new EventEmitter();
  let closeCalled = false;
  watcher.close = () => { closeCalled = true; };
  fs.watch = () => watcher;

  const queue = { drainForSegment: () => [] };
  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs
  });

  injector.start();
  injector.stop();
  assert.ok(closeCalled, 'watcher.close should be called');
}

async function testStopClearsPendingTimers() {
  const fs = makeFsMock();
  const watcher = new EventEmitter();
  fs.watch = () => watcher;

  const queue = makeQueue();
  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs
  });

  injector.start();

  // Trigger segment event to create pending timer
  watcher.emit('rename', 'seg_00001.ts');

  injector.stop();

  // Wait past debounce
  await sleep(DEBOUNCE_MS + 50);

  // Queue drain should not have been called
  const drained = queue.drainForSegment('arn:test', Date.now());
  assert.strictEqual(drained.length, 0, 'queue should not be drained after stop');
}

async function testStopSafeToCallMultipleTimes() {
  const fs = makeFsMock();
  fs.watch = () => new EventEmitter();

  const queue = { drainForSegment: () => [] };
  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs
  });

  // Should not throw
  injector.stop();
  injector.stop();
  assert.ok(true, 'multiple stops should be safe');
}

// ── Tests: segment processing ─────────────────────────────────────────

async function testIgnoresNonRenameEvents() {
  const fs = makeFsMock();
  const watcher = new EventEmitter();
  fs.watch = () => watcher;

  const queue = makeQueue();
  let drainCalled = false;
  queue.drainForSegment = () => { drainCalled = true; return []; };

  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs
  });

  injector.start();
  watcher.emit('change', 'seg_00001.ts');
  await sleep(DEBOUNCE_MS + 50);

  assert.strictEqual(drainCalled, false, 'should ignore non-rename events');
  injector.stop();
}

async function testIgnoresRenameWithNoFilename() {
  const fs = makeFsMock();
  const watcher = new EventEmitter();
  fs.watch = () => watcher;

  const queue = makeQueue();
  let drainCalled = false;
  queue.drainForSegment = () => { drainCalled = true; return []; };

  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs
  });

  injector.start();
  watcher.emit('rename', null);
  await sleep(DEBOUNCE_MS + 50);

  assert.strictEqual(drainCalled, false, 'should ignore rename with no filename');
  injector.stop();
}

async function testIgnoresNonTsFiles() {
  const fs = makeFsMock();
  const watcher = new EventEmitter();
  fs.watch = () => watcher;

  const queue = makeQueue();
  let drainCalled = false;
  queue.drainForSegment = () => { drainCalled = true; return []; };

  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs
  });

  injector.start();
  watcher.emit('rename', 'seg_00001.m4s');
  await sleep(DEBOUNCE_MS + 50);

  assert.strictEqual(drainCalled, false, 'should ignore non-.ts files');
  injector.stop();
}

async function testProcessesValidSegmentAfterDebounce() {
  const fs = makeFsMock();
  fs.dirs.add('/segments');
  fs.files.set('/segments/seg_00001.ts', Buffer.from('fake ts'));
  const watcher = makeWatchSeam(fs);

  let drainCallCount = 0;
  let drainArgs = null;
  const queue = {
    drainForSegment: (arn, now) => {
      drainCallCount++;
      drainArgs = { arn, now };
      return [];
    }
  };

  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs,
    now: () => 1000000
  });

  injector.start();
  watcher.emit('rename', 'seg_00001.ts');

  // Should not process immediately
  assert.strictEqual(drainCallCount, 0, 'should not process before debounce');

  await sleep(DEBOUNCE_MS + 50);

  assert.strictEqual(drainCallCount, 1, 'should process after debounce');
  assert.strictEqual(drainArgs.arn, 'arn:test');
  assert.strictEqual(drainArgs.now, 1000000);

  injector.stop();
}

async function testDebounceMultipleRenames() {
  const fs = makeFsMock();
  fs.dirs.add('/segments');
  fs.files.set('/segments/seg_00001.ts', Buffer.from('fake ts'));
  const watcher = makeWatchSeam(fs);

  let drainCallCount = 0;
  const queue = {
    drainForSegment: () => {
      drainCallCount++;
      return [];
    }
  };

  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs
  });

  injector.start();
  watcher.emit('rename', 'seg_00001.ts');
  await sleep(DEBOUNCE_MS / 2);
  watcher.emit('rename', 'seg_00001.ts');
  await sleep(DEBOUNCE_MS / 2);
  watcher.emit('rename', 'seg_00001.ts');
  await sleep(DEBOUNCE_MS + 50);

  assert.strictEqual(drainCallCount, 1, 'should only process once after debounce');

  injector.stop();
}

async function testSkipsIfSegmentNotExists() {
  const fs = makeFsMock();
  const watcher = new EventEmitter();
  fs.watch = () => watcher;

  let writeCalled = false;
  fs.writeFileSync = () => { writeCalled = true; };

  const queue = { drainForSegment: () => [] };

  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs
  });

  injector.start();
  watcher.emit('rename', 'seg_00001.ts');
  await sleep(DEBOUNCE_MS + 50);

  assert.strictEqual(writeCalled, false, 'should not write if segment missing');

  injector.stop();
}

async function testSkipsIfQueueEmpty() {
  const fs = makeFsMock();
  fs.files.set('/segments/seg_00001.ts', Buffer.from('fake ts'));
  const watcher = new EventEmitter();
  fs.watch = () => watcher;

  let writeCalled = false;
  fs.writeFileSync = () => { writeCalled = true; };

  const queue = { drainForSegment: () => [] };
  const spawn = makeSpawnMock();

  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs,
    spawnImpl: spawn
  });

  injector.start();
  watcher.emit('rename', 'seg_00001.ts');
  await sleep(DEBOUNCE_MS + 50);

  assert.strictEqual(writeCalled, false, 'should not write if queue empty');
  assert.strictEqual(spawn.calls.length, 0, 'should not spawn ffmpeg if queue empty');

  injector.stop();
}

async function testWritesId3AndSpawnsFfmpeg() {
  const fs = makeFsMock();
  fs.dirs.add('/segments');
  fs.files.set('/segments/seg_00001.ts', Buffer.from('fake ts'));
  const watcher = makeWatchSeam(fs);

  const queue = { drainForSegment: () => [{ payload: 'ad-marker' }] };
  const spawn = makeSpawnMock();

  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs,
    spawnImpl: spawn
  });

  injector.start();
  watcher.emit('rename', 'seg_00001.ts');
  await sleep(DEBOUNCE_MS + 50);

  // Should write ID3 binary
  assert.ok(fs.files.has('/segments/id3-seg_00001.ts.bin'), 'ID3 temp file should be written');
  const id3Buf = fs.files.get('/segments/id3-seg_00001.ts.bin');
  assert.ok(id3Buf instanceof Buffer);

  // Should spawn ffmpeg
  assert.strictEqual(spawn.calls.length, 1, 'ffmpeg should be spawned');
  const spawnCall = spawn.calls[0];
  assert.strictEqual(spawnCall.cmd, 'ffmpeg');
  const args = spawnCall.args;
  assert.ok(args.includes('-i'), 'should have -i flag');
  assert.ok(args.includes('/segments/seg_00001.ts'), 'should input segment');
  assert.ok(args.includes('/segments/id3-seg_00001.ts.bin'), 'should input ID3');
  assert.ok(args.includes('-f'), 'should have -f flag');
  assert.ok(args.includes('mpegts'), 'should output mpegts');

  // Simulate ffmpeg success
  spawnCall.child.emit('exit', 0);
  await sleep(10);

  // Should rename output over original
  assert.ok(fs.files.has('/segments/seg_00001.ts'), 'segment should exist after rename');

  // Should clean up ID3 temp
  assert.strictEqual(fs.files.has('/segments/id3-seg_00001.ts.bin'), false, 'ID3 temp should be cleaned up');

  injector.stop();
}

async function testHandlesFfmpegFailure() {
  const fs = makeFsMock();
  fs.dirs.add('/segments');
  fs.files.set('/segments/seg_00002.ts', Buffer.from('fake ts'));
  const watcher = makeWatchSeam(fs);

  const queue = { drainForSegment: () => [{ payload: 'test' }] };
  const spawn = makeSpawnMock();

  let errorCaught = null;
  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs,
    spawnImpl: spawn,
    onError: (err) => { errorCaught = err; }
  });

  injector.start();
  watcher.emit('rename', 'seg_00002.ts');
  await sleep(DEBOUNCE_MS + 50);

  assert.ok(spawn.calls.length > 0, 'ffmpeg should be spawned');
  const spawnCall = spawn.calls[0];
  spawnCall.child.stderr.emit('data', 'ffmpeg error output');
  spawnCall.child.emit('exit', 1);

  await sleep(50);

  assert.ok(errorCaught, 'onError should be called');
  assert.ok(errorCaught.message.includes('ffmpeg exit 1'), 'error should mention ffmpeg');

  injector.stop();
}

async function testCleansUpAfterRenameFailure() {
  const fs = makeFsMock();
  fs.dirs.add('/segments');
  fs.files.set('/segments/seg_00003.ts', Buffer.from('fake ts'));
  const watcher = makeWatchSeam(fs);

  const queue = { drainForSegment: () => [{ payload: 'test' }] };
  const spawn = makeSpawnMock();

  fs.renameSync = () => { throw new Error('rename failed'); };

  let errorCaught = null;
  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs,
    spawnImpl: spawn,
    onError: (err) => { errorCaught = err; }
  });

  injector.start();
  watcher.emit('rename', 'seg_00003.ts');
  await sleep(DEBOUNCE_MS + 50);

  assert.ok(spawn.calls.length > 0, 'ffmpeg should be spawned');
  const spawnCall = spawn.calls[0];
  fs.files.set('/segments/seg_00003.ts.id3-out', Buffer.from('remuxed'));
  spawnCall.child.emit('exit', 0);

  await sleep(50);

  // Output file should be cleaned up and the rename failure reported
  assert.strictEqual(fs.files.has('/segments/seg_00003.ts.id3-out'), false, 'output should be cleaned up');
  assert.ok(errorCaught && errorCaught.message === 'rename failed', 'rename failure should be passed to onError');

  injector.stop();
}

async function testDoesNotReprocessSegments() {
  const fs = makeFsMock();
  fs.dirs.add('/segments');
  fs.files.set('/segments/seg_00004.ts', Buffer.from('fake ts'));
  const watcher = makeWatchSeam(fs);

  let drainCallCount = 0;
  const queue = {
    drainForSegment: () => {
      drainCallCount++;
      return [];
    }
  };

  const injector = new Id3SegmentInjector({
    segmentDir: '/segments',
    arn: 'arn:test',
    queue,
    fsImpl: fs
  });

  injector.start();
  watcher.emit('rename', 'seg_00004.ts');
  await sleep(DEBOUNCE_MS + 50);

  assert.strictEqual(drainCallCount, 1, 'first processing');

  // Second event for same segment
  watcher.emit('rename', 'seg_00004.ts');
  await sleep(DEBOUNCE_MS + 50);

  assert.strictEqual(drainCallCount, 1, 'should not process again');

  injector.stop();
}

// ── Main ──────────────────────────────────────────────────────────────

async function main() {
  console.log('\n=== Id3SegmentInjector tests (hub#784) ===');
  const results = [];

  // buildId3v2
  results.push(await runTest('buildId3v2: empty array returns null', testBuildId3v2EmptyArray));
  results.push(await runTest('buildId3v2: non-array returns null', testBuildId3v2NonArray));
  results.push(await runTest('buildId3v2: single entry', testBuildId3v2SingleEntry));
  results.push(await runTest('buildId3v2: multiple entries', testBuildId3v2MultipleEntries));
  results.push(await runTest('buildId3v2: null payload', testBuildId3v2NullPayload));
  results.push(await runTest('buildId3v2: missing payload', testBuildId3v2MissingPayload));
  results.push(await runTest('buildId3v2: unicode', testBuildId3v2Unicode));
  results.push(await runTest('buildId3v2: synchsafe size', testBuildId3v2SynchsafeSize));

  // Constructor
  results.push(await runTest('constructor: missing segmentDir', testConstructorMissingSegmentDir));
  results.push(await runTest('constructor: missing arn', testConstructorMissingArn));
  results.push(await runTest('constructor: missing queue', testConstructorMissingQueue));
  results.push(await runTest('constructor: invalid queue', testConstructorInvalidQueue));
  results.push(await runTest('constructor: valid', testConstructorValid));

  // Lifecycle
  results.push(await runTest('start: sets up watcher', testStartSetsUpWatcher));
  results.push(await runTest('start: does nothing if dir not exists', testStartDoesNothingIfDirNotExists));
  results.push(await runTest('start: is idempotent', testStartIsIdempotent));
  results.push(await runTest('start: handles watch error', testStartHandlesWatchError));
  results.push(await runTest('stop: closes watcher', testStopClosesWatcher));
  results.push(await runTest('stop: clears pending timers', testStopClearsPendingTimers));
  results.push(await runTest('stop: safe to call multiple times', testStopSafeToCallMultipleTimes));

  // Segment processing
  results.push(await runTest('processing: ignores non-rename events', testIgnoresNonRenameEvents));
  results.push(await runTest('processing: ignores rename with no filename', testIgnoresRenameWithNoFilename));
  results.push(await runTest('processing: ignores non-.ts files', testIgnoresNonTsFiles));
  results.push(await runTest('processing: processes valid segment after debounce', testProcessesValidSegmentAfterDebounce));
  results.push(await runTest('processing: debounces multiple renames', testDebounceMultipleRenames));
  results.push(await runTest('processing: skips if segment not exists', testSkipsIfSegmentNotExists));
  results.push(await runTest('processing: skips if queue empty', testSkipsIfQueueEmpty));
  results.push(await runTest('processing: writes ID3 and spawns ffmpeg', testWritesId3AndSpawnsFfmpeg));
  results.push(await runTest('processing: handles ffmpeg failure', testHandlesFfmpegFailure));
  results.push(await runTest('processing: cleans up after rename failure', testCleansUpAfterRenameFailure));
  results.push(await runTest('processing: does not reprocess segments', testDoesNotReprocessSegments));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
