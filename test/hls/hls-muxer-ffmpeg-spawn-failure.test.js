/**
 * A missing ffmpeg binary must not take the SFU down through HLS.
 *
 * spawn() of a binary that does not exist returns a child process that emits
 * 'error' on the next tick and never 'exit'. HlsMuxer had no 'error'
 * listener, so the event reached uncaughtException and the whole process
 * went with it. Pinned here:
 *   - no uncaught error;
 *   - the channel's HLS session is marked failed and torn down (consumers
 *     and transports closed, not reported running);
 *   - retries back off instead of rebuilding transports every tick or poll.
 *
 * The binary is made "missing" by pointing PATH at an empty directory for
 * the duration of the spawn.
 *
 * Run: node --test test/hls/hls-muxer-ffmpeg-spawn-failure.test.js
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HlsMuxer = require('../../src/hls/HlsMuxer');

const ARN = 'arn:test:ivs:channel/hls-no-ffmpeg';

function makeMuxer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hls-spawn-fail-'));
  const created = { transports: [], consumers: [] };
  const router = {
    id: 'router-test',
    rtpCapabilities: { codecs: [] },
    async createPlainTransport() {
      const t = {
        id: `t-${created.transports.length + 1}`,
        closed: false,
        async connect() {},
        async consume({ producerId }) {
          const c = {
            id: `c-${producerId}`,
            kind: 'audio',
            closed: false,
            producerPaused: false,
            rtpParameters: { codecs: [{ mimeType: 'audio/opus', clockRate: 48000, channels: 2, payloadType: 100 }] },
            async resume() {},
            requestKeyFrame() {},
            close() { this.closed = true; },
          };
          created.consumers.push(c);
          return c;
        },
        close() { this.closed = true; },
      };
      created.transports.push(t);
      return t;
    },
  };
  const muxer = new HlsMuxer({
    router,
    transportManager: { transports: new Map() },
    channelStore: { async get() { return null; } },
    roomManager: { getRoom() { return null; } },
    // An audio producer piped in for the channel is enough to start HLS.
    meshPipeManager: { pipedProducers: new Map([['producer-audio-1', { roomId: ARN, kind: 'audio' }]]) },
    outputDir: tmpDir,
  });
  return { muxer, tmpDir, created };
}

// Run fn with ffmpeg unresolvable on PATH; restore PATH afterwards.
async function withoutFfmpeg(fn) {
  const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'hls-empty-bin-'));
  const savedPath = process.env.PATH;
  process.env.PATH = emptyBin;
  try {
    return await fn();
  } finally {
    process.env.PATH = savedPath;
    fs.rmSync(emptyBin, { recursive: true, force: true });
  }
}

const settle = () => new Promise((r) => setTimeout(r, 50));

describe('HlsMuxer — ffmpeg cannot be spawned', () => {
  it('marks the channel session failed and tears it down without an uncaught error', async () => {
    const { muxer, tmpDir, created } = makeMuxer();
    const uncaught = [];
    const onUncaught = (err) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);
    try {
      await withoutFfmpeg(async () => {
        await muxer.ensureChannel(ARN);
        await settle(); // 'error' is emitted on the next tick
      });

      assert.deepStrictEqual(uncaught, [], 'spawn failure must not reach uncaughtException');
      assert.strictEqual(muxer.isRunning(ARN), false);
      assert.strictEqual(muxer.sessions.has(ARN), false, 'failed session is torn down');
      const failure = muxer.spawnFailure(ARN);
      assert.ok(failure, 'the failure is recorded for the channel');
      assert.strictEqual(failure.count, 1);
      assert.strictEqual(failure.lastError, 'ENOENT');
      assert.ok(created.consumers.every((c) => c.closed), 'consumers closed');
      assert.ok(created.transports.every((t) => t.closed), 'transports closed');
      assert.strictEqual(muxer.transportManager.transports.size, 0, 'transport registry cleaned');
    } finally {
      process.removeListener('uncaughtException', onUncaught);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('backs off: polls and the tick loop do not rebuild the session against a missing binary', async () => {
    const { muxer, tmpDir, created } = makeMuxer();
    try {
      await withoutFfmpeg(async () => {
        await muxer.ensureChannel(ARN);
        await settle();

        // A playlist poll right after: on cooldown, nothing allocated.
        await assert.rejects(muxer.ensureChannel(ARN), (err) => err.code === 'HLS_COOLDOWN');

        // Past the plain 3s cooldown the spawn-failure cooldown still holds.
        muxer._failedAt.set(ARN, Date.now() - 3500);
        assert.ok(muxer._cooldownMs(ARN) > 3500, 'cooldown grows after a spawn failure');
        await assert.rejects(muxer.ensureChannel(ARN), (err) => err.code === 'HLS_COOLDOWN');

        // The tick loop treats the cooldown as non-retryable and drops the
        // wanted bit instead of retrying every tick.
        muxer.requestChannel(ARN);
        await muxer._tick();
        assert.strictEqual(muxer._wantedChannels.has(ARN), false);

        // Once the cooldown has passed, a second failure doubles it again.
        muxer._failedAt.set(ARN, Date.now() - 60_000);
        const before = muxer._cooldownMs(ARN);
        await muxer.ensureChannel(ARN);
        await settle();
        assert.strictEqual(muxer.spawnFailure(ARN).count, 2);
        assert.strictEqual(muxer._cooldownMs(ARN), before * 2);
      });
      assert.strictEqual(created.transports.length, 2, 'one transport per real start attempt, none per poll/tick');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
