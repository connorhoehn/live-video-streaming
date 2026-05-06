/**
 * Unit tests for src/hls/Id3SegmentInjector.js — ID3v2 frame building + segment watcher.
 *
 * Tests cover:
 *   - buildId3v2: synchsafe size encoding, TXXX frame structure, multi-entry handling
 *   - Id3SegmentInjector lifecycle: start/stop, segment debouncing, queue draining
 *   - ffmpeg spawn mocking, file I/O mocking, atomic rename behavior
 *   - Edge cases: empty entries, missing files, ffmpeg failures
 */

'use strict';

const assert = require('assert');
const { Id3SegmentInjector, buildId3v2, DEBOUNCE_MS } = require('../src/hls/Id3SegmentInjector');
const EventEmitter = require('events');

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`✔ ${name}`);
    return true;
  } catch (err) {
    console.error(`✘ ${name}: ${err.message}`);
    if (err.stack) console.error(err.stack);
    return false;
  }
}

// ──────────────────────────────────────────────────────────────────────
// buildId3v2 tests
// ──────────────────────────────────────────────────────────────────────

async function testBuildId3v2SingleEntry() {
  const entries = [{ payload: 'test-payload' }];
  const buf = buildId3v2(entries);

  assert.ok(buf instanceof Buffer);
  // Header: "ID3" + version (0x04, 0x00) + flags (0x00)
  assert.strictEqual(buf.toString('ascii', 0, 3), 'ID3');
  assert.strictEqual(buf[3], 0x04); // version 2.4
  assert.strictEqual(buf[4], 0x00); // revision 0
  assert.strictEqual(buf[5], 0x00); // flags

  // Synchsafe size (4 bytes after version/flags)
  const synchsafeSize = (buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9];
  assert.ok(synchsafeSize > 0, 'synchsafe size should be positive');

  // Frame ID at offset 10: "TXXX"
  assert.strictEqual(buf.toString('ascii', 10, 14), 'TXXX');

  // Frame size (4 bytes after frame ID)
  const frameSize = buf.readUInt32BE(14);
  assert.ok(frameSize > 0);

  // Frame flags (2 bytes)
  assert.strictEqual(buf[18], 0x00);
  assert.strictEqual(buf[19], 0x00);

  // Frame body: encoding byte (0x03 = utf8) + description + 0x00 + value
  assert.strictEqual(buf[20], 0x03); // utf8
  const descEnd = buf.indexOf(0x00, 21);
  const desc = buf.toString('utf8', 21, descEnd);
  assert.strictEqual(desc, 'X-COM-LIVE-VIDEO-PAYLOAD');
  const value = buf.toString('utf8', descEnd + 1, 20 + frameSize);
  assert.strictEqual(value, 'test-payload');
}

async function testBuildId3v2MultipleEntries() {
  const entries = [
    { payload: 'first' },
    { payload: 'second' },
    { payload: 'third' }
  ];
  const buf = buildId3v2(entries);

  assert.ok(buf instanceof Buffer);
  assert.strictEqual(buf.toString('ascii', 0, 3), 'ID3');

  // Should have 3 TXXX frames concatenated
  let offset = 10; // after ID3 header
  let frameCount = 0;
  const expectedPayloads = ['first', 'second', 'third'];

  while (offset < buf.length && frameCount < 3) {
    assert.strictEqual(buf.toString('ascii', offset, offset + 4), 'TXXX');
    const frameSize = buf.readUInt32BE(offset + 4);
    const frameBodyOffset = offset + 10; // frameId(4) + size(4) + flags(2)
    const descEnd = buf.indexOf(0x00, frameBodyOffset + 1);
    const payload = buf.toString('utf8', descEnd + 1, frameBodyOffset + frameSize);
    assert.strictEqual(payload, expectedPayloads[frameCount]);
    offset += 10 + frameSize;
    frameCount++;
  }

  assert.strictEqual(frameCount, 3, 'should have 3 frames');
}

async function testBuildId3v2EmptyPayload() {
  const entries = [{ payload: '' }];
  const buf = buildId3v2(entries);

  assert.ok(buf instanceof Buffer);
  const descEnd = buf.indexOf(0x00, 21);
  const frameSize = buf.readUInt32BE(14);
  const payload = buf.toString('utf8', descEnd + 1, 20 + frameSize);
  assert.strictEqual(payload, '');
}

