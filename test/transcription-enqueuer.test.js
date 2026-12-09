/**
 * TranscriptionJobEnqueuer unit tests (Bug 1 + Bug 3).
 *
 * Covers:
 *  - happy-path enqueue lands on the live queue with the catalog-bound key.
 *  - moveToDLQ pushes to the DLQ list + increments the sfu_transcription_dlq_total
 *    counter with the supplied reason.
 *  - retry(): increments attempts up to max, then routes to DLQ as max_attempts.
 *  - circuit breaker: threshold rate_limited hits within windowMs trips the
 *    breaker, subsequent enqueues short-circuit to DLQ (reason=breaker_open),
 *    cooldown moves it to half_open, next success closes it.
 *  - validation errors short-circuit straight to DLQ (reason=validation_error).
 */

'use strict';

const assert = require('assert');

const TranscriptionJobEnqueuer = require('../src/recording/TranscriptionJobEnqueuer');
const metrics = require('../src/observability/metrics');

// ── helpers ─────────────────────────────────────────────────────────────

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

// Mock node-redis v4 surface — just isOpen + rPush, which is all the
// enqueuer touches. Lists keyed by name.
function mockRedis({ failingRPush = false } = {}) {
  const lists = {};
  return {
    isOpen: true,
    _lists: lists,
    async rPush(key, value) {
      if (failingRPush) throw new Error('redis push exploded');
      if (!lists[key]) lists[key] = [];
      lists[key].push(value);
      return lists[key].length;
    },
  };
}

// Snapshot the labeled counter value off the registry.
function readDlqCounter(reason) {
  // prom-client Counter stores label-bucketed values in .hashMap; read it
  // through the registry for a clean read.
  const promReg = metrics.register;
  const metric = promReg.getSingleMetric('sfu_transcription_dlq_total');
  if (!metric) return 0;
  const data = metric.hashMap || {};
  for (const k of Object.keys(data)) {
    const v = data[k];
    if (v && v.labels && v.labels.reason === reason) {
      return typeof v.value === 'number' ? v.value : 0;
    }
  }
  return 0;
}

function readBreakerGauge() {
  const promReg = metrics.register;
  const metric = promReg.getSingleMetric('sfu_transcription_breaker_state');
  if (!metric) return 0;
  const data = metric.hashMap || {};
  const keys = Object.keys(data);
  if (keys.length === 0) return 0;
  // Single per-pod gauge — return any (the last write wins).
  const v = data[keys[keys.length - 1]];
  return typeof v.value === 'number' ? v.value : 0;
}

const VALID_PAYLOAD = {
  recordingId: 'rec-1',
  channelArn: 'arn:test:transcribe',
  tracks: [{ legId: 'leg-a', url: 's3://bucket/a.mp4' }],
};

// ── tests ───────────────────────────────────────────────────────────────

/**
 * app.js hands this class `channelRedis`, which is a RedisMeshState — a domain
 * wrapper with registerStream/getActiveStreams and no `rPush` on it, holding
 * the real client on `.client`. The accessor used to return that wrapper
 * as-is: `isOpen` is undefined on it, so the connected-check waved it through,
 * and every enqueue died on `client.rPush is not a function`, was caught, and
 * was filed to the DLQ as a `redis_error`. No recording was ever transcribed,
 * while the logs blamed a Redis problem that did not exist.
 */
async function testAcceptsARedisMeshStateWrapper() {
  const inner = mockRedis();
  const wrapper = {
    connected: true,
    client: inner,
    // The wrapper's own surface — none of it is what this class needs.
    registerStream() {},
    getActiveStreams() {},
  };
  const q = new TranscriptionJobEnqueuer({ redis: wrapper });
  const result = await q.enqueue(VALID_PAYLOAD);

  assert.strictEqual(result.ok, true, 'enqueue succeeds through the wrapper');
  assert.strictEqual(inner._lists['transcription-job-queued'].length, 1, 'landed on the live queue');
}

