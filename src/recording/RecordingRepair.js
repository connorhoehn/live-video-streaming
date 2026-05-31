// Recording mux-repair queue (hub#1275).
//
// Background: when ffmpeg gets SIGKILL'd mid-fragment (heavy load, slow disk),
// the trailing moof of the recording mp4 is truncated. The integrity probe
// catches this and grades the recording `degraded`. This module owns the
// background re-mux pass that tries to upgrade `degraded` back to `ok`:
// a clean `ffmpeg -c copy -movflags +faststart` rebuilds the trailing index
// and (on success) the recording's `integrity` flips and consumers can stop
// rendering the "this recording may be incomplete" warning badge.
//
// On repair failure after maxAttempts the recording stays at `truncated` and
// the queue gives up — playback still works (fragmented mp4 is independently
// readable per moof) but FE surfaces the warning permanently.
//
// Distinct from `recording-upload-retry` (which retries cloud-storage PUTs).
// Same shape: Redis-backed queue, periodic drain, exponential backoff, callers
// supply the actual repair function via .start(repairFn).
//
// Wire:
//   const repair = new RecordingRepair({ redisMesh, nodeId });
//   repair.start(async (entry) => doRepair(entry));   // see src/app.js
//   await repair.enqueue({ arn, recordingId, localPath, destination, s3Key });
//   ...
//   repair.stop();

'use strict';

const clusterMetrics = require('../observability/cluster-metrics');
const log = require('../log').child({ subsystem: 'recording-repair' });

const QUEUE_KEY = 'recording-repair';
// Repair is best-effort and not user-visible during the retry window — back
// off harder than upload-retry so we don't hammer ffmpeg under load. ms.
const BACKOFF_MS = [10000, 30000, 90000, 300000, 900000];

class RecordingRepair {
  constructor({ redisMesh, nodeId, intervalMs = 60000, maxAttempts = 3, onTerminal = null } = {}) {
    this.redisMesh = redisMesh || null;
    this.nodeId = nodeId || null;
    this.intervalMs = intervalMs;
    this.maxAttempts = maxAttempts;
    // onTerminal: (arn, recordingId, integrity) => Promise. Invoked when a
    // queue entry reaches a terminal state — either the repair worker
    // gave up (`truncated`) or the maxAttempts ceiling was hit
    // (`truncated`). Callers wire this to RecordingManager.markRecordingIntegrity
    // so the persisted record reflects the final state and listRecordings
    // shows the right badge. Always called best-effort, errors swallowed.
    this._onTerminal = typeof onTerminal === 'function' ? onTerminal : null;
    this._timer = null;
    this._repairFn = null;
    this._draining = false;
  }

  _client() {
    const r = this.redisMesh;
    if (!r || !r.connected || !r.client) return null;
    return r.client;
  }

  /**
   * Push a new repair entry. Called by RecordingManager immediately after
   * persistRecord when the integrity probe returns `degraded`.
   *
   * Shape:
   *   { arn, recordingId, localPath, destination, s3Key, integrity,
   *     probedDurationMs, attempts, nextAttemptAt, nodeId, enqueuedAt }
   */
  async enqueue({ arn, recordingId, localPath, destination, s3Key, integrity = 'degraded', probedDurationMs }) {
    const client = this._client();
    if (!client) {
      log.warn({ arn, recordingId }, 'enqueue skipped — redis unavailable');
      return false;
    }
    const entry = {
      arn, recordingId, localPath, destination, s3Key, integrity, probedDurationMs,
      attempts: 0,
      nextAttemptAt: Date.now() + BACKOFF_MS[0],
      nodeId: this.nodeId,
      enqueuedAt: Date.now(),
    };
    try {
      await client.rPush(QUEUE_KEY, JSON.stringify(entry));
      log.info({ arn, recordingId, integrity, probedDurationMs }, 'recording enqueued for mux-repair');
      return true;
    } catch (err) {
      log.error({ arn, recordingId, err: err.message }, 'enqueue failed');
      return false;
    }
  }

