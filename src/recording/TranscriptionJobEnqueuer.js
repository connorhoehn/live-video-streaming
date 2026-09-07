// TranscriptionJobEnqueuer — durable enqueue of transcription-job-queued
// messages with retry, dead-letter queue, and Anthropic-rate-limit-aware
// circuit breaker. (Bug 1 + Bug 3.)
//
// Background:
//   The transcription pipeline today is producer=platform-api,
//   consumer=services/transcription-worker (Python, faster-whisper +
//   downstream LLM summary). The summary path calls Anthropic; on 429
//   rate-limit the worker re-queues the job, which historically caused
//   the recording-row status to flap "transcribing → failed → transcribing"
//   in tight succession.
//
//   LVS owns the recording.completed lifecycle and is the natural place to
//   add a guarded local enqueue when we want LVS to publish jobs directly
//   (without round-tripping through platform-api). The contract that
//   downstream consumers depend on lives in
//   @connorhoehn/event-catalog → MQ_QUEUE_NAMES.TRANSCRIPTION_JOBS
//   ('transcription-job-queued').
//
// What this module gives you:
//   * enqueue({ recordingId, channelArn, tracks, ... })
//       → JSON-push onto Redis list TRANSCRIPTION_JOBS (LPUSH/RPUSH semantics
//         compatible with the Python worker's BLPOP-style consumer)
//   * moveToDLQ(entry, reason, errorMessage)
//       → push onto `<TRANSCRIPTION_JOBS>:dlq` with retry metadata stamped
//   * retry attempt + exponential backoff (30s / 120s / 300s default)
//   * circuit-breaker on `rate_limited` reasons: if N DLQ-rate-limited
//     entries land in `windowMs`, the breaker trips open for `cooldownMs`
//     and new enqueues short-circuit straight to DLQ with
//     reason='breaker_open'. After cooldown the breaker enters half_open
//     and the next success closes it.
//   * sfu_transcription_dlq_total{reason} counter + breaker-state gauge
//
// Intentionally minimal: this is the LVS-side producer-with-guardrails
// primitive. The job payload shape mirrors what the Python worker reads
// (`recordingId`, `channelArn`, `tracks[]`, plus a `_meta` envelope) so
// wiring this in from RecordingManager.finalize() is a small follow-up,
// not a contract negotiation.

'use strict';

const { MQ_QUEUE_NAMES } = require('@connorhoehn/event-catalog');
const TRANSCRIPTION_JOBS = MQ_QUEUE_NAMES.TRANSCRIPTION_JOBS;
const metrics = require('../observability/metrics');
const log = require('../log').child({ subsystem: 'transcription-enqueuer' });

const DEFAULT_QUEUE = TRANSCRIPTION_JOBS;
const DEFAULT_DLQ_SUFFIX = ':dlq';

// 3 attempts with 30s / 120s / 300s spacing — matches the comment in
// MQ_QUEUE_NAMES.TRANSCRIPTION_JOBS ("dlq after 3 attempts") and keeps
// pressure off a downstream API in a sustained-rate-limit incident.
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = [30_000, 120_000, 300_000];

const BREAKER_CLOSED = 'closed';
const BREAKER_OPEN = 'open';
const BREAKER_HALF_OPEN = 'half_open';

class TranscriptionJobEnqueuer {
  constructor(opts = {}) {
    this.redis = opts.redis || null;            // node-redis v4 client
    this.queueKey = opts.queueKey || DEFAULT_QUEUE;
    this.dlqKey = opts.dlqKey || (this.queueKey + DEFAULT_DLQ_SUFFIX);
    this.maxAttempts = opts.maxAttempts || DEFAULT_MAX_ATTEMPTS;
    this.backoffMs = opts.backoffMs || DEFAULT_BACKOFF_MS;

    // Circuit breaker config — defaults: 5 rate-limit hits in 60s trips,
    // 5 min cooldown. Operators can tune via constructor opts; we keep
    // env-coupling out of this module so it's testable in isolation.
    this.breaker = {
      state: BREAKER_CLOSED,
      threshold: opts.breakerThreshold || 5,
      windowMs: opts.breakerWindowMs || 60_000,
      cooldownMs: opts.breakerCooldownMs || 5 * 60_000,
      openedAt: 0,
      // Sliding window of rate_limited timestamps (ms epoch).
      rateLimitTs: [],
    };
    this._publishBreakerState();
  }

  _publishBreakerState() {
    try { metrics.setTranscriptionBreakerState(this.breaker.state); } catch (_) {}
  }

  _now() { return Date.now(); }

