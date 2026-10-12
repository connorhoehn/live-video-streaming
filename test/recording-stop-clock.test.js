const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const RecordingManager = require('../src/recording/RecordingManager');

for (const mode of ['multi-leg', 'single-process']) {
  test(`${mode}: media clock excludes ffmpeg shutdown and upload latency`, async t => {
    const stoppedAt = Date.parse('2026-10-12T12:00:30.000Z');
    t.mock.timers.enable({ apis: ['Date'], now: stoppedAt });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recording-stop-clock-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const proc = new EventEmitter();
    proc.killed = false;
    proc.kill = () => { proc.killed = true; };
    let releaseUpload;
    const upload = new Promise(resolve => { releaseUpload = resolve; });
    const activeLeg = { leg: { legId: 'active', participantId: 'one', videoProducerId: 'video' },
      startedAt: stoppedAt - 30_000, proc, outFile: null };
    const departedLeg = { leg: { legId: 'departed', participantId: 'two', videoProducerId: 'video-2' },
      startedAt: stoppedAt - 30_000, endedAt: stoppedAt - 5_000, endReason: 'producer-closed', outFile: null };
    const session = {
      recordingId: 'owned-clock', startedAt: new Date(stoppedAt - 30_000), config: { destination: 'local', transcribe: false },
      segDir: dir, sdpPath: path.join(dir, 'input.sdp'), segments: mode === 'single-process' ? [{ file: 'saved.mp4', size: 5_000 }] : [],
      uploadInFlight: new Map([['pending', upload]]), consumers: [], transports: [], participantEvents: [],
      ...(mode === 'multi-leg' ? { legSessions: [activeLeg, departedLeg] } : { ffmpegProc: proc }),
    };
    const completed = [];
    const manager = Object.assign(Object.create(RecordingManager.prototype), {
      activeRecordings: new Map([['owned-channel', session]]), outputDir: dir,
      transportManager: { transports: new Map() }, _persistRecord: async () => {}, _emitStateChange: () => {},
      webhookDispatcher: { emit: async (_arn, type, body) => { if (type === 'recording.completed') completed.push(body); } },
    });
    const stopping = manager.stopRecording('owned-channel');
    assert.equal(proc.killed, true);
    // The media has stopped, but a blocked demuxer needs ten seconds to exit.
    t.mock.timers.setTime(stoppedAt + 10_000);
    proc.exitCode = 0; proc.emit('exit', 0);
    await new Promise(resolve => setImmediate(resolve));
    // Upload latency is also operational work, not recorded media time.
    t.mock.timers.setTime(stoppedAt + 17_000); releaseUpload();
    const record = await stopping;
    assert.equal(record.endedAt, new Date(stoppedAt).toISOString());
    assert.equal(record.durationMs, 30_000);
    assert.equal(completed[0].endedAt, record.endedAt);
    assert.equal(completed[0].durationMs, record.durationMs);
    if (mode === 'multi-leg') {
      assert.equal(record.timeline.durationMs, 30_000);
      assert.equal(record.tracks[0].endedAtMs, 30_000);
      assert.equal(record.tracks[1].endedAtMs, 25_000);
      assert.equal(record.tracks[1].endReason, 'producer-closed');
      assert.equal(record.timeline.participantEvents.find(event => event.legId === 'active').tsMs, 30_000);
    }
  });
}