  /**
   * Start the periodic drain. `repairFn` is `(entry) => Promise<RepairResult>`
   * where `RepairResult = { repaired: bool, finalIntegrity?: 'ok' | 'truncated', message?: string }`.
   *
   * A thrown error counts as a transient failure (retry with backoff).
   * Resolving with `repaired:false` is treated as a terminal "gave up" —
   * the recording flips to `truncated` and the entry is dropped.
   */
  start(repairFn) {
    if (this._timer) return;
    if (typeof repairFn !== 'function') {
      throw new Error('RecordingRepair.start requires a repairFn');
    }
    this._repairFn = repairFn;
    this._timer = setInterval(() => {
      this._drain().catch(err => log.error({ err: err.message }, 'drain failed'));
    }, this.intervalMs);
    log.info({ intervalMs: this.intervalMs, maxAttempts: this.maxAttempts }, 'repair queue started');
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this._repairFn = null;
  }

  async _notifyTerminal(entry, integrity) {
    if (!this._onTerminal) return;
    try {
      await this._onTerminal(entry.arn, entry.recordingId, integrity);
    } catch (err) {
      log.warn({
        arn: entry.arn, recordingId: entry.recordingId, integrity, err: err.message,
      }, 'onTerminal hook threw');
    }
  }

  /**
   * Drain pass. Pops every entry that's due, attempts the repair, and
   * re-queues with backoff on transient failure. Mirrors recording-upload-retry's
   * draining strategy to keep operational reasoning identical across the
   * two queues.
   */
  async _drain() {
    if (this._draining) return;
    this._draining = true;
    try {
      const client = this._client();
      if (!client || !this._repairFn) return;
      let len = 0;
      try { len = await client.lLen(QUEUE_KEY); } catch (_) { return; }
      for (let i = 0; i < len; i++) {
        const raw = await client.lPop(QUEUE_KEY);
        if (!raw) break;
        let entry;
        try { entry = JSON.parse(raw); }
        catch (err) {
          log.warn({ err: err.message }, 'dropping malformed entry');
          continue;
        }
        const now = Date.now();
        if (entry.nextAttemptAt && entry.nextAttemptAt > now) {
          // Not yet due — push back at the tail unchanged.
          try { await client.rPush(QUEUE_KEY, raw); } catch (_) {}
          continue;
        }
        try {
          const result = await this._repairFn(entry);
          if (result && result.repaired) {
            clusterMetrics.incRecordingRepair('success');
            log.info({
              arn: entry.arn, recordingId: entry.recordingId,
              attempts: entry.attempts + 1,
            }, 'mux-repair succeeded');
          } else {
            // repairFn explicitly gave up (not a thrown error) — recording is
            // unrepairable, flip to truncated and stop retrying.
            clusterMetrics.incRecordingRepair('exhausted');
            log.warn({
              arn: entry.arn, recordingId: entry.recordingId,
              attempts: entry.attempts + 1,
              message: result && result.message,
            }, 'mux-repair gave up — recording marked truncated');
            await this._notifyTerminal(entry, 'truncated');
          }
        } catch (err) {
          const nextAttempts = (entry.attempts || 0) + 1;
          if (nextAttempts >= this.maxAttempts) {
            clusterMetrics.incRecordingRepair('exhausted');
            log.error({
              arn: entry.arn, recordingId: entry.recordingId,
              attempts: nextAttempts, err: err.message,
            }, 'mux-repair exhausted — recording stays truncated');
            await this._notifyTerminal(entry, 'truncated');
            continue;
          }
          const backoff = BACKOFF_MS[Math.min(nextAttempts, BACKOFF_MS.length - 1)];
          const next = {
            ...entry,
            attempts: nextAttempts,
            nextAttemptAt: Date.now() + backoff,
          };
          clusterMetrics.incRecordingRepair('fail');
          try { await client.rPush(QUEUE_KEY, JSON.stringify(next)); }
          catch (e) {
            log.error({ err: e.message, recordingId: entry.recordingId }, 're-enqueue failed');
          }
          log.warn({
            arn: entry.arn, recordingId: entry.recordingId,
            attempts: nextAttempts, backoffMs: backoff, err: err.message,
          }, 'mux-repair failed — re-queued');
        }
      }
    } finally {
      this._draining = false;
    }
  }
}

module.exports = RecordingRepair;
module.exports.QUEUE_KEY = QUEUE_KEY;
module.exports.BACKOFF_MS = BACKOFF_MS;