async function testBuildId3v2MissingPayload() {
  const entries = [{}];
  const buf = buildId3v2(entries);

  assert.ok(buf instanceof Buffer);
  const descEnd = buf.indexOf(0x00, 21);
  const frameSize = buf.readUInt32BE(14);
  const payload = buf.toString('utf8', descEnd + 1, 20 + frameSize);
  assert.strictEqual(payload, ''); // coerced to empty string
}

async function testBuildId3v2Utf8Encoding() {
  const entries = [{ payload: 'Hello 世界 🌍' }];
  const buf = buildId3v2(entries);

  assert.ok(buf instanceof Buffer);
  const descEnd = buf.indexOf(0x00, 21);
  const frameSize = buf.readUInt32BE(14);
  const payload = buf.toString('utf8', descEnd + 1, 20 + frameSize);
  assert.strictEqual(payload, 'Hello 世界 🌍');
}

async function testBuildId3v2EmptyArray() {
  const buf = buildId3v2([]);
  assert.strictEqual(buf, null);
}

async function testBuildId3v2NonArray() {
  const buf = buildId3v2(null);
  assert.strictEqual(buf, null);
}

async function testBuildId3v2SynchsafeSize() {
  const entries = [{ payload: 'x'.repeat(200) }];
  const buf = buildId3v2(entries);

  // Synchsafe integer uses 7 bits per byte (MSB always 0)
  const synchsafeSize = (buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9];

  // Verify each byte has MSB = 0
  assert.strictEqual(buf[6] & 0x80, 0);
  assert.strictEqual(buf[7] & 0x80, 0);
  assert.strictEqual(buf[8] & 0x80, 0);
  assert.strictEqual(buf[9] & 0x80, 0);

  // Frame size should match the synchsafe-decoded size
  const frameSize = buf.readUInt32BE(14);
  const totalFrameSize = 10 + frameSize; // frameId(4) + size(4) + flags(2) + body
  assert.strictEqual(synchsafeSize, totalFrameSize);
}

// ──────────────────────────────────────────────────────────────────────
// Id3SegmentInjector lifecycle tests
// ──────────────────────────────────────────────────────────────────────

async function testConstructorValidation() {
  const queue = { drainForSegment: () => [] };

  try {
    new Id3SegmentInjector({});
    assert.fail('should throw on missing segmentDir');
  } catch (err) {
    assert.match(err.message, /segmentDir required/);
  }

  try {
    new Id3SegmentInjector({ segmentDir: '/tmp' });
    assert.fail('should throw on missing arn');
  } catch (err) {
    assert.match(err.message, /arn required/);
  }

  try {
    new Id3SegmentInjector({ segmentDir: '/tmp', arn: 'arn:test' });
    assert.fail('should throw on missing queue');
  } catch (err) {
    assert.match(err.message, /queue with drainForSegment/);
  }

  // Should succeed with all required params
  const injector = new Id3SegmentInjector({
    segmentDir: '/tmp',
    arn: 'arn:test',
    queue
  });
  assert.ok(injector);
}

async function testStartStopIdempotent() {
  const queue = { drainForSegment: () => [] };
  const fsStub = {
    existsSync: () => true,
    watch: () => ({ close: () => {} })
  };

  const injector = new Id3SegmentInjector({
    segmentDir: '/tmp',
    arn: 'arn:test',
    queue,
    fsImpl: fsStub
  });

  injector.start();
  injector.start(); // second start is no-op
  assert.ok(injector._watcher);

  injector.stop();
  injector.stop(); // second stop is no-op
  assert.strictEqual(injector._watcher, null);
}

async function testStartSkipsIfDirMissing() {
  const queue = { drainForSegment: () => [] };
  const fsStub = {
    existsSync: () => false
  };

  const injector = new Id3SegmentInjector({
    segmentDir: '/tmp/missing',
    arn: 'arn:test',
    queue,
    fsImpl: fsStub
  });

  injector.start();
  assert.strictEqual(injector._watcher, null);
}

async function testSegmentDebouncing() {
  const queue = { drainForSegment: () => [] };
  let watchCallback;
  const fsStub = {
    existsSync: () => true,
    watch: (dir, cb) => {
      watchCallback = cb;
      return { close: () => {} };
    }
  };

  const injector = new Id3SegmentInjector({
    segmentDir: '/tmp',
    arn: 'arn:test',
    queue,
    fsImpl: fsStub
  });

  injector.start();
  assert.strictEqual(injector._pending.size, 0);

  // Trigger multiple rename events for same segment
  watchCallback('rename', 'seg_00001.ts');
  assert.strictEqual(injector._pending.size, 1);

  watchCallback('rename', 'seg_00001.ts');
  watchCallback('rename', 'seg_00001.ts');
  // Should still have only 1 pending timer (debounced)
  assert.strictEqual(injector._pending.size, 1);

  injector.stop();
  assert.strictEqual(injector._pending.size, 0);
}