  // Returns the redis client when usable, else null. Callers use the
  // null to short-circuit (push to in-memory DLQ for tests, etc.).
  /**
   * The raw node-redis client, whichever shape we were handed.
   *
   * app.js passes `channelRedis`, which is a RedisMeshState — a domain wrapper
   * with registerStream/getActiveStreams and no `rPush` on it at all. This
   * used to return that wrapper as-is: `isOpen` is undefined on it, so the
   * connected-check waved it through, and every enqueue then died on
   * `client.rPush is not a function`, was caught, and was filed to the DLQ as
   * a `redis_error`. So NO recording was ever transcribed, while the logs
   * described a Redis problem that did not exist.
   *
   * Verified from a real recording: `enqueue redis error —
   * client.rPush is not a function`, followed by
   * `transcription job routed to DLQ`, with Redis perfectly healthy.
   *
   * RecordingSessionRegistry, handed the same wrapper, already unwraps
   * `_redis.client`. ViewerTracker had this identical bug and was fixed the
   * same day — the wrapper is easy to mistake for a client because it holds
   * one.
   */
  _client() {
    const r = this.redis;
    if (!r) return null;
    // Already a raw client: node-redis v4 sets `.isOpen` true when connected.
    if (typeof r.rPush === 'function') {
      return typeof r.isOpen === 'boolean' && !r.isOpen ? null : r;
    }
    // A wrapper holding one. `connected` is RedisMeshState's own flag.
    const inner = r.client;
    if (inner && typeof inner.rPush === 'function') {
      if (typeof r.connected === 'boolean' && !r.connected) return null;
      if (typeof inner.isOpen === 'boolean' && !inner.isOpen) return null;
      return inner;
    }
    return null;
  }

  /**
   * Record a rate-limit incident from the consumer (the platform-api side
   * forwards 429s via DLQ reason='rate_limited', or the test harness can
   * invoke this directly). Trips the breaker if `threshold` hits land
   * within `windowMs`.
   */
  recordRateLimit() {
    const now = this._now();
    const cutoff = now - this.breaker.windowMs;
    this.breaker.rateLimitTs = this.breaker.rateLimitTs.filter(t => t >= cutoff);
    this.breaker.rateLimitTs.push(now);
    if (this.breaker.state === BREAKER_CLOSED &&
        this.breaker.rateLimitTs.length >= this.breaker.threshold) {
      this._trip();
    }
  }

  _trip() {
    this.breaker.state = BREAKER_OPEN;
    this.breaker.openedAt = this._now();
    this._publishBreakerState();
    log.warn({
      threshold: this.breaker.threshold,
      windowMs: this.breaker.windowMs,
      cooldownMs: this.breaker.cooldownMs,
    }, 'transcription enqueue breaker tripped open');
  }

  _maybeTransitionToHalfOpen() {
    if (this.breaker.state !== BREAKER_OPEN) return;
    if (this._now() - this.breaker.openedAt >= this.breaker.cooldownMs) {
      this.breaker.state = BREAKER_HALF_OPEN;
      this._publishBreakerState();
      log.info('transcription enqueue breaker entering half_open');
    }
  }

  _closeBreaker() {
    if (this.breaker.state === BREAKER_CLOSED) return;
    this.breaker.state = BREAKER_CLOSED;
    this.breaker.rateLimitTs = [];
    this._publishBreakerState();
    log.info('transcription enqueue breaker closed');
  }

  /**
   * Public for ops + tests. Read-only snapshot of breaker state.
   */
  breakerState() {
    this._maybeTransitionToHalfOpen();
    return {
      state: this.breaker.state,
      openedAt: this.breaker.openedAt,
      hitsInWindow: this.breaker.rateLimitTs.length,
    };
  }

  _validate(payload) {
    if (!payload || typeof payload !== 'object') return 'payload must be an object';
    if (!payload.recordingId || typeof payload.recordingId !== 'string') return 'recordingId required';
    if (!payload.channelArn || typeof payload.channelArn !== 'string') return 'channelArn required';
    if (!Array.isArray(payload.tracks)) return 'tracks[] required';
    return null;
  }

