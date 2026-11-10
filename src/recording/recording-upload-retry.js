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
// Queue key namespacing: the Redis LIST key is scoped to this pod's nodeId
// (recording-upload-retry:<nodeId>). A shared global key would let pod B
// dequeue pod A's entry whose `localPath` lives on pod A's emptyDir volume —
// every attempt on pod B ENOENTs silently, burning all 5 retry slots with no
// successful upload. Pod-local keys ensure each pod only retries its own
// entries, where the local file still exists.
//
// Wire:
//   const retry = new RecordingUploadRetry({ redisMesh, nodeId });
//   retry.start(async (entry) => backend.putFile(entry.s3Key, entry.localPath, 'video/mp4'));
//   await retry.enqueue({ arn, recordingId, localPath, s3Bucket, s3Key });
//   ...
//   retry.stop();

const clusterMetrics = require('../observability/cluster-metrics');
const log = require('../log').child({ subsystem: 'recording-upload-retry' });

const QUEUE_KEY_BASE = 'recording-upload-retry';

// Build the pod-local queue key from a nodeId.
// Falls back to NODE_ID env var (same source as metrics.nodeLabel()) when the
// constructor does not receive an explicit nodeId.
function queueKey(nodeId) {
  return `${QUEUE_KEY_BASE}:${nodeId || process.env.NODE_ID || 'unknown'}`;
}
// Exponential backoff schedule in ms: 5s, 15s, 45s, 135s, 405s.
// Indexed by `attempts` (0 = first failure → 5s before retry).
const BACKOFF_MS = [5000, 15000, 45000, 135000, 405000];

class RecordingUploadRetry {
  constructor({ redisMesh, nodeId, intervalMs = 30000, maxAttempts = 5 } = {}) {
    this.redisMesh = redisMesh || null;
    this.nodeId = nodeId || process.env.NODE_ID || 'unknown';
    // Each instance resolves its own queue key at construction time so that
    // two instances with different nodeIds write to isolated Redis LISTs.
    this._queueKey = queueKey(this.nodeId);
    this.intervalMs = intervalMs;
    this.maxAttempts = maxAttempts;
    this._timer = null;
    this._uploadFn = null;
    this._draining = false;
    // owner name -> { upload?, onUploaded?, onExhausted? }. See registerOwner.
    this._owners = new Map();
  }

  /**
   * Let the component that enqueued an entry own its outcome. Entries whose
   * `owner` matches are uploaded with `upload(entry)` (falling back to the
   * generic uploadFn passed to start()), then `onUploaded(entry, result)`
   * runs. If `onUploaded` throws, the entry is retried like a failed upload,
   * so the follow-up work (e.g. patching a persisted record) is not lost.
   * `onExhausted(entry, err)` runs once when the entry is dropped.
   */
  registerOwner(name, { upload, onUploaded, onExhausted } = {}) {
    if (!name) throw new Error('registerOwner requires a name');
    this._owners.set(name, { upload, onUploaded, onExhausted });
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
   *          nextAttemptAt, nodeId, enqueuedAt, owner?, file?, storage?,
   *          kind?, legId?, contentType? }
   *
   * `owner` routes the entry to a registerOwner() handler; `file`, `storage`
   * (a credential-free backend snapshot), `kind`, `legId` and `contentType`
   * are opaque to the queue and passed back to the owner.
   */
  async enqueue({ arn, recordingId, localPath, s3Bucket, s3Key, owner, file, storage, kind, legId, contentType }) {
    const client = this._client();
    if (!client) {
      log.warn({ arn, s3Key }, 'enqueue skipped — redis unavailable');
      return false;
    }
    const entry = {
      arn, recordingId, localPath, s3Bucket, s3Key,
      ...(owner ? { owner } : {}),
      ...(file ? { file } : {}),
      ...(storage ? { storage } : {}),
      ...(kind ? { kind } : {}),
      ...(legId ? { legId } : {}),
      ...(contentType ? { contentType } : {}),
      attempts: 0,
      nextAttemptAt: Date.now() + BACKOFF_MS[0],
      nodeId: this.nodeId,
      enqueuedAt: Date.now(),
    };
    try {
      await client.rPush(this._queueKey, JSON.stringify(entry));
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
      try { len = await client.lLen(this._queueKey); } catch (_) { return; }
      for (let i = 0; i < len; i++) {
        const raw = await client.lPop(this._queueKey);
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
          try { await client.rPush(this._queueKey, raw); } catch (_) {}
          continue;
        }
        const owner = entry.owner ? this._owners.get(entry.owner) : null;
        try {
          const upload = (owner && typeof owner.upload === 'function') ? owner.upload : this._uploadFn;
          const result = await upload(entry);
          if (owner && typeof owner.onUploaded === 'function') {
            await owner.onUploaded(entry, result);
          }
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
            if (owner && typeof owner.onExhausted === 'function') {
              try { await owner.onExhausted(entry, err); }
              catch (e) {
                log.error({ arn: entry.arn, recordingId: entry.recordingId, s3Key: entry.s3Key, err: e.message },
                  'onExhausted handler failed');
              }
            }
            continue;
          }
          const backoff = BACKOFF_MS[Math.min(nextAttempts, BACKOFF_MS.length - 1)];
          const next = {
            ...entry,
            attempts: nextAttempts,
            nextAttemptAt: Date.now() + backoff,
          };
          clusterMetrics.incRecordingUploadRetry('fail');
          try { await client.rPush(this._queueKey, JSON.stringify(next)); }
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
// QUEUE_KEY: the resolved key for this process (using NODE_ID env var).
// QUEUE_KEY_BASE: the bare prefix without nodeId — use for test key derivation.
module.exports.QUEUE_KEY = queueKey();
module.exports.QUEUE_KEY_BASE = QUEUE_KEY_BASE;
module.exports.BACKOFF_MS = BACKOFF_MS;