async function testSegmentFilteringRegex() {
  const queue = { drainForSegment: () => [] };
  let watchCallback;
  const fsStub = {
    existsSync: () => true,
    watch: (dir, cb) => {
      watchCallback = cb;
      return { close: () => {} };
    }
  };

  const injector = new Id3SegmentInjector({
    segmentDir: '/tmp',
    arn: 'arn:test',
    queue,
    fsImpl: fsStub
  });

  injector.start();

  // Valid segment names
  watchCallback('rename', 'seg_00001.ts');
  assert.strictEqual(injector._pending.size, 1);

  // Invalid: wrong extension
  watchCallback('rename', 'seg_00002.m3u8');
  assert.strictEqual(injector._pending.size, 1); // unchanged

  // Invalid: wrong segment name pattern (not seg_*)
  watchCallback('rename', 'other_00003.ts');
  assert.strictEqual(injector._pending.size, 1);

  injector.stop();
}

async function testQueueDraining() {
  let drainCalls = [];
  const queue = {
    drainForSegment: (arn, ts) => {
      drainCalls.push({ arn, ts });
      return [{ payload: 'ad-marker' }];
    }
  };

  const fsStub = {
    existsSync: () => true,
    watch: () => ({ close: () => {} }),
    writeFileSync: () => {},
    unlinkSync: () => {},
    renameSync: () => {}
  };

  let spawnCalls = [];
  const spawnStub = (cmd, args) => {
    spawnCalls.push({ cmd, args });
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => child.emit('exit', 0));
    return child;
  };

  const nowStub = () => 1000000;

  const injector = new Id3SegmentInjector({
    segmentDir: '/tmp',
    arn: 'arn:channel:test',
    queue,
    fsImpl: fsStub,
    spawnImpl: spawnStub,
    now: nowStub
  });

  await injector._processSegment('seg_00001.ts');

  assert.strictEqual(drainCalls.length, 1);
  assert.strictEqual(drainCalls[0].arn, 'arn:channel:test');
  assert.strictEqual(drainCalls[0].ts, 1000000);
  assert.strictEqual(spawnCalls.length, 1);
  assert.ok(spawnCalls[0].args.includes('-i'));
  assert.ok(spawnCalls[0].args.includes('/tmp/seg_00001.ts'));
}

async function testEmptyQueueSkipsFfmpeg() {
  const queue = {
    drainForSegment: () => [] // empty
  };

  const fsStub = {
    existsSync: () => true,
    watch: () => ({ close: () => {} })
  };

  let spawnCalls = [];
  const spawnStub = () => {
    spawnCalls.push(true);
    return new EventEmitter();
  };

  const injector = new Id3SegmentInjector({
    segmentDir: '/tmp',
    arn: 'arn:test',
    queue,
    fsImpl: fsStub,
    spawnImpl: spawnStub
  });

  await injector._processSegment('seg_00001.ts');

  // Should not spawn ffmpeg if queue is empty
  assert.strictEqual(spawnCalls.length, 0);
  assert.ok(injector._processed.has('seg_00001.ts'), 'segment marked as processed');
}

async function testFfmpegFailureHandling() {
  const queue = {
    drainForSegment: () => [{ payload: 'test' }]
  };

  const fsStub = {
    existsSync: () => true,
    watch: () => ({ close: () => {} }),
    writeFileSync: () => {},
    unlinkSync: () => {}
  };

  const spawnStub = () => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      child.stderr.emit('data', Buffer.from('ffmpeg error'));
      child.emit('exit', 1);
    });
    return child;
  };

  let errorCalls = [];
  const onError = (err) => {
    errorCalls.push(err.message);
  };

  const injector = new Id3SegmentInjector({
    segmentDir: '/tmp',
    arn: 'arn:test',
    queue,
    fsImpl: fsStub,
    spawnImpl: spawnStub,
    onError
  });

  try {
    await injector._processSegment('seg_00001.ts');
    assert.fail('should have thrown');
  } catch (err) {
    assert.match(err.message, /ffmpeg exit 1/);
    assert.match(err.message, /ffmpeg error/);
  }
}