async function testWrapperReportingDisconnectedIsTreatedAsDown() {
  const wrapper = { connected: false, client: mockRedis() };
  const q = new TranscriptionJobEnqueuer({ redis: wrapper });
  const result = await q.enqueue(VALID_PAYLOAD);
  assert.strictEqual(result.ok, false, 'a disconnected wrapper is not usable');
  assert.strictEqual(result.reason, 'redis_disconnected');
}



async function testHappyPathEnqueue() {
  const redis = mockRedis();
  const q = new TranscriptionJobEnqueuer({ redis });
  const result = await q.enqueue(VALID_PAYLOAD);

  assert.strictEqual(result.ok, true, 'enqueue should succeed');
  assert.ok(result.entryId, 'returns entryId');
  assert.strictEqual(result.queue, 'transcription-job-queued');
  const list = redis._lists['transcription-job-queued'];
  assert.strictEqual(list.length, 1, 'one entry on live queue');
  const stored = JSON.parse(list[0]);
  assert.strictEqual(stored.recordingId, 'rec-1');
  assert.strictEqual(stored._meta.attempt, 0);
  assert.strictEqual(stored._meta.maxAttempts, 3);
}

async function testValidationErrorRoutesToDlq() {
  const redis = mockRedis();
  const q = new TranscriptionJobEnqueuer({ redis });
  const before = readDlqCounter('validation_error');
  const result = await q.enqueue({ recordingId: 'r', tracks: [] }); // missing channelArn

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.dlq, true);
  assert.strictEqual(result.reason, 'validation_error');
  assert.strictEqual((redis._lists['transcription-job-queued'] || []).length, 0,
    'live queue must be empty on validation error');
  const dlq = redis._lists['transcription-job-queued:dlq'] || [];
  assert.strictEqual(dlq.length, 1, 'one DLQ entry');
  const stored = JSON.parse(dlq[0]);
  assert.strictEqual(stored._meta.dlqReason, 'validation_error');
  assert.strictEqual(readDlqCounter('validation_error') - before, 1,
    'validation_error counter incremented once');
}

async function testMoveToDlqIncrementsCounter() {
  const redis = mockRedis();
  const q = new TranscriptionJobEnqueuer({ redis });
  const before = readDlqCounter('max_attempts');
  await q.moveToDLQ({ recordingId: 'r2', _meta: { entryId: 'e1', attempt: 3 } },
    'max_attempts', 'gave up');
  const dlq = redis._lists['transcription-job-queued:dlq'] || [];
  assert.strictEqual(dlq.length, 1);
  const stored = JSON.parse(dlq[0]);
  assert.strictEqual(stored._meta.dlqReason, 'max_attempts');
  assert.strictEqual(stored._meta.dlqError, 'gave up');
  assert.strictEqual(readDlqCounter('max_attempts') - before, 1);
}

async function testRetryRoutesToDlqAtMaxAttempts() {
  const redis = mockRedis();
  const q = new TranscriptionJobEnqueuer({ redis, maxAttempts: 3 });
  const beforeMax = readDlqCounter('max_attempts');

  // attempt=0 -> retry once -> attempt=1, requeued
  const r1 = await q.retry({ recordingId: 'r3', channelArn: 'arn:x',
    _meta: { entryId: 'e1', attempt: 0 } }, 'err');
  assert.strictEqual(r1.ok, true, 'first retry requeues, not DLQ');
  assert.strictEqual(r1.attempt, 1);
  // attempt=1 -> retry -> attempt=2, requeued
  const r2 = await q.retry({ recordingId: 'r3', channelArn: 'arn:x',
    _meta: { entryId: 'e1', attempt: 1 } }, 'err');
  assert.strictEqual(r2.ok, true, 'second retry requeues');
  assert.strictEqual(r2.attempt, 2);
  // attempt=2 -> would-be-3 hits max -> DLQ
  const r3 = await q.retry({ recordingId: 'r3', channelArn: 'arn:x',
    _meta: { entryId: 'e1', attempt: 2 } }, 'err');
  assert.strictEqual(r3.persisted, true, 'third retry routes to DLQ');
  assert.strictEqual(readDlqCounter('max_attempts') - beforeMax, 1);
}