  /**
   * Enqueue a transcription job. Returns:
   *   { ok: true, entryId, queue }                — pushed to live queue
   *   { ok: false, dlq: true, reason, entryId }   — short-circuited to DLQ
   *
   * Never throws — callers (recording finalize tail) shouldn't fail the
   * whole finalize just because the queue's unreachable.
   */
  async enqueue(payload) {
    const validationErr = this._validate(payload);
    if (validationErr) {
      const dlqResult = await this.moveToDLQ(
        { payload, attempt: 0, enqueuedAt: this._now() },
        'validation_error',
        validationErr,
      );
      return { ok: false, dlq: true, reason: 'validation_error', entryId: dlqResult.entryId };
    }

    this._maybeTransitionToHalfOpen();
    if (this.breaker.state === BREAKER_OPEN) {
      // Breaker is open: don't even try to enqueue — push to DLQ with
      // reason='breaker_open' so the operator can see the drop and the
      // cool-down is observable.
      const dlqResult = await this.moveToDLQ(
        { payload, attempt: 0, enqueuedAt: this._now() },
        'breaker_open',
        'breaker open — Anthropic rate-limit cool-down active',
      );
      return { ok: false, dlq: true, reason: 'breaker_open', entryId: dlqResult.entryId };
    }

    const entryId = _randomId();
    const entry = {
      _meta: {
        entryId,
        attempt: 0,
        maxAttempts: this.maxAttempts,
        enqueuedAt: this._now(),
        nextAttemptAt: this._now(),
      },
      ...payload,
    };

    const client = this._client();
    if (!client) {
      // Redis unavailable — don't crash, but do account for the loss so
      // alerts can fire. This is the same posture as recording-upload-retry.
      log.warn({ recordingId: payload.recordingId }, 'enqueue skipped — redis unavailable');
      const dlqResult = await this.moveToDLQ(entry, 'redis_error', 'redis client not connected');
      return { ok: false, dlq: true, reason: 'redis_error', entryId: dlqResult.entryId };
    }

    try {
      await client.rPush(this.queueKey, JSON.stringify(entry));
      // First successful enqueue after a half-open breaker closes it.
      if (this.breaker.state === BREAKER_HALF_OPEN) this._closeBreaker();
      return { ok: true, entryId, queue: this.queueKey };
    } catch (err) {
      log.error({ recordingId: payload.recordingId, err: err.message }, 'enqueue redis error');
      const dlqResult = await this.moveToDLQ(entry, 'redis_error', err.message);
      return { ok: false, dlq: true, reason: 'redis_error', entryId: dlqResult.entryId };
    }
  }

  /**
   * Move an in-flight entry to the DLQ with retry metadata. Idempotent
   * w.r.t. metric emission (always increments once per call). `reason`
   * is bounded by metrics.incTranscriptionDlq's closed set; unknown
   * reasons collapse to 'unknown'.
   */
  async moveToDLQ(entry, reason, errorMessage) {
    const entryId = (entry && entry._meta && entry._meta.entryId) || _randomId();
    const dlqEntry = {
      ...entry,
      _meta: {
        ...((entry && entry._meta) || {}),
        entryId,
        dlqReason: reason,
        dlqError: errorMessage || null,
        dlqAt: this._now(),
      },
    };
    // Side-effect on the breaker FIRST — the breaker should trip from the
    // first rate-limit even if the DLQ push fails. (Otherwise a flaky
    // Redis hides the rate-limit signal from the breaker.)
    if (reason === 'rate_limited') this.recordRateLimit();
    try { metrics.incTranscriptionDlq(reason); } catch (_) {}

    const client = this._client();
    if (!client) {
      log.warn({ entryId, reason }, 'DLQ push skipped — redis unavailable');
      return { entryId, persisted: false };
    }
    try {
      await client.rPush(this.dlqKey, JSON.stringify(dlqEntry));
      log.warn({
        entryId,
        reason,
        attempts: (dlqEntry._meta.attempt || 0) + 1,
        recordingId: dlqEntry.recordingId,
      }, 'transcription job moved to DLQ');
      return { entryId, persisted: true };
    } catch (err) {
      log.error({ entryId, reason, err: err.message }, 'DLQ push redis error');
      return { entryId, persisted: false };
    }
  }

  /**
   * Re-enqueue an entry whose previous attempt failed but isn't yet at
   * max-attempts. Schedules the next attempt via backoffMs. When attempts
   * would exceed maxAttempts, routes to DLQ with reason='max_attempts'.
   *
   * Called by whatever component consumes from the live queue + reports
   * failure back (out of scope here — wired by the consumer service).
   */
  async retry(entry, errorMessage) {
    const meta = (entry && entry._meta) || {};
    const nextAttempt = (meta.attempt || 0) + 1;
    if (nextAttempt >= this.maxAttempts) {
      return this.moveToDLQ(entry, 'max_attempts', errorMessage);
    }
    const backoffIdx = Math.min(nextAttempt, this.backoffMs.length - 1);
    const backoff = this.backoffMs[backoffIdx];
    const requeued = {
      ...entry,
      _meta: {
        ...meta,
        attempt: nextAttempt,
        lastError: errorMessage || null,
        nextAttemptAt: this._now() + backoff,
      },
    };
    const client = this._client();
    if (!client) {
      return this.moveToDLQ(entry, 'redis_error', 'redis client not connected on retry');
    }
    try {
      await client.rPush(this.queueKey, JSON.stringify(requeued));
      return { ok: true, entryId: meta.entryId, attempt: nextAttempt, backoffMs: backoff };
    } catch (err) {
      return this.moveToDLQ(entry, 'redis_error', err.message);
    }
  }
}

function _randomId() {
  return 'txj-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

module.exports = TranscriptionJobEnqueuer;
// @private — internal constants are not part of the public API.
// Tests that need to inspect defaults should construct an instance and read
// opts back, or import the event-catalog constant directly.
