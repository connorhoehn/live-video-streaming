/**
 * A recording does not start while the coordination lock cannot be taken.
 *
 * coordination.lock rejects with code LOCK_UNAVAILABLE when Redis is
 * configured but unreachable. startRecording used to treat every lock error
 * as "proceed without the fence", so two pods could both start the same
 * channel's recording. It now refuses with LOCK_UNAVAILABLE and the tick
 * keeps the channel wanted, retrying once the lock is back. stopRecording
 * still proceeds without the lock: drain must be able to stop recordings
 * while Redis is down.
 *
 * Run: node --test test/recording/start-lock-unavailable.test.js
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const RecordingManager = require('../../src/recording/RecordingManager');

const ARN = 'arn:local:ivs:channel/lock-down';

function lockUnavailable() {
  const err = new Error('coordination.lock: redis unavailable');
  err.code = 'LOCK_UNAVAILABLE';
  return err;
}

function manager({ coordination, channelGets, outputDir, producers = 1 }) {
  const mgr = new RecordingManager({
    router: null,
    transportManager: { transports: new Map() },
    channelStore: {
      get: async (arn) => { channelGets.push(arn); return { arn, recordingConfiguration: { enabled: true } }; },
    },
    roomManager: {
      getRoom: () => ({
        participants: new Map(producers > 0
          ? [['p1', { producers: new Map([['prod-1', { id: 'prod-1', kind: 'audio' }]]) }]]
          : []),
      }),
    },
    meshPipeManager: null,
    webhookDispatcher: null,
    coordination,
    uploadRetry: null,
    recordingRepair: null,
    streamEventsHub: null,
    outputDir,
  });
  return mgr;
}

describe('startRecording with the lock backend down', () => {
  it('refuses with LOCK_UNAVAILABLE and never reads the channel or starts media', async () => {
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-down-'));
    try {
      const channelGets = [];
      const coordination = {
        lock: {
          isAvailable: () => true,
          tryAcquire: async () => { throw lockUnavailable(); },
          release: async () => {},
        },
      };
      const mgr = manager({ coordination, channelGets, outputDir });
      await assert.rejects(mgr.startRecording(ARN), (err) => err.code === 'LOCK_UNAVAILABLE');
      assert.deepStrictEqual(channelGets, [], 'did not proceed into the start path');
      assert.strictEqual(mgr.activeRecordings.size, 0);
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it('the tick keeps the channel wanted and retries until the lock is back', async () => {
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-down-'));
    try {
      const channelGets = [];
      let down = true;
      const coordination = {
        lock: {
          isAvailable: () => true,
          tryAcquire: async (id) => { if (down) throw lockUnavailable(); return { lockId: id }; },
          release: async () => {},
        },
      };
      const mgr = manager({ coordination, channelGets, outputDir });
      // Once the lock is back the start path runs; resolve it to a session
      // so the wanted bit clears.
      let starts = 0;
      const realStart = mgr.startRecording.bind(mgr);
      mgr.startRecording = async (arn) => {
        starts += 1;
        if (!down) return { recordingId: 'r' };
        return realStart(arn);
      };
      mgr.requestChannel(ARN);
      await mgr.tick();
      assert.ok(mgr._wantedChannels.has(ARN), 'still wanted after LOCK_UNAVAILABLE');
      down = false;
      await mgr.tick();
      assert.strictEqual(starts, 2);
      assert.ok(!mgr._wantedChannels.has(ARN), 'cleared once started');
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it('other lock errors keep the previous behaviour (proceed without the fence)', async () => {
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-down-'));
    try {
      const channelGets = [];
      const coordination = {
        lock: {
          isAvailable: () => true,
          tryAcquire: async () => { throw new Error('coordination.lock.tryAcquire: clusterAdapter not started'); },
          release: async () => {},
        },
      };
      const mgr = manager({ coordination, channelGets, outputDir, producers: 0 });
      // No producers: the start path runs and stops at NO_PRODUCERS.
      await assert.rejects(mgr.startRecording(ARN), (err) => err.code === 'NO_PRODUCERS');
      assert.deepStrictEqual(channelGets, [ARN]);
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });
});

describe('stopRecording with the lock backend down', () => {
  it('still finalizes the recording (drain must be able to stop it)', async () => {
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-down-'));
    try {
      const coordination = {
        lock: {
          isAvailable: () => true,
          tryAcquire: async () => { throw lockUnavailable(); },
          release: async () => {},
        },
      };
      const mgr = manager({ coordination, channelGets: [], outputDir });
      const persisted = [];
      mgr._persistRecord = async (arn, record) => { persisted.push(record.recordingId); };
      const recordingId = 'rec-lock-down';
      const segDir = mgr.recordingDir(ARN, recordingId);
      fs.mkdirSync(segDir, { recursive: true });
      fs.writeFileSync(path.join(segDir, 'recording_00000.mp4'), Buffer.alloc(2048, 1));
      const proc = new EventEmitter();
      proc.killed = false;
      proc.kill = () => { proc.killed = true; setImmediate(() => { proc.exitCode = 0; proc.emit('exit', 0, null); }); return true; };
      mgr.activeRecordings.set(ARN, {
        recordingId, segDir, sdpPath: path.join(segDir, 'input.sdp'),
        startedAt: new Date(Date.now() - 3000), config: { destination: 'local' },
        backend: { async putFile(key) { return { url: `file:///stored/${key}`, size: 2048 }; } },
        segments: [], uploadInFlight: new Map(), consumers: [], transports: [],
        ffmpegProc: proc, _stopping: false,
      });
      const rec = await mgr.stopRecording(ARN);
      assert.ok(rec, 'finalized');
      assert.deepStrictEqual(persisted, [recordingId]);
      assert.strictEqual(mgr.activeRecordings.size, 0);
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });
});