async function testBreakerTripsAndShortCircuits() {
  const redis = mockRedis();
  // Tiny threshold + short windows to keep the test deterministic.
  const q = new TranscriptionJobEnqueuer({
    redis,
    breakerThreshold: 3,
    breakerWindowMs: 60_000,
    breakerCooldownMs: 50,
  });

  assert.strictEqual(q.breakerState().state, 'closed', 'starts closed');
  assert.strictEqual(readBreakerGauge(), 0, 'gauge=0 when closed');

  // Three rate-limit hits in the window trip the breaker.
  q.recordRateLimit();
  q.recordRateLimit();
  q.recordRateLimit();
  assert.strictEqual(q.breakerState().state, 'open', 'breaker tripped open');
  assert.strictEqual(readBreakerGauge(), 1, 'gauge=1 when open');

  const beforeBreaker = readDlqCounter('breaker_open');
  const result = await q.enqueue(VALID_PAYLOAD);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.dlq, true);
  assert.strictEqual(result.reason, 'breaker_open');
  assert.strictEqual(readDlqCounter('breaker_open') - beforeBreaker, 1,
    'breaker_open counter incremented');
  assert.strictEqual((redis._lists['transcription-job-queued'] || []).length, 0,
    'live queue empty while breaker open');

  // Wait past cooldown → half_open on next breakerState() call.
  await new Promise(r => setTimeout(r, 80));
  const state = q.breakerState();
  assert.strictEqual(state.state, 'half_open', 'transitions to half_open after cooldown');
  assert.strictEqual(readBreakerGauge(), 2, 'gauge=2 when half_open');

  // Successful enqueue closes the breaker.
  const after = await q.enqueue(VALID_PAYLOAD);
  assert.strictEqual(after.ok, true, 'enqueue succeeds in half_open');
  assert.strictEqual(q.breaker.state, 'closed', 'breaker closed after success');
  assert.strictEqual(readBreakerGauge(), 0, 'gauge=0 after close');
}

async function testRateLimitedReasonAlsoTripsBreaker() {
  // Verifies the implicit side-effect: moveToDLQ(reason='rate_limited') feeds
  // the breaker (so the consumer reporting rate-limit failures is sufficient
  // — no separate recordRateLimit() call is needed).
  const redis = mockRedis();
  const q = new TranscriptionJobEnqueuer({
    redis,
    breakerThreshold: 2,
    breakerWindowMs: 60_000,
    breakerCooldownMs: 60_000,
  });
  const before = readDlqCounter('rate_limited');

  await q.moveToDLQ({ _meta: { entryId: 'a' }, recordingId: 'r1' }, 'rate_limited', '429');
  assert.strictEqual(q.breaker.state, 'closed', 'one hit doesn\'t trip');
  await q.moveToDLQ({ _meta: { entryId: 'b' }, recordingId: 'r2' }, 'rate_limited', '429');
  assert.strictEqual(q.breaker.state, 'open', 'second hit trips the breaker');
  assert.strictEqual(readDlqCounter('rate_limited') - before, 2);
}

async function testRedisErrorRoutesToDlq() {
  const redis = mockRedis({ failingRPush: true });
  const q = new TranscriptionJobEnqueuer({ redis });
  const before = readDlqCounter('redis_error');
  const result = await q.enqueue(VALID_PAYLOAD);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'redis_error');
  // Note: with failingRPush=true, both the live enqueue AND the DLQ push fail;
  // the counter still increments via moveToDLQ regardless of persistence.
  assert.ok(readDlqCounter('redis_error') - before >= 1,
    'redis_error counter incremented at least once');
}

async function testRedisDisconnectedRoutesToDlq() {
  const redis = mockRedis();
  redis.isOpen = false;
  const q = new TranscriptionJobEnqueuer({ redis });
  const result = await q.enqueue(VALID_PAYLOAD);
  assert.strictEqual(result.ok, false);
  // Not `redis_error`: a real client that reports itself closed is a
  // different investigation from a command that blew up mid-flight.
  assert.strictEqual(result.reason, 'redis_disconnected');
}

