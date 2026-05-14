// Durable recording-upload retry queue (Block 22).
//
// Background: `RecordingManager._uploadSegment` previously failed the S3 PUT
// once, logged, and abandoned the segment. The local file stayed parked under
// `seenFiles` and was silently lost on pod termination. This module wraps the
// upload call in a Redis-backed retry queue so transient failures (S3 5xx,
// throttling, brief network blips) get retried with exponential backoff and
// survive pod restarts.
//
// Cross-pod hand-off (distributed-core HintedHandoffQueue) is intentionally
// out of scope here — single-node persistence covers the common case and the
// failure modes (5xx, throttling) without the cross-repo dep. See the
// researcher's audit for the heavier follow-up plan.
//
// Wire:
//   const retry = new RecordingUploadRetry({ redisMesh, nodeId });
//   retry.start(async (entry) => backend.putFile(entry.s3Key, entry.localPath, 'video/mp4'));
//   await retry.enqueue({ arn, recordingId, localPath, s3Bucket, s3Key });
//   ...
//   retry.stop();

const clusterMetrics = require('../observability/cluster-metrics');
const log = require('../log').child({ subsystem: 'recording-upload-retry' });

const QUEUE_KEY = 'recording-upload-retry';
// Exponential backoff schedule in ms: 5s, 15s, 45s, 135s, 405s.
// Indexed by `attempts` (0 = first failure → 5s before retry).
const BACKOFF_MS = [5000, 15000, 45000, 135000, 405000];

class RecordingUploadRetry {
  constructor({ redisMesh, nodeId, intervalMs = 30000, maxAttempts = 5 } = {}) {
    this.redisMesh = redisMesh || null;
    this.nodeId = nodeId || null;
    this.intervalMs = intervalMs;
    this.maxAttempts = maxAttempts;
    this._timer = null;
    this._uploadFn = null;
    this._draining = false;
  }

  _client() {
    const r = this.redisMesh;
    if (!r || !r.connected || !r.client) return null;
    return r.client;
  }

  /**
   * Push a new retry entry. Called by RecordingManager on the FIRST upload
   * failure — the periodic drain takes over after that.
   *
   * Shape: { arn, recordingId, localPath, s3Bucket, s3Key, attempts,
   *          nextAttemptAt, nodeId, enqueuedAt }
   */
  async enqueue({ arn, recordingId, localPath, s3Bucket, s3Key }) {
    const client = this._client();
    if (!client) {
      log.warn({ arn, s3Key }, 'enqueue skipped — redis unavailable');
      return false;
    }
    const entry = {
      arn, recordingId, localPath, s3Bucket, s3Key,
      attempts: 0,
      nextAttemptAt: Date.now() + BACKOFF_MS[0],
      nodeId: this.nodeId,
      enqueuedAt: Date.now(),
    };
    try {
      await client.rPush(QUEUE_KEY, JSON.stringify(entry));
      log.info({ arn, recordingId, s3Key, attempts: entry.attempts, nextAttemptAt: entry.nextAttemptAt }, 'enqueued for retry');
      return true;
    } catch (err) {
      log.error({ arn, s3Key, err: err.message }, 'enqueue failed');
      return false;
    }
  }

  /**
   * Start the periodic drain. `uploadFn` is `(entry) => Promise<void>`;
   * throw on failure → entry stays in queue with attempts+1.
   */
  start(uploadFn) {
    if (this._timer) return;
    if (typeof uploadFn !== 'function') {
      throw new Error('RecordingUploadRetry.start requires an uploadFn');
    }
    this._uploadFn = uploadFn;
    this._timer = setInterval(() => {
      this._drain().catch(err => log.error({ err: err.message }, 'drain failed'));
    }, this.intervalMs);
    log.info({ intervalMs: this.intervalMs, maxAttempts: this.maxAttempts }, 'retry queue started');
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this._uploadFn = null;
  }

  /**
   * Drain pass: pop each entry once. If it's due, attempt the upload; on
   * failure, increment `attempts` and re-push with a fresh `nextAttemptAt`.
   * If not yet due, push back unchanged at the tail. After `maxAttempts`
   * the entry is dropped (counter: result=dropped).
   *
   * We pop a known-bounded number of entries per pass (snapshot length at
   * start) so a single drain can't loop forever on the same not-yet-due
   * entries.
   */
  async _drain() {
    if (this._draining) return; // serialize
    this._draining = true;
    try {
      const client = this._client();
      if (!client || !this._uploadFn) return;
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
          // Not yet due — re-push at the tail unchanged.
          try { await client.rPush(QUEUE_KEY, raw); } catch (_) {}
          continue;
        }
        try {
          await this._uploadFn(entry);
          clusterMetrics.incRecordingUploadRetry('success');
          log.info({
            arn: entry.arn, recordingId: entry.recordingId, s3Key: entry.s3Key,
            attempts: entry.attempts + 1,
          }, 'retry succeeded');
        } catch (err) {
          const nextAttempts = (entry.attempts || 0) + 1;
          if (nextAttempts >= this.maxAttempts) {
            clusterMetrics.incRecordingUploadRetry('dropped');
            log.error({
              arn: entry.arn, recordingId: entry.recordingId, s3Key: entry.s3Key,
              attempts: nextAttempts, err: err.message,
            }, 'retry exhausted — dropping');
            continue;
          }
          const backoff = BACKOFF_MS[Math.min(nextAttempts, BACKOFF_MS.length - 1)];
          const next = {
            ...entry,
            attempts: nextAttempts,
            nextAttemptAt: Date.now() + backoff,
          };
          clusterMetrics.incRecordingUploadRetry('fail');
          try { await client.rPush(QUEUE_KEY, JSON.stringify(next)); }
          catch (e) {
            log.error({ err: e.message, s3Key: entry.s3Key }, 're-enqueue failed');
          }
          log.warn({
            arn: entry.arn, recordingId: entry.recordingId, s3Key: entry.s3Key,
            attempts: nextAttempts, backoffMs: backoff, err: err.message,
          }, 'retry failed — re-queued');
        }
      }
    } finally {
      this._draining = false;
    }
  }
}

module.exports = RecordingUploadRetry;
module.exports.QUEUE_KEY = QUEUE_KEY;
module.exports.BACKOFF_MS = BACKOFF_MS;
