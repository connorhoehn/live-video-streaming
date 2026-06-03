// Recording integrity probe (hub#1275).
//
// Runs `ffprobe -v error` against a finalized recording file. A clean exit
// + empty stderr means the file is parseable end-to-end; any error line or
// non-zero exit means the trailing moof is truncated (or some other parse
// failure) and the recording should be flagged for mux-repair.
//
// We also extract the format-level duration so the persisted record can
// report `probedDurationMs` — the last-known-good fragment boundary, which
// is more honest than the wall-clock startedAt→endedAt delta when ffmpeg
// got SIGKILL'd mid-fragment.

'use strict';

const { spawn } = require('child_process');
const log = require('../log').child({ subsystem: 'recording-integrity' });

const DEFAULT_TIMEOUT_MS = 10000;

/**
 * Probe a single recording file. Resolves with:
 *   {
 *     ok: boolean,           // exit=0 AND no -v error output AND not timed-out
 *     exitCode: number,      // -1 when spawn errored or timed out
 *     stderr: string,        // trimmed stderr; non-empty on parse errors
 *     durationMs: number,    // how long the probe itself took (wall-clock)
 *     probedDurationMs?: number, // file's parseable media duration (ms)
 *     timedOut?: boolean,
 *     spawnError?: string,   // ENOENT etc.
 *   }
 *
 * Never throws. A missing ffprobe binary or an unreadable file resolves
 * with ok:false so the caller can downgrade the recording's integrity
 * grade and route it to the repair queue.
 */
function probeRecordingIntegrity(filePath, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;
    let proc;
    try {
      proc = spawn('ffprobe', [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        '-i', filePath,
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      log.warn({ filePath, err: err.message }, 'ffprobe spawn threw synchronously');
      resolve({
        ok: false,
        exitCode: -1,
        stderr: '',
        durationMs: Date.now() - startedAt,
        spawnError: err.message,
      });
      return;
    }

    const finalize = ({ exitCode, timedOut = false, spawnError }) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      const trimmedDuration = stdoutBuf.trim();
      const durationSec = parseFloat(trimmedDuration);
      const probedDurationMs = Number.isFinite(durationSec) && durationSec >= 0
        ? Math.round(durationSec * 1000)
        : undefined;
      const cleanStderr = stderrBuf.trim();
      const ok = !timedOut && !spawnError && exitCode === 0 && cleanStderr === '';
      resolve({
        ok,
        exitCode,
        stderr: cleanStderr,
        durationMs: Date.now() - startedAt,
        probedDurationMs,
        timedOut: !!timedOut,
        spawnError,
      });
    };

    const killTimer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch (_) {}
      finalize({ exitCode: -1, timedOut: true });
    }, timeoutMs);

    if (proc.stdout) proc.stdout.on('data', (d) => { stdoutBuf += d.toString(); });
    if (proc.stderr) proc.stderr.on('data', (d) => { stderrBuf += d.toString(); });
    proc.on('error', (err) => {
      log.warn({ filePath, err: err.message }, 'ffprobe spawn failed');
      finalize({ exitCode: -1, spawnError: err.message });
    });
    proc.on('exit', (exitCode) => {
      finalize({ exitCode: typeof exitCode === 'number' ? exitCode : -1 });
    });
  });
}

/**
 * Probe N files and return the worst-of integrity grade. Order: ok < degraded.
 * (Truncated is a terminal state set by the repair worker, never by the
 * initial probe — so probe results are exactly ok|degraded.)
 *
 * Resolves with:
 *   {
 *     grade: 'ok' | 'degraded' | 'unknown',
 *     // unknown when no probe targets supplied or every probe failed to spawn
 *     // (e.g., ffprobe binary missing in a constrained test env)
 *     results: Array<{ filePath, probe }>,  // per-file probe output
 *     probedDurationMs?: number,            // sum of healthy file durations
 *   }
 */
async function probeAll(filePaths, opts = {}) {
  const targets = (filePaths || []).filter(Boolean);
  if (targets.length === 0) {
    return { grade: 'unknown', results: [], probedDurationMs: undefined };
  }
  const results = [];
  let probedDurationMs;
  let anyProbedOk = false;
  let anyDegraded = false;
  let everySpawnFailed = true;
  for (const filePath of targets) {
    // eslint-disable-next-line no-await-in-loop
    const probe = await probeRecordingIntegrity(filePath, opts);
    results.push({ filePath, probe });
    if (!probe.spawnError) everySpawnFailed = false;
    if (probe.ok) {
      anyProbedOk = true;
      if (typeof probe.probedDurationMs === 'number') {
        probedDurationMs = (probedDurationMs || 0) + probe.probedDurationMs;
      }
    } else {
      anyDegraded = true;
      // Still credit any partial duration we got from a partial parse.
      if (typeof probe.probedDurationMs === 'number') {
        probedDurationMs = (probedDurationMs || 0) + probe.probedDurationMs;
      }
    }
  }
  if (everySpawnFailed) {
    // ffprobe missing — don't gate the recording, fall back to wall-clock.
    return { grade: 'unknown', results, probedDurationMs: undefined };
  }
  if (anyDegraded) return { grade: 'degraded', results, probedDurationMs };
  if (anyProbedOk) return { grade: 'ok', results, probedDurationMs };
  return { grade: 'unknown', results, probedDurationMs };
}