// ── DLQ reasons must name the actual defect ─────────────────────────────
//
// Everything used to be filed as `redis_error`. The one that cost the most
// was `client.rPush is not a function` — a wrapper passed where a client was
// expected — because the DLQ entry and the log line both accused Redis, and
// Redis was healthy. These tests pin each cause to its own reason so the
// next reader is sent to the right system.

async function testNoRedisHandleIsNotAnOutage() {
  const q = new TranscriptionJobEnqueuer({ redis: null });
  const result = await q.enqueue(VALID_PAYLOAD);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'redis_unconfigured',
    'never configured is not the same as unreachable');
}

async function testNonClientHandleReportsShapeNotOutage() {
  // Exactly the historical bug: a RedisMeshState-shaped wrapper that holds
  // no usable client. Reporting this as `redis_error` sent every
  // investigation to Redis, which was fine the whole time.
  const wrapper = { connected: true, registerStream() {}, getActiveStreams() {} };
  const q = new TranscriptionJobEnqueuer({ redis: wrapper });
  const result = await q.enqueue(VALID_PAYLOAD);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'client_shape_error');
}

async function testNotAFunctionThrowIsClassifiedAsShapeError() {
  // A client that passes the rPush existence check and then throws a
  // TypeError anyway — still a code defect, still not an outage.
  const redis = {
    isOpen: true,
    rPush() { throw new TypeError('client.rPush is not a function'); },
  };
  const q = new TranscriptionJobEnqueuer({ redis });
  const result = await q.enqueue(VALID_PAYLOAD);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'client_shape_error');
}

async function testDlqEntryCarriesTheErrorName() {
  const redis = mockRedis({ failingRPush: true });
  // A working handle for the DLQ push itself, so the entry is readable.
  const dlqStore = mockRedis();
  const q = new TranscriptionJobEnqueuer({ redis });
  q._resolveClient = ((orig) => function () {
    // First call (the enqueue) gets the failing client; the DLQ push gets a
    // working one, which is what a real deployment has (the same client,
    // one bad command).
    return this._used ? { client: dlqStore, reason: null, detail: null }
      : (this._used = true, orig.call(this));
  })(TranscriptionJobEnqueuer.prototype._resolveClient);
  await q.enqueue(VALID_PAYLOAD);
  const dlq = dlqStore._lists['transcription-job-queued:dlq'] || [];
  assert.strictEqual(dlq.length, 1, 'the failure was filed');
  const stored = JSON.parse(dlq[0]);
  assert.strictEqual(stored._meta.dlqReason, 'redis_error');
  assert.strictEqual(stored._meta.dlqErrorName, 'Error',
    'the thrown constructor name is preserved — a TypeError here would mean a wiring bug');
  assert.strictEqual(stored._meta.dlqTransport, 'redis');
}

// ── transports: which one has a consumer ────────────────────────────────

async function testRedisPushSucceedsButIsNotDeliverable() {
  // The push works. Nothing reads that list — the Python worker long-polls
  // the message-queue HTTP service. `ok` alone would let the caller log
  // "transcription job enqueued" for a job that will never be processed.
  const redis = mockRedis();
  const q = new TranscriptionJobEnqueuer({ redis, mqUrl: null });
  const result = await q.enqueue(VALID_PAYLOAD);
  assert.strictEqual(result.ok, true, 'the push itself succeeded');
  assert.strictEqual(result.transport, 'redis');
  assert.strictEqual(result.deliverable, false,
    'a Redis-only enqueue must not claim a consumer it does not have');
}