async function testAtomicRenameCleanup() {
  const queue = {
    drainForSegment: () => [{ payload: 'test' }]
  };

  let writtenFiles = [];
  let renamedFiles = [];
  let unlinkedFiles = [];

  const fsStub = {
    existsSync: () => true,
    watch: () => ({ close: () => {} }),
    writeFileSync: (path, data) => {
      writtenFiles.push(path);
    },
    renameSync: (oldPath, newPath) => {
      renamedFiles.push({ oldPath, newPath });
    },
    unlinkSync: (path) => {
      unlinkedFiles.push(path);
    }
  };

  const spawnStub = () => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => child.emit('exit', 0));
    return child;
  };

  const injector = new Id3SegmentInjector({
    segmentDir: '/tmp',
    arn: 'arn:test',
    queue,
    fsImpl: fsStub,
    spawnImpl: spawnStub
  });

  await injector._processSegment('seg_00001.ts');

  // Should write ID3 bin file
  assert.strictEqual(writtenFiles.length, 1);
  assert.ok(writtenFiles[0].includes('id3-seg_00001.ts.bin'));

  // Should rename output over original segment
  assert.strictEqual(renamedFiles.length, 1);
  assert.ok(renamedFiles[0].oldPath.includes('seg_00001.ts.id3-out'));
  assert.ok(renamedFiles[0].newPath.includes('seg_00001.ts'));
  assert.ok(!renamedFiles[0].newPath.includes('.id3-out'));

  // Should clean up ID3 bin file
  assert.strictEqual(unlinkedFiles.length, 1);
  assert.ok(unlinkedFiles[0].includes('id3-seg_00001.ts.bin'));
}

async function testProcessedSetPreventsReprocessing() {
  let drainCalls = 0;
  const queue = {
    drainForSegment: () => {
      drainCalls++;
      return [{ payload: 'test' }];
    }
  };

  const fsStub = {
    existsSync: () => true,
    watch: () => ({ close: () => {} }),
    writeFileSync: () => {},
    unlinkSync: () => {},
    renameSync: () => {}
  };

  const spawnStub = () => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => child.emit('exit', 0));
    return child;
  };

  const injector = new Id3SegmentInjector({
    segmentDir: '/tmp',
    arn: 'arn:test',
    queue,
    fsImpl: fsStub,
    spawnImpl: spawnStub
  });

  injector._processed.add('seg_00001.ts');

  // Process same segment again
  let watchCallback;
  fsStub.watch = (dir, cb) => {
    watchCallback = cb;
    return { close: () => {} };
  };

  injector.start();
  watchCallback('rename', 'seg_00001.ts');

  // Should not be in pending (filtered by _processed check)
  assert.strictEqual(injector._pending.size, 0);

  injector.stop();
}

// ──────────────────────────────────────────────────────────────────────
// Runner
// ──────────────────────────────────────────────────────────────────────

(async () => {
  const tests = [
    // buildId3v2
    ['buildId3v2 creates valid ID3v2 header and TXXX frame', testBuildId3v2SingleEntry],
    ['buildId3v2 concatenates multiple TXXX frames', testBuildId3v2MultipleEntries],
    ['buildId3v2 handles empty payload', testBuildId3v2EmptyPayload],
    ['buildId3v2 handles missing payload field', testBuildId3v2MissingPayload],
    ['buildId3v2 encodes utf-8 correctly', testBuildId3v2Utf8Encoding],
    ['buildId3v2 returns null for empty array', testBuildId3v2EmptyArray],
    ['buildId3v2 returns null for non-array input', testBuildId3v2NonArray],
    ['buildId3v2 uses synchsafe integer encoding', testBuildId3v2SynchsafeSize],

    // Id3SegmentInjector lifecycle
    ['constructor validates required params', testConstructorValidation],
    ['start/stop are idempotent', testStartStopIdempotent],
    ['start skips if segment dir missing', testStartSkipsIfDirMissing],
    ['segment processing is debounced', testSegmentDebouncing],
    ['segment filtering regex rejects non-ts files', testSegmentFilteringRegex],
    ['queue draining passes arn and timestamp', testQueueDraining],
    ['empty queue skips ffmpeg spawn', testEmptyQueueSkipsFfmpeg],
    ['ffmpeg failure throws error', testFfmpegFailureHandling],
    ['atomic rename and cleanup executed', testAtomicRenameCleanup],
    ['processed set prevents reprocessing', testProcessedSetPreventsReprocessing]
  ];

  let passed = 0;
  for (const [name, fn] of tests) {
    if (await runTest(name, fn)) passed++;
  }

  console.log(`\n${passed}/${tests.length} tests passed`);
  process.exit(passed === tests.length ? 0 : 1);
})();