/**
 * Compose-grid extension: detailed per-file probe used by
 * RecordingManager.selectComposeInputs(). Unlike probeRecordingIntegrity
 * (which returns a binary ok/fail), this surfaces stream-level metadata
 * the compose-grid path needs to decide:
 *   - hasVideo / hasAudio — so an audio-only / video-only leg can be
 *     synthesized into the grid with anullsrc / color=black.
 *   - codecVideo / codecAudio — so the caller can log mismatches when
 *     ffmpeg later fails to mux them.
 *   - durationMs — same as probedDurationMs above; renamed for symmetry
 *     with the rest of the compose-grid plumbing.
 *
 * Resolves (never rejects). On any spawn / parse failure:
 *   { ok: false, durationMs: undefined, hasVideo: false, hasAudio: false,
 *     codecVideo: null, codecAudio: null, error: '<reason>' }
 *
 * Uses `ffprobe -print_format json -show_streams -show_format` so we get
 * stream codecs + format-level duration in one shot.
 */
function probeMp4({ file, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    if (!file) {
      resolve({
        ok: false, durationMs: undefined,
        hasVideo: false, hasAudio: false,
        codecVideo: null, codecAudio: null,
        error: 'no file path',
      });
      return;
    }
    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;
    let proc;
    try {
      proc = spawn('ffprobe', [
        '-v', 'error',
        '-print_format', 'json',
        '-show_streams',
        '-show_format',
        '-i', file,
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({
        ok: false, durationMs: undefined,
        hasVideo: false, hasAudio: false,
        codecVideo: null, codecAudio: null,
        error: `spawn: ${err.message}`,
      });
      return;
    }

    const finalize = ({ exitCode, timedOut = false, spawnError }) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      if (timedOut) {
        resolve({
          ok: false, durationMs: undefined,
          hasVideo: false, hasAudio: false,
          codecVideo: null, codecAudio: null,
          error: 'probe timeout',
        });
        return;
      }
      if (spawnError) {
        resolve({
          ok: false, durationMs: undefined,
          hasVideo: false, hasAudio: false,
          codecVideo: null, codecAudio: null,
          error: `spawn: ${spawnError}`,
        });
        return;
      }
      if (exitCode !== 0) {
        resolve({
          ok: false, durationMs: undefined,
          hasVideo: false, hasAudio: false,
          codecVideo: null, codecAudio: null,
          error: `ffprobe exit=${exitCode}: ${(stderrBuf || '').trim().slice(-200)}`,
        });
        return;
      }
      let parsed;
      try { parsed = JSON.parse(stdoutBuf); }
      catch (err) {
        resolve({
          ok: false, durationMs: undefined,
          hasVideo: false, hasAudio: false,
          codecVideo: null, codecAudio: null,
          error: `parse: ${err.message}`,
        });
        return;
      }
      const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
      const v = streams.find((s) => s.codec_type === 'video');
      const a = streams.find((s) => s.codec_type === 'audio');
      const formatDuration = parsed.format && parsed.format.duration;
      const durationSec = parseFloat(formatDuration);
      const durationMs = Number.isFinite(durationSec) && durationSec >= 0
        ? Math.round(durationSec * 1000)
        : undefined;
      resolve({
        ok: true,
        durationMs,
        hasVideo: !!v,
        hasAudio: !!a,
        codecVideo: v ? (v.codec_name || null) : null,
        codecAudio: a ? (a.codec_name || null) : null,
        error: null,
      });
    };

    const killTimer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch (_) {}
      finalize({ exitCode: -1, timedOut: true });
    }, timeoutMs);

    if (proc.stdout) proc.stdout.on('data', (d) => { stdoutBuf += d.toString(); });
    if (proc.stderr) proc.stderr.on('data', (d) => { stderrBuf += d.toString(); });
    proc.on('error', (err) => finalize({ exitCode: -1, spawnError: err.message }));
    proc.on('exit', (exitCode) => finalize({ exitCode: typeof exitCode === 'number' ? exitCode : -1 }));
  });
}

module.exports = {
  probeRecordingIntegrity,
  probeAll,
  probeMp4,
  DEFAULT_TIMEOUT_MS,
};
