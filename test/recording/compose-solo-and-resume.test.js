/**
 * Regression tests for the two root causes behind "Playback error." on
 * almost every recording:
 *
 *   RC1 — solo recordings were orphaned. Compose required >= 2 legs, so a
 *         one-participant call produced no composed.mp4 and nothing that
 *         referenced its peer_leg-001.mp4. The playback URL derivation
 *         (composedSegment.key -> segments[0].key -> literal
 *         'composed.mp4') therefore resolved to a file that never existed.
 *
 *   RC2 — 'queued' was terminal in practice. Compose is fire-and-forget
 *         after _persistRecord, and nothing ever re-drove it, so any
 *         restart mid-job stranded the recording permanently.
 *
 * These tests assert the FIXES, so each one goes red if the corresponding
 * change is reverted:
 *   - runComposeJob composing a single kept leg           (RC1)
 *   - findStrandedComposeJobs / resumeStrandedComposeJobs (RC2)
 *   - the on-disk record.json fallback in updateComposedSegment, which is
 *     what lets a Redis-less repair pass persist its result at all
 *   - the windowed 'degraded' bar being the planned window duration
 *     rather than the recording's wall-clock duration
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const RecordingManager = require('../../src/recording/RecordingManager');

function makeManager(tmpDir) {
  return new RecordingManager({
    router: null,
    transportManager: null,
    channelStore: null,
    roomManager: null,
    meshPipeManager: null,
    webhookDispatcher: null,
    coordination: null,
    uploadRetry: null,
    recordingRepair: null,
    streamEventsHub: null,
    outputDir: tmpDir,
  });
}

// ffmpeg stand-in: creates every `-o`-style output path it is handed so the
// windowed pre-pass + final mux both look like they produced files.
function makeMockSpawn({ code = 0 } = {}) {
  return function (_cmd, args) {
    const proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    proc.killed = false;
    setImmediate(() => {
      try { proc.stderr.emit('data', Buffer.from('time=00:00:02.00 frame=60\n')); } catch (_) {}
      if (code === 0) {
        const out = args[args.length - 1];
        if (typeof out === "string" && /\.(mp4|m4a)(\.tmp-[\w-]+)?$/.test(out)) {
          try { fs.writeFileSync(out, Buffer.alloc(4096, 0xcd)); } catch (_) {}
        }
      }
      proc.exitCode = code;
      proc.emit('exit', code, null);
    });
    return proc;
  };
}

function mkRec(root, arn, recordingId, { legs = 1, record = null, legBytes = 8192 } = {}) {
  const safe = arn.replace(/[^a-zA-Z0-9._-]/g, '_');
  const segDir = path.join(root, safe, recordingId);
  fs.mkdirSync(segDir, { recursive: true });
  const tracks = [];
  for (let i = 1; i <= legs; i++) {
    const legId = `leg-${String(i).padStart(3, '0')}`;
    const file = path.join(segDir, `peer_${legId}.mp4`);
    fs.writeFileSync(file, Buffer.alloc(legBytes, 0xab));
    tracks.push({ legId, file, key: `${safe}/${recordingId}/peer_${legId}.mp4`, size: legBytes, startedAtMs: 0, endedAtMs: 5000 });
  }
  const rec = Object.assign({
    recordingId, arn, path: segDir, segments: [], tracks,
    durationMs: 5000,
    timeline: { version: 1, durationMs: 5000, participantEvents: [], stateEvents: [], audioActivity: null },
  }, record || {});
  fs.writeFileSync(path.join(segDir, 'record.json'), JSON.stringify(rec));
  return { segDir, record: rec, tracks };
}

const okProbe = async () => ({ ok: true, hasVideo: true, hasAudio: true, durationMs: 5000, codecVideo: 'h264', codecAudio: 'aac' });

describe('RC1 — a single leg composes (solo recordings are playable)', () => {
  it('runComposeJob produces composed.mp4 from ONE kept leg', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-compose-'));
    try {
      const mgr = makeManager(tmp);
      mgr._probeComposedDurationMs = async () => 5000;
      const arn = 'arn:local:ivs:channel/solo-1';
      const { segDir, tracks } = mkRec(tmp, arn, 'rec-solo', { legs: 1 });

      const res = await mgr.runComposeJob({
        arn, recordingId: 'rec-solo', segDir,
        candidates: [{ legId: 'leg-001', file: tracks[0].file }],
        tracks, recordingDurationMs: 5000,
        jobId: 'job-solo', probeFn: okProbe, spawnFn: makeMockSpawn({ code: 0 }),
      });

      assert.strictEqual(res.ok, true, 'single-leg compose must succeed');
      assert.strictEqual(res.report.gridCols, 1, 'one leg -> 1x1 canvas');
      assert.strictEqual(res.report.gridRows, 1);
      assert.ok(fs.existsSync(path.join(segDir, 'composed.mp4')),
        'composed.mp4 must exist — it is the file the playback URL resolves to');
      assert.strictEqual(res.composedSegment.legCount, 1);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('still refuses when NOTHING is viable (kept.length === 0)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-nvi-'));
    try {
      const mgr = makeManager(tmp);
      const arn = 'arn:local:ivs:channel/solo-2';
      const { segDir } = mkRec(tmp, arn, 'rec-nvi', { legs: 0 });
      await assert.rejects(
        mgr.runComposeJob({
          arn, recordingId: 'rec-nvi', segDir,
          candidates: [{ legId: 'leg-001', file: path.join(segDir, 'nope.mp4') }],
          jobId: 'job-nvi', probeFn: okProbe, spawnFn: makeMockSpawn({ code: 0 }),
        }),
        (err) => err.code === 'NoViableInputs',
      );
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe('RC2 — stranded compose jobs are found and re-driven', () => {
  it('findStrandedComposeJobs picks up queued/skipped records with media and skips the rest', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stranded-scan-'));
    try {
      const mgr = makeManager(tmp);
      mkRec(tmp, 'arn:local:ivs:channel/a', 'rec-queued', { legs: 2, record: { composeStatus: 'queued' } });
      mkRec(tmp, 'arn:local:ivs:channel/b', 'rec-skipped', { legs: 1, record: { composeStatus: 'skipped' } });
      mkRec(tmp, 'arn:local:ivs:channel/c', 'rec-ok', { legs: 2, record: { composeStatus: 'ok' } });
      // Already composed → nothing to do even though status says queued.
      const done = mkRec(tmp, 'arn:local:ivs:channel/d', 'rec-done', { legs: 2, record: { composeStatus: 'queued' } });
      fs.writeFileSync(path.join(done.segDir, 'composed.mp4'), Buffer.alloc(1024));
      // Media-less: zero-byte legs, nothing recoverable.
      mkRec(tmp, 'arn:local:ivs:channel/e', 'rec-empty', { legs: 1, legBytes: 0, record: { composeStatus: 'queued' } });
      // Synthetic fixture — must never be attempted.
      mkRec(tmp, 'arn:smoke:channel/f', 'smoke-doc-1', { legs: 1, record: { composeStatus: 'queued' } });

      const { jobs, counts } = mgr.findStrandedComposeJobs({ statuses: ['queued', 'skipped'] });
      const ids = jobs.map((j) => j.recordingId).sort();
      assert.deepStrictEqual(ids, ['rec-queued', 'rec-skipped']);
      assert.strictEqual(counts.alreadyComposed, 1);
      assert.strictEqual(counts.otherStatus, 1, 'composeStatus=ok is not stranded');
      assert.strictEqual(counts.noMedia, 1, 'zero-byte legs are unrecoverable, not stranded');
      assert.ok(counts.fixture >= 1, 'smoke-* fixtures excluded');
      // The ARN must survive the lossy arnSafe() dir encoding.
      assert.strictEqual(jobs.find((j) => j.recordingId === 'rec-queued').arn, 'arn:local:ivs:channel/a');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('resumeStrandedComposeJobs composes the backlog and is idempotent on a second pass', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stranded-run-'));
    try {
      const mgr = makeManager(tmp);
      mgr._probeComposedDurationMs = async () => 5000;
      mgr.runComposeJob = ((orig) => function (opts) {
        return orig.call(this, { ...opts, probeFn: okProbe, spawnFn: makeMockSpawn({ code: 0 }) });
      })(mgr.runComposeJob);

      const a = mkRec(tmp, 'arn:local:ivs:channel/a', 'rec-1', { legs: 2, record: { composeStatus: 'queued' } });
      const b = mkRec(tmp, 'arn:local:ivs:channel/b', 'rec-2', { legs: 1, record: { composeStatus: 'skipped' } });

      const first = await mgr.resumeStrandedComposeJobs({ statuses: ['queued', 'skipped'] });
      assert.strictEqual(first.summary.attempted, 2);
      assert.strictEqual(first.summary.recovered + first.summary.degraded, 2);
      assert.ok(fs.existsSync(path.join(a.segDir, 'composed.mp4')));
      assert.ok(fs.existsSync(path.join(b.segDir, 'composed.mp4')));

      // Idempotent: nothing left to do.
      const second = await mgr.resumeStrandedComposeJobs({ statuses: ['queued', 'skipped'] });
      assert.strictEqual(second.summary.attempted, 0, 'second pass must be a no-op');
      assert.strictEqual(second.summary.alreadyComposed, 2);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('stamps composeStatus=failed on an unrecoverable record so it is not retried forever', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stranded-fail-'));
    try {
      const mgr = makeManager(tmp);
      const r = mkRec(tmp, 'arn:local:ivs:channel/a', 'rec-bad', { legs: 1, record: { composeStatus: 'queued' } });
      // Every probe fails and the repair re-mux produces nothing → NoViableInputs.
      mgr.runComposeJob = ((orig) => function (opts) {
        return orig.call(this, { ...opts, probeFn: async () => ({ ok: false, error: 'corrupt' }), spawnFn: makeMockSpawn({ code: 1 }) });
      })(mgr.runComposeJob);

      const res = await mgr.resumeStrandedComposeJobs({ statuses: ['queued'] });
      assert.strictEqual(res.summary.failed, 1);
      const after = JSON.parse(fs.readFileSync(path.join(r.segDir, 'record.json'), 'utf8'));
      assert.strictEqual(after.composeStatus, 'failed');

      const again = await mgr.resumeStrandedComposeJobs({ statuses: ['queued'] });
      assert.strictEqual(again.summary.attempted, 0, 'failed records must not be retried');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe('updateComposedSegment — on-disk fallback when Redis has no row', () => {
  it('rewrites record.json even with no channelStore/Redis at all', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ucs-disk-'));
    try {
      const mgr = makeManager(tmp);
      const arn = 'arn:local:ivs:channel/x';
      const { segDir } = mkRec(tmp, arn, 'rec-x', { legs: 1, record: { composeStatus: 'queued' } });

      const ok = await mgr.updateComposedSegment(arn, 'rec-x',
        { key: 'k', url: 'file:///c.mp4', size: 10 }, 'ok', { note: 1 });
      assert.strictEqual(ok, true, 'must report success via the disk path');

      const after = JSON.parse(fs.readFileSync(path.join(segDir, 'record.json'), 'utf8'));
      assert.strictEqual(after.composeStatus, 'ok');
      assert.strictEqual(after.composedSegment.key, 'k');
      assert.ok(after.composeUpdatedAt);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe("'degraded' is graded against the PLANNED window duration", () => {
  it('a call where a participant left early is ok, not degraded', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'degr-bar-'));
    try {
      const mgr = makeManager(tmp);
      const arn = 'arn:local:ivs:channel/d';
      const { segDir, tracks } = mkRec(tmp, arn, 'rec-d', { legs: 1 });
      // Leg present for only 2s of a 20s recording — the other 18s is dead
      // air that computePresenceWindows drops on purpose.
      tracks[0].startedAtMs = 0;
      tracks[0].endedAtMs = 2000;
      mgr._probeComposedDurationMs = async () => 1950; // ~ the planned 2000ms

      const res = await mgr.runComposeJob({
        arn, recordingId: 'rec-d', segDir,
        candidates: [{ legId: 'leg-001', file: tracks[0].file }],
        tracks, recordingDurationMs: 20000,
        jobId: 'job-d', probeFn: okProbe, spawnFn: makeMockSpawn({ code: 0 }),
      });

      assert.strictEqual(res.composeStatus, 'ok',
        'trimmed dead air is not degradation — grade against planned windows');
      assert.strictEqual(res.report.expectedDurationMs, 2000);
      assert.strictEqual(res.report.recordingDurationMs, 20000);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('a genuinely truncated output IS degraded', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'degr-trunc-'));
    try {
      const mgr = makeManager(tmp);
      const arn = 'arn:local:ivs:channel/t';
      const { segDir, tracks } = mkRec(tmp, arn, 'rec-t', { legs: 1 });
      tracks[0].startedAtMs = 0;
      tracks[0].endedAtMs = 5000;
      mgr._probeComposedDurationMs = async () => 1000; // 20% of the planned 5000ms

      const res = await mgr.runComposeJob({
        arn, recordingId: 'rec-t', segDir,
        candidates: [{ legId: 'leg-001', file: tracks[0].file }],
        tracks, recordingDurationMs: 5000,
        jobId: 'job-t', probeFn: okProbe, spawnFn: makeMockSpawn({ code: 0 }),
      });
      assert.strictEqual(res.composeStatus, 'degraded');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});