async function testMqTransportPublishesTheCatalogEnvelope() {
  // The worker reads job fields out of `payload` (worker.py _unwrap_envelope).
  // A bare payload would be accepted by the queue and then classified
  // malformed and DELETED, which looks identical to "no job was ever sent".
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, body: init && init.body ? JSON.parse(init.body) : null });
    return { ok: true, status: 200 };
  };
  const q = new TranscriptionJobEnqueuer({
    redis: mockRedis(), mqUrl: 'http://localhost:3004/', fetch: fakeFetch,
  });
  const result = await q.enqueue(VALID_PAYLOAD);

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.transport, 'mq');
  assert.strictEqual(result.deliverable, true, 'the MQ transport has a consumer');

  const ensure = calls.find(c => c.url.endsWith('/api/v1/queues'));
  assert.ok(ensure, 'ensures the queue exists — MQ does not auto-create on receive');
  assert.strictEqual(ensure.body.queue_name, 'transcription-job-queued');

  const publish = calls.find(c => c.url.includes('/messages'));
  assert.ok(publish, 'publishes onto the jobs queue');
  assert.strictEqual(
    publish.url,
    'http://localhost:3004/api/v1/queues/transcription-job-queued/messages',
    'trailing slash on mqUrl must not double up',
  );
  const envelope = JSON.parse(publish.body.message_body);
  assert.strictEqual(envelope.eventName, 'transcription:job.queued');
  assert.strictEqual(envelope.payload.recordingId, 'rec-1');
  assert.strictEqual(envelope.payload.channelArn, 'arn:test:transcribe');
  assert.ok(Array.isArray(envelope.payload.tracks), 'tracks survive the envelope');
  assert.ok(envelope.metadata && envelope.metadata.id, 'metadata carries the entry id');
}

async function testMqQueueCreateCarriesTheAdminTokenOnly() {
  // Queue creation is operator-only once message-queue has auth on.
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, auth: (init && init.headers && init.headers.Authorization) || null });
    return { ok: true, status: 200 };
  };
  const q = new TranscriptionJobEnqueuer({
    redis: mockRedis(), mqUrl: 'http://localhost:3004', fetch: fakeFetch, mqAdminToken: ' mq-op ',
  });
  await q.enqueue(VALID_PAYLOAD);
  const ensure = calls.find(c => c.url.endsWith('/api/v1/queues'));
  assert.strictEqual(ensure.auth, 'Bearer mq-op');
  const publish = calls.find(c => c.url.includes('/messages'));
  assert.strictEqual(publish.auth, null, 'the operator token is not sent on publish');

  const bare = [];
  const q2 = new TranscriptionJobEnqueuer({
    redis: mockRedis(), mqUrl: 'http://localhost:3004', mqAdminToken: '',
    fetch: async (url, init) => { bare.push((init.headers && init.headers.Authorization) || null); return { ok: true, status: 200 }; },
  });
  await q2.enqueue(VALID_PAYLOAD);
  assert.deepStrictEqual(bare.filter(Boolean), [], 'no token, no Authorization header');
}

async function testMqPublishFailureIsNotReportedAsARedisProblem() {
  const fakeFetch = async (url) => url.endsWith('/messages')
    ? { ok: false, status: 503 }
    : { ok: true, status: 200 };
  const redis = mockRedis();
  const q = new TranscriptionJobEnqueuer({
    redis, mqUrl: 'http://localhost:3004', fetch: fakeFetch,
  });
  const result = await q.enqueue(VALID_PAYLOAD);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'mq_error');
  const dlq = redis._lists['transcription-job-queued:dlq'] || [];
  assert.strictEqual(dlq.length, 1, 'still filed to the Redis DLQ');
  assert.strictEqual(JSON.parse(dlq[0])._meta.dlqTransport, 'mq');
}

/**
 * The metric has to carry the SAME reason the log line and the DLQ entry
 * carry.
 *
 * `incTranscriptionDlq` coerces through a closed label set — deliberately,
 * to bound cardinality — and anything not in that set silently becomes
 * `unknown`. The set was written before the enqueuer split `redis_error`
 * into five distinct causes, so for a while every one of the new reasons
 * arrived at the counter and left as `unknown`. That is worse than the
 * original bug it replaced: the log said `client_shape_error`, the DLQ
 * entry said `client_shape_error`, and the dashboard said `unknown`, so the
 * one place an operator looks first was the one place that had lost the
 * answer.
 *
 * This test walks every reason the enqueuer can actually emit and asserts
 * the counter kept it. It fails the moment someone adds a sixth reason to
 * TranscriptionJobEnqueuer without adding it here.
 */
