// TranscriptionJobEnqueuer — durable enqueue of transcription-job-queued
// messages with retry, dead-letter queue, and Anthropic-rate-limit-aware
// circuit breaker. (Bug 1 + Bug 3.)
//
// WHO ACTUALLY CONSUMES THIS — read before trusting an "enqueued" log line.
//
//   The live transcription pipeline is:
//       LVS recording.completed webhook
//         → platform-api routes/lvsWebhooks.ts (catalog.publish
//           'transcription:job.queued')
//         → message-queue HTTP service, queue `transcription-job-queued`
//         → services/transcription-worker (Python) long-polls
//           GET /api/v1/queues/transcription-job-queued/messages
//
//   This class is a SECOND producer for the same logical queue, and its
//   default transport is a plain Redis LIST of the same name. Nothing in
//   live-video-streaming, platform-api, realtime-examples or the Python
//   worker ever pops that list — the worker reads the message-queue HTTP
//   service, not Redis. So with `transport: 'redis'` a job is durably
//   stored and never processed.
//
//   That distinction is now in the return value. `enqueue()` reports
//   `deliverable`: true only when the entry went somewhere a consumer is
//   actually watching. A Redis-only push comes back
//   `{ ok: true, deliverable: false, transport: 'redis' }` so the caller
//   can say "stored, but nothing will pick it up" instead of
//   "transcription job enqueued", which is what it used to say while the
//   recording sat on "Generating summary" forever.
//
//   Set `mqUrl` (or env LVS_TRANSCRIPTION_MQ_URL, e.g.
//   http://localhost:3004) to publish to the transport the worker really
//   reads. That makes LVS able to drive transcription with no platform-api
//   in the loop — useful locally. DO NOT set it in a topology where
//   platform-api's lvs-webhook is also publishing: both fire off the same
//   recording.completed and the worker would transcribe every recording
//   twice.
//
// RUNNING THE CONSUMER LOCALLY (no Tilt).
//   Neither the message-queue nor the transcription worker starts with a
//   plain `node src/server.js`, which is why every local recording sits on
//   "Generating summary" indefinitely. Both run as ordinary host processes:
//
//     # 1. message-queue on the port platform-api already points at.
//     #    Auth is off unless AUTH_ENABLED=true.
//     cd ~/Projects/message-queue && PORT=3004 npm run dev
//
//     # 2. the ASR worker. OpenSuperWhisper is the macOS host engine;
//     #    faster-whisper is the in-container one and needs the model cache.
//     cd ~/Projects/live-video-streaming/services/transcription-worker
//     MQ_URL=http://localhost:3004 \
//     TRANSCRIPTION_ENGINE=opensuperwhisper \
//     RECORDING_DESTINATION=local \
//     RECORDING_DIR=/tmp/recordings \
//     LVS_BASE_URL=http://localhost:3901 \
//     ./.venv/bin/python -m src.worker
//
//   The worker creates both queues on startup, so ordering between the two
//   does not matter. With platform-api running, that is the whole pipeline;
//   LVS_TRANSCRIPTION_MQ_URL is only for driving it without platform-api.
//
// Background:
//   The summary path calls Anthropic; on 429 rate-limit the worker
//   re-queues the job, which historically caused the recording-row status
//   to flap "transcribing → failed → transcribing" in tight succession —
//   hence the circuit breaker below. The queue-name contract lives in
//   @connorhoehn/event-catalog → MQ_QUEUE_NAMES.TRANSCRIPTION_JOBS.
//
// What this module gives you:
//   * enqueue({ recordingId, channelArn, tracks, ... })
//       → MQ publish (when mqUrl is set) or JSON rPush onto the Redis list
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
// DLQ REASONS ARE THE INVESTIGATION'S STARTING POINT — keep them true.
//   Every failure used to collapse to `redis_error`. When the real cause
//   was `client.rPush is not a function` (a wrapper passed where a client
//   was expected) the DLQ entry and the log line both said Redis was down.
//   Redis was fine. The reasons are now split by what actually went wrong:
//     redis_unconfigured  — no redis handle was supplied at all
//     client_shape_error  — the handle is not, and does not hold, a
//                           node-redis client (the `rPush is not a
//                           function` case)
//     redis_disconnected  — a real client that reports itself not open
//     redis_error         — a genuine failure of the rPush command
//     mq_error            — the message-queue transport refused or was
//                           unreachable
//   `_meta.dlqErrorName` carries the thrown error's constructor name so a
//   TypeError is distinguishable from a socket error at a glance.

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

    // The message-queue base URL, when we are to publish onto the transport
    // the Python worker actually long-polls. Unset (the default) means the
    // Redis list, which has no consumer — see the header. Env is read here
    // rather than in app.js only because app.js does not otherwise know
    // this class exists; an explicit opt always wins, so tests stay hermetic.
    const mqUrl = opts.mqUrl !== undefined
      ? opts.mqUrl
      : (process.env.LVS_TRANSCRIPTION_MQ_URL || null);
    this.mqUrl = mqUrl ? String(mqUrl).replace(/\/+$/, '') : null;
    this.transport = this.mqUrl ? 'mq' : 'redis';
    // Injectable for tests; global fetch on Node >= 20 otherwise.
    this._fetch = opts.fetch || ((...args) => globalThis.fetch(...args));
    this._mqQueueEnsured = false;
    // Queue creation is operator-only once the message-queue service has
    // auth on; its MQ_ADMIN_TOKEN goes on the create call only.
    const adminToken = opts.mqAdminToken !== undefined
      ? opts.mqAdminToken
      : (process.env.LVS_TRANSCRIPTION_MQ_ADMIN_TOKEN || '');
    this._mqAdminToken = String(adminToken || '').trim();
    // event-catalog stamps every durable message with a producer id; the
    // worker's _unwrap_envelope reads `payload` out of {eventName, payload,
    // metadata}, so we must publish the same envelope or every job we send
    // is classified malformed and deleted.
    this.eventName = opts.eventName || 'transcription:job.queued';
    this.producer = opts.producer || 'live-video-streaming';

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
  _resolveClient() {
    const r = this.redis;
    if (!r) {
      return { client: null, reason: 'redis_unconfigured', detail: 'no redis handle supplied' };
    }
    // Already a raw client: node-redis v4 sets `.isOpen` true when connected.
    if (typeof r.rPush === 'function') {
      if (typeof r.isOpen === 'boolean' && !r.isOpen) {
        return { client: null, reason: 'redis_disconnected', detail: 'client.isOpen === false' };
      }
      return { client: r, reason: null, detail: null };
    }
    // A wrapper holding one. `connected` is RedisMeshState's own flag.
    const inner = r.client;
    if (inner && typeof inner.rPush === 'function') {
      if (typeof r.connected === 'boolean' && !r.connected) {
        return { client: null, reason: 'redis_disconnected', detail: 'wrapper.connected === false' };
      }
      if (typeof inner.isOpen === 'boolean' && !inner.isOpen) {
        return { client: null, reason: 'redis_disconnected', detail: 'wrapper.client.isOpen === false' };
      }
      return { client: inner, reason: null, detail: null };
    }
    // Neither a client nor a wrapper holding one. This is the case that
    // used to be reported as a Redis outage: name the shape instead, so
    // the next reader goes and looks at the wiring rather than at Redis.
    return {
      client: null,
      reason: 'client_shape_error',
      detail: `redis handle (${_describe(r)}) has no rPush and no .client with one`,
    };
  }

  /** Back-compat accessor — returns the client or null, no reason. */
  _client() {
    return this._resolveClient().client;
  }

  // ---- message-queue transport ----------------------------------------
  //
  // The shape here has to match event-catalog's DurableTransport.publish
  // exactly (src/client/durable.ts:288) — POST {message_body: <envelope
  // JSON string>} — because the Python worker's _unwrap_envelope
  // (services/transcription-worker/src/worker.py:62) reads the job fields
  // out of `payload`. Publishing a bare payload here would be accepted by
  // the queue and then classified malformed and DELETED by the worker.

  async _ensureMqQueue() {
    if (this._mqQueueEnsured) return;
    // The queue is not auto-created on receive; a fresh MQ 404s the worker
    // into a retry loop otherwise. Idempotent, and a failure here is not
    // fatal — the publish below reports the real error.
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (this._mqAdminToken) headers.Authorization = `Bearer ${this._mqAdminToken}`;
      await this._fetch(`${this.mqUrl}/api/v1/queues`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          queue_name: this.queueKey,
          visibility_timeout_seconds: 3600,
          fifo_queue: false,
        }),
      });
    } catch (_) { /* publish will surface it */ }
    this._mqQueueEnsured = true;
  }

  async _publishToMq(entry) {
    await this._ensureMqQueue();
    const { _meta, ...payload } = entry;
    const envelope = {
      eventName: this.eventName,
      payload,
      metadata: {
        id: _meta.entryId,
        producer: this.producer,
        timestamp: _meta.enqueuedAt,
      },
    };
    const res = await this._fetch(
      `${this.mqUrl}/api/v1/queues/${encodeURIComponent(this.queueKey)}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message_body: JSON.stringify(envelope) }),
      },
    );
    if (!res || !res.ok) {
      const status = res ? res.status : 'no response';
      throw new Error(`message-queue publish → ${status}`);
    }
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

    // ---- MQ transport: the one a consumer is actually watching ----------
    if (this.transport === 'mq') {
      try {
        await this._publishToMq(entry);
        if (this.breaker.state === BREAKER_HALF_OPEN) this._closeBreaker();
        return {
          ok: true, entryId, queue: this.queueKey,
          transport: 'mq', deliverable: true,
        };
      } catch (err) {
        log.error({ recordingId: payload.recordingId, mqUrl: this.mqUrl, err: err.message },
          'transcription enqueue failed — message-queue publish rejected');
        const dlqResult = await this.moveToDLQ(entry, 'mq_error', err.message, err);
        return {
          ok: false, dlq: true, reason: 'mq_error', entryId: dlqResult.entryId,
          transport: 'mq', deliverable: false,
        };
      }
    }

    // ---- Redis transport: durable, and nobody is listening --------------
    const { client, reason, detail } = this._resolveClient();
    if (!client) {
      // Name the actual defect. `redis_unavailable` for everything is how a
      // wiring bug spent months looking like an infrastructure outage.
      log.warn({ recordingId: payload.recordingId, reason, detail },
        'transcription enqueue skipped — redis queue unusable');
      const dlqResult = await this.moveToDLQ(entry, reason, detail);
      return {
        ok: false, dlq: true, reason, entryId: dlqResult.entryId,
        transport: 'redis', deliverable: false,
      };
    }

    try {
      await client.rPush(this.queueKey, JSON.stringify(entry));
      // First successful enqueue after a half-open breaker closes it.
      if (this.breaker.state === BREAKER_HALF_OPEN) this._closeBreaker();
      // `deliverable: false` is the honest part. The push succeeded; the
      // job will still never be transcribed, because the Python worker
      // reads the message-queue service and not this list.
      return {
        ok: true, entryId, queue: this.queueKey,
        transport: 'redis', deliverable: false,
      };
    } catch (err) {
      // A throw from rPush on a client that HAS rPush is a real Redis
      // failure — unlike the not-a-function case, which never reaches here.
      log.error({ recordingId: payload.recordingId, err: err.message, errName: err.name },
        'enqueue redis error');
      const dlqResult = await this.moveToDLQ(entry, _classifyThrow(err), err.message, err);
      return {
        ok: false, dlq: true, reason: _classifyThrow(err), entryId: dlqResult.entryId,
        transport: 'redis', deliverable: false,
      };
    }
  }

  /**
   * Move an in-flight entry to the DLQ with retry metadata. Idempotent
   * w.r.t. metric emission (always increments once per call). `reason`
   * is bounded by metrics.incTranscriptionDlq's closed set; unknown
   * reasons collapse to 'unknown'.
   */
  async moveToDLQ(entry, reason, errorMessage, thrown) {
    const entryId = (entry && entry._meta && entry._meta.entryId) || _randomId();
    const dlqEntry = {
      ...entry,
      _meta: {
        ...((entry && entry._meta) || {}),
        entryId,
        dlqReason: reason,
        dlqError: errorMessage || null,
        // The thrown error's constructor name, when there was one. A
        // TypeError here means a code/wiring defect, not an outage — the
        // single most useful bit for deciding where to go and look.
        dlqErrorName: (thrown && thrown.name) || null,
        dlqTransport: this.transport,
        dlqAt: this._now(),
      },
    };
    // Side-effect on the breaker FIRST — the breaker should trip from the
    // first rate-limit even if the DLQ push fails. (Otherwise a flaky
    // Redis hides the rate-limit signal from the breaker.)
    if (reason === 'rate_limited') this.recordRateLimit();
    try { metrics.incTranscriptionDlq(reason); } catch (_) {}

    // The DLQ is always a Redis list — even under the MQ transport, because
    // the point of the DLQ is to survive the queue being the thing at fault.
    const resolved = this._resolveClient();
    if (!resolved.client) {
      log.warn({ entryId, reason, dlqUnusableBecause: resolved.reason, detail: resolved.detail },
        'DLQ push skipped — the DLQ itself is unusable, this job is lost');
      return { entryId, persisted: false, unusableReason: resolved.reason };
    }
    try {
      await resolved.client.rPush(this.dlqKey, JSON.stringify(dlqEntry));
      log.warn({
        entryId,
        reason,
        errName: dlqEntry._meta.dlqErrorName,
        error: dlqEntry._meta.dlqError,
        attempts: (dlqEntry._meta.attempt || 0) + 1,
        recordingId: dlqEntry.recordingId,
      }, 'transcription job moved to DLQ');
      return { entryId, persisted: true };
    } catch (err) {
      log.error({ entryId, reason, err: err.message, errName: err.name }, 'DLQ push redis error');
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
    if (this.transport === 'mq') {
      try {
        await this._publishToMq(requeued);
        return { ok: true, entryId: meta.entryId, attempt: nextAttempt, backoffMs: backoff };
      } catch (err) {
        return this.moveToDLQ(entry, 'mq_error', err.message, err);
      }
    }
    const { client, reason, detail } = this._resolveClient();
    if (!client) {
      return this.moveToDLQ(entry, reason, `${detail} (on retry)`);
    }
    try {
      await client.rPush(this.queueKey, JSON.stringify(requeued));
      return { ok: true, entryId: meta.entryId, attempt: nextAttempt, backoffMs: backoff };
    } catch (err) {
      return this.moveToDLQ(entry, _classifyThrow(err), err.message, err);
    }
  }
}

/**
 * A throw out of a call we already proved exists. A TypeError at that point
 * is still a shape problem (an arity/argument defect, a proxy), not an
 * outage; anything else is the network or the server.
 */
function _classifyThrow(err) {
  if (err && (err.name === 'TypeError' || /is not a function/.test(err.message || ''))) {
    return 'client_shape_error';
  }
  return 'redis_error';
}

/** Short, safe description of whatever we were handed, for the log line. */
function _describe(v) {
  if (v === null) return 'null';
  const t = typeof v;
  if (t !== 'object') return t;
  const ctor = v.constructor && v.constructor.name;
  return ctor && ctor !== 'Object' ? ctor : 'plain object';
}

function _randomId() {
  return 'txj-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

module.exports = TranscriptionJobEnqueuer;
// @private — internal constants are not part of the public API.
// Tests that need to inspect defaults should construct an instance and read
// opts back, or import the event-catalog constant directly.