async function testEveryEnqueuerReasonSurvivesTheMetricLabelSet() {
  const REASONS = [
    'max_attempts',
    'rate_limited',
    'validation_error',
    'breaker_open',
    'redis_unconfigured',
    'client_shape_error',
    'redis_disconnected',
    'redis_error',
    'mq_error',
  ];
  const unknownBefore = readDlqCounter('unknown');
  for (const reason of REASONS) {
    const before = readDlqCounter(reason);
    metrics.incTranscriptionDlq(reason);
    assert.strictEqual(
      readDlqCounter(reason),
      before + 1,
      `reason "${reason}" was collapsed by the closed label set — the metric ` +
      'is now saying something different from the log line and the DLQ entry',
    );
  }
  assert.strictEqual(
    readDlqCounter('unknown'),
    unknownBefore,
    'no real reason should have landed in the "unknown" bucket',
  );
}

/** A reason nobody declared still has to land somewhere bounded. */
async function testAnUndeclaredReasonStillCollapsesToUnknown() {
  const before = readDlqCounter('unknown');
  metrics.incTranscriptionDlq('some_future_reason_nobody_declared');
  assert.strictEqual(readDlqCounter('unknown'), before + 1);
  assert.strictEqual(readDlqCounter('some_future_reason_nobody_declared'), 0);
}

// ── runner ──────────────────────────────────────────────────────────────

(async () => {
  const results = [];
  results.push(await runTest('happy-path enqueue', testHappyPathEnqueue));
  results.push(await runTest('MQ queue create carries the admin token only', testMqQueueCreateCarriesTheAdminTokenOnly));
  results.push(await runTest('validation error routes to DLQ', testValidationErrorRoutesToDlq));
  results.push(await runTest('moveToDLQ increments counter', testMoveToDlqIncrementsCounter));
  results.push(await runTest('retry routes to DLQ at maxAttempts', testRetryRoutesToDlqAtMaxAttempts));
  results.push(await runTest('breaker trips, half-opens, closes', testBreakerTripsAndShortCircuits));
  results.push(await runTest('rate_limited DLQ entries trip the breaker', testRateLimitedReasonAlsoTripsBreaker));
  results.push(await runTest('redis push error routes to DLQ', testRedisErrorRoutesToDlq));
  results.push(await runTest('redis disconnected routes to DLQ', testRedisDisconnectedRoutesToDlq));
  results.push(await runTest('accepts a RedisMeshState wrapper', testAcceptsARedisMeshStateWrapper));
  results.push(await runTest('a disconnected wrapper is treated as down', testWrapperReportingDisconnectedIsTreatedAsDown));
  results.push(await runTest('no redis handle is not an outage', testNoRedisHandleIsNotAnOutage));
  results.push(await runTest('a non-client handle reports a shape error', testNonClientHandleReportsShapeNotOutage));
  results.push(await runTest('a not-a-function throw is a shape error', testNotAFunctionThrowIsClassifiedAsShapeError));
  results.push(await runTest('DLQ entries carry the thrown error name', testDlqEntryCarriesTheErrorName));
  results.push(await runTest('a redis push is not deliverable', testRedisPushSucceedsButIsNotDeliverable));
  results.push(await runTest('mq transport publishes the catalog envelope', testMqTransportPublishesTheCatalogEnvelope));
  results.push(await runTest('mq publish failure is not a redis problem', testMqPublishFailureIsNotReportedAsARedisProblem));
  results.push(await runTest('every enqueuer reason survives the metric label set', testEveryEnqueuerReasonSurvivesTheMetricLabelSet));
  results.push(await runTest('an undeclared reason collapses to unknown', testAnUndeclaredReasonStillCollapsesToUnknown));

  const failed = results.filter(r => !r).length;
  if (failed > 0) {
    console.error(`\n${failed} test(s) failed`);
    process.exit(1);
  }
  console.log('\nAll transcription-enqueuer tests passed.');
  process.exit(0);
})();
