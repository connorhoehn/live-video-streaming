/**
 * Unit tests for src/services/webhookDispatcher.js.
 *
 * Validates:
 *   1. buildEventBridgePayload (IVS event envelope shape)
 *   2. Native vs EventBridge payload formats
 *   3. Retry queue: items land in `webhook:retry` sorted set (NOT
 *      per-arn lists), keyed by notBefore epoch ms
 *   4. Exponential backoff delays (5s, 15s, 60s, 300s)
 *   5. MAX_ATTEMPTS=5 cutoff
 *   6. Event types (stream.started, stream.ended, recording.*)
 *   7. Drain: ZRANGEBYSCORE + ZREM atomic claim semantics
 *   8. Drain batch cap (DRAIN_BATCH_MAX = 100 per tick)
 *   9. Legacy migration: per-arn lists → unified sorted set, zero loss,
 *      idempotent on second invocation
 */

const assert = require('assert');
const crypto = require('crypto');
const WebhookDispatcher = require('../src/services/webhookDispatcher');

// Delivery re-checks the target's DNS; the hosts below are fakes, so answer
// with a public address (target validation is covered in
// test/api/webhook-targets.test.js).
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const { buildEventBridgePayload, RETRY_ZSET, LEGACY_KEY_PREFIX, DRAIN_BATCH_MAX } = WebhookDispatcher;

// ── Test doubles ─────────────────────────────────────────────────────────────

function mockChannelStore({ channels = {} } = {}) {
  return {
    async get(arn) {
      return channels[arn] || null;
    },
  };
}

/**
 * In-memory redis client supporting the subset used by webhookDispatcher:
 *   list:    lPop, lRange, lLen, rPush, del
 *   sset:    zAdd, zRangeByScore, zRem
 *   scan:    scan(cursor, { MATCH, COUNT }) → { cursor, keys }
 */
function mockRedisMesh() {
  const lists = {};   // key -> [raw...]
  const zsets = {};   // key -> [{ score, value }]
  return {
    connected: true,
    client: {
      async rPush(key, value) {
        if (!lists[key]) lists[key] = [];
        lists[key].push(value);
        return lists[key].length;
      },
      async lLen(key) {
        return lists[key] ? lists[key].length : 0;
      },
      async lPop(key) {
        return lists[key] && lists[key].length > 0 ? lists[key].shift() : null;
      },
      async lRange(key, start, end) {
        const arr = lists[key] || [];
        const e = end === -1 ? arr.length : end + 1;
        return arr.slice(start, e);
      },
      async del(key) {
        let n = 0;
        if (lists[key]) { delete lists[key]; n++; }
        if (zsets[key]) { delete zsets[key]; n++; }
        return n;
      },
      async keys(pattern) {
        const prefix = pattern.replace('*', '');
        const out = [];
        for (const k of Object.keys(lists)) if (k.startsWith(prefix)) out.push(k);
        for (const k of Object.keys(zsets)) if (k.startsWith(prefix) && !out.includes(k)) out.push(k);
        return out;
      },
      async scan(cursor, opts) {
        // Single-shot cursor model: this mock returns ALL matching keys
        // on the first call and signals end-of-scan with cursor='0'.
        // Sufficient for unit tests; production uses real Redis SCAN.
        const match = (opts && opts.MATCH) || '*';
        const prefix = match.replace('*', '');
        const allKeys = [
          ...Object.keys(lists).filter(k => k.startsWith(prefix)),
          ...Object.keys(zsets).filter(k => k.startsWith(prefix)),
        ];
        return { cursor: '0', keys: allKeys };
      },
      async zAdd(key, members) {
        if (!zsets[key]) zsets[key] = [];
        const arr = zsets[key];
        const list = Array.isArray(members) ? members : [members];
        let added = 0;
        for (const m of list) {
          const idx = arr.findIndex(e => e.value === m.value);
          if (idx >= 0) {
            arr[idx].score = m.score;
          } else {
            arr.push({ score: m.score, value: m.value });
            added++;
          }
        }
        return added;
      },
      async zRangeByScore(key, min, max, opts) {
        const arr = (zsets[key] || []).slice().sort((a, b) => a.score - b.score);
        const lo = min === '-inf' ? -Infinity : Number(min);
        const hi = max === '+inf' ? Infinity : Number(max);
        let filtered = arr.filter(e => e.score >= lo && e.score <= hi);
        if (opts && opts.LIMIT) {
          const off = opts.LIMIT.offset || 0;
          const cnt = opts.LIMIT.count;
          filtered = filtered.slice(off, off + cnt);
        }
        return filtered.map(e => e.value);
      },
      async zRem(key, member) {
        if (!zsets[key]) return 0;
        const before = zsets[key].length;
        zsets[key] = zsets[key].filter(e => e.value !== member);
        return before - zsets[key].length;
      },
    },
    _lists: lists,
    _zsets: zsets,
  };
}

/**
 * Drop-in for the injectable httpPost option. Records every call and
 * lets the test control success/failure per-call.
 */
function mockHttpPost({ shouldFail = false, status = 200, body = 'ok' } = {}) {
  const calls = [];
  const fn = async (opts, payloadBuf) => {
    calls.push({ opts, body: payloadBuf.toString('utf8') });
    if (shouldFail) throw new Error('network unreachable');
    return { status, body };
  };
  fn._calls = calls;
  return fn;
}

// ── Tests for buildEventBridgePayload ───────────────────────────────────────

function testEventBridgeStreamStarted() {
  console.log('  buildEventBridgePayload for stream.started');
  const payload = buildEventBridgePayload(
    'stream.started',
    'arn:aws:ivs:us-east-1:123:channel/abc',
    { arn: 'arn:aws:ivs:us-east-1:123:channel/abc' },
    { stream_id: 'live-123' }
  );

  assert.strictEqual(payload.version, '0');
  assert.strictEqual(payload['detail-type'], 'IVS Stream State Change');
  assert.strictEqual(payload.source, 'aws.ivs');
  assert.strictEqual(payload.account, 'local');
  assert.strictEqual(payload.region, 'us-east-1');
  assert.deepStrictEqual(payload.resources, ['arn:aws:ivs:us-east-1:123:channel/abc']);
  assert.strictEqual(payload.detail.event_name, 'stream.started');
  assert.strictEqual(payload.detail.stream_id, 'live-123');
  assert.ok(payload.id, 'expected UUID id');
  assert.ok(payload.time, 'expected ISO timestamp');
}

function testEventBridgeRecordingCompleted() {
  console.log('  buildEventBridgePayload for recording.completed');
  const payload = buildEventBridgePayload(
    'recording.completed',
    'arn:aws:ivs:us-east-1:123:channel/xyz',
    {},
    { recording_id: 'rec-456' }
  );

  assert.strictEqual(payload['detail-type'], 'IVS Recording State Change');
  assert.strictEqual(payload.detail.event_name, 'recording.completed');
  assert.strictEqual(payload.detail.recording_id, 'rec-456');
}

function testEventBridgeUnknownEventType() {
  console.log('  buildEventBridgePayload for unknown event type');
  const payload = buildEventBridgePayload('custom.event', 'arn', {}, {});
  assert.strictEqual(payload['detail-type'], 'IVS Custom Event');
  assert.strictEqual(payload.detail.event_name, 'custom.event');
}

// ── Tests for emit + native format ───────────────────────────────────────────

async function testEmitNativeFormat() {
  console.log('  emit() with native payload format');

  const oldFormat = process.env.WEBHOOK_FORMAT;
  process.env.WEBHOOK_FORMAT = 'native';

  const httpPost = mockHttpPost();
  const channelStore = mockChannelStore({
    channels: { 'test-arn': { arn: 'test-arn', webhookUrl: 'http://example.com/webhook' } },
  });
  const redisMesh = mockRedisMesh();
  const dispatcher = new WebhookDispatcher({ channelStore, redisMesh, httpPost, targetLookup: publicLookup });

  await dispatcher.emit('test-arn', 'stream.started', { stream_id: 'live-123' });

  assert.strictEqual(httpPost._calls.length, 1, 'expected 1 HTTP call');
  const call = httpPost._calls[0];
  assert.ok(call.body.includes('"type":"stream.started"'));
  assert.ok(call.body.includes('"channelArn":"test-arn"'));
  assert.ok(call.body.includes('"stream_id":"live-123"'));

  if (oldFormat !== undefined) process.env.WEBHOOK_FORMAT = oldFormat;
  else delete process.env.WEBHOOK_FORMAT;
}

async function testEmitEventBridgeFormat() {
  console.log('  emit() with EventBridge payload format');

  const oldFormat = process.env.WEBHOOK_FORMAT;
  process.env.WEBHOOK_FORMAT = 'eventbridge';

  // The WEBHOOK_FORMAT env is read at module load — reload the module
  // so the eventbridge branch is exercised.
  delete require.cache[require.resolve('../src/services/webhookDispatcher')];
  const ReloadedWebhookDispatcher = require('../src/services/webhookDispatcher');

  const httpPost = mockHttpPost();
  const channelStore = mockChannelStore({
    channels: { 'eb-arn': { arn: 'eb-arn', webhookUrl: 'http://example.com/eb' } },
  });
  const redisMesh = mockRedisMesh();
  const dispatcher = new ReloadedWebhookDispatcher({ channelStore, redisMesh, httpPost });

  await dispatcher.emit('eb-arn', 'stream.ended', {});

  assert.strictEqual(httpPost._calls.length, 1);
  const parsed = JSON.parse(httpPost._calls[0].body);
  assert.strictEqual(parsed['detail-type'], 'IVS Stream State Change');
  assert.strictEqual(parsed.source, 'aws.ivs');
  assert.strictEqual(parsed.detail.event_name, 'stream.ended');

  if (oldFormat !== undefined) process.env.WEBHOOK_FORMAT = oldFormat;
  else delete process.env.WEBHOOK_FORMAT;
  delete require.cache[require.resolve('../src/services/webhookDispatcher')];
}

async function testEmitNoWebhookUrl() {
  console.log('  emit() skips when channel has no webhookUrl');

  const httpPost = mockHttpPost();
  const channelStore = mockChannelStore({
    channels: { 'no-webhook': { arn: 'no-webhook' } },
  });
  const redisMesh = mockRedisMesh();
  const dispatcher = new WebhookDispatcher({ channelStore, redisMesh, httpPost, targetLookup: publicLookup });

  await dispatcher.emit('no-webhook', 'stream.started', {});

  assert.strictEqual(httpPost._calls.length, 0, 'expected no HTTP calls');
}

// ── Tests for retry-queue layout (sorted set) ────────────────────────────────

async function testRetryQueueEnqueueOnFailure() {
  console.log('  Retry queue enqueued on delivery failure (single sorted set)');

  const httpPost = mockHttpPost({ shouldFail: true });
  const channelStore = mockChannelStore({
    channels: { 'retry-arn': { arn: 'retry-arn', webhookUrl: 'http://fail.example.com' } },
  });
  const redisMesh = mockRedisMesh();
  const dispatcher = new WebhookDispatcher({ channelStore, redisMesh, httpPost, targetLookup: publicLookup });

  await dispatcher.emit('retry-arn', 'stream.started', {});

  // Items must land in the unified sorted set, NOT a per-arn list.
  assert.strictEqual(Object.keys(redisMesh._lists).length, 0, 'no per-arn list should exist');
  const z = redisMesh._zsets[RETRY_ZSET];
  assert.ok(z, `expected sorted set ${RETRY_ZSET}`);
  assert.strictEqual(z.length, 1, 'expected 1 zset member');

  const item = JSON.parse(z[0].value);
  assert.strictEqual(item.attempt, 2, 'expected attempt=2 after first failure');
  assert.strictEqual(item.channelArn, 'retry-arn', 'channelArn embedded in member');
  assert.ok(item.notBefore > Date.now(), 'notBefore in future');
  assert.strictEqual(z[0].score, item.notBefore, 'zset score equals notBefore');
  assert.ok(item.url, 'expected url');
  assert.ok(item.event, 'expected event');
}

async function testExponentialBackoffDelays() {
  console.log('  Exponential backoff delays (5s, 15s, 60s, 300s)');

  const delays = [5000, 15000, 60000, 300000];

  const httpPost = mockHttpPost({ shouldFail: true });
  const channelStore = mockChannelStore({
    channels: { 'backoff-arn': { arn: 'backoff-arn', webhookUrl: 'http://backoff.example.com' } },
  });
  const redisMesh = mockRedisMesh();
  const dispatcher = new WebhookDispatcher({ channelStore, redisMesh, httpPost, targetLookup: publicLookup });

  for (let attempt = 1; attempt <= 4; attempt++) {
    await dispatcher._deliver('http://backoff.example.com', { type: 'test' }, attempt, 'backoff-arn');
  }

  const z = redisMesh._zsets[RETRY_ZSET];
  assert.strictEqual(z.length, 4, 'expected 4 zset members');

  // Members are stored in insertion order; verify each scheduled delay.
  for (let i = 0; i < 4; i++) {
    const item = JSON.parse(z[i].value);
    const expectedDelay = delays[i];
    const actualDelay = z[i].score - Date.now();
    assert.ok(
      Math.abs(actualDelay - expectedDelay) < 100,
      `attempt ${i+1} delay mismatch (expected ${expectedDelay}, got ${actualDelay})`
    );
    assert.strictEqual(item.attempt, i + 2, `attempt counter should be ${i+2}`);
  }
}

async function testMaxAttemptsCutoff() {
  console.log('  MAX_ATTEMPTS=5 cutoff (no enqueue after 5th failure)');

  const httpPost = mockHttpPost({ shouldFail: true });
  const channelStore = mockChannelStore({
    channels: { 'max-arn': { arn: 'max-arn', webhookUrl: 'http://max.example.com' } },
  });
  const redisMesh = mockRedisMesh();
  const dispatcher = new WebhookDispatcher({ channelStore, redisMesh, httpPost, targetLookup: publicLookup });

  await dispatcher._deliver('http://max.example.com', { type: 'test' }, 5, 'max-arn');

  const z = redisMesh._zsets[RETRY_ZSET];
  assert.strictEqual(z ? z.length : 0, 0, 'expected no enqueue after 5th attempt');
}

// ── Tests for drain semantics ────────────────────────────────────────────────

async function testDrainOnlyTakesDueItems() {
  console.log('  Drain processes only items with notBefore <= now');

  const httpPost = mockHttpPost(); // success
  const channelStore = mockChannelStore();
  const redisMesh = mockRedisMesh();
  const dispatcher = new WebhookDispatcher({ channelStore, redisMesh, httpPost, targetLookup: publicLookup });

  // Stage 3 items: 2 due, 1 in the future.
  const now = Date.now();
  await redisMesh.client.zAdd(RETRY_ZSET, [
    { score: now - 1000, value: JSON.stringify({ url: 'http://r/1', event: { type: 'e1' }, attempt: 2, channelArn: 'a1', notBefore: now - 1000 }) },
    { score: now - 500,  value: JSON.stringify({ url: 'http://r/2', event: { type: 'e2' }, attempt: 2, channelArn: 'a2', notBefore: now - 500 }) },
    { score: now + 60_000, value: JSON.stringify({ url: 'http://r/3', event: { type: 'e3' }, attempt: 2, channelArn: 'a3', notBefore: now + 60_000 }) },
  ]);

  await dispatcher._drain();

  assert.strictEqual(httpPost._calls.length, 2, 'expected only 2 due items delivered');
  // The not-yet-due item must remain in the set.
  assert.strictEqual(redisMesh._zsets[RETRY_ZSET].length, 1, 'future item remains');
  const remaining = JSON.parse(redisMesh._zsets[RETRY_ZSET][0].value);
  assert.strictEqual(remaining.channelArn, 'a3');
}

async function testDrainBatchCap() {
  console.log(`  Drain caps in-flight batch to ${DRAIN_BATCH_MAX} items per tick`);

  // Receiver hangs (records call but never returns) — we measure how many
  // items the drain pops in a single tick before yielding.
  let inflight = 0;
  let peak = 0;
  let calls = 0;
  const httpPost = async (opts, body) => {
    calls++;
    inflight++;
    if (inflight > peak) peak = inflight;
    // Resolve synchronously enough that the drain loop keeps popping.
    await new Promise(r => setImmediate(r));
    inflight--;
    return { status: 200, body: 'ok' };
  };
  const channelStore = mockChannelStore();
  const redisMesh = mockRedisMesh();
  const dispatcher = new WebhookDispatcher({ channelStore, redisMesh, httpPost, targetLookup: publicLookup });

  // Enqueue more than the batch cap, all due now.
  const now = Date.now();
  const overflow = DRAIN_BATCH_MAX + 50;
  const members = [];
  for (let i = 0; i < overflow; i++) {
    members.push({
      score: now - 1000,
      value: JSON.stringify({
        url: `http://r/${i}`,
        event: { type: 'e' },
        attempt: 2,
        channelArn: `a${i}`,
        notBefore: now - 1000,
      }),
    });
  }
  await redisMesh.client.zAdd(RETRY_ZSET, members);

  await dispatcher._drain();

  assert.strictEqual(calls, DRAIN_BATCH_MAX, `expected exactly ${DRAIN_BATCH_MAX} deliveries this tick (got ${calls})`);
  const left = redisMesh._zsets[RETRY_ZSET].length;
  assert.strictEqual(left, 50, `expected 50 items left in the set (got ${left})`);
}

async function testDrainAtomicClaim() {
  console.log('  Drain skips items already removed by a sibling worker (ZREM=0)');

  const httpPost = mockHttpPost();
  const channelStore = mockChannelStore();
  const redisMesh = mockRedisMesh();
  const dispatcher = new WebhookDispatcher({ channelStore, redisMesh, httpPost, targetLookup: publicLookup });

  const now = Date.now();
  const memberA = JSON.stringify({ url: 'http://r/a', event: { type: 'e' }, attempt: 2, channelArn: 'a', notBefore: now - 1 });
  const memberB = JSON.stringify({ url: 'http://r/b', event: { type: 'e' }, attempt: 2, channelArn: 'b', notBefore: now - 1 });
  await redisMesh.client.zAdd(RETRY_ZSET, [
    { score: now - 1, value: memberA },
    { score: now - 1, value: memberB },
  ]);

  // Sibling pod steals A before we ZREM it.
  const origZRem = redisMesh.client.zRem.bind(redisMesh.client);
  let first = true;
  redisMesh.client.zRem = async (key, member) => {
    if (first && member === memberA) {
      first = false;
      // Sibling already removed it.
      await origZRem(key, member);
      return 0;
    }
    return origZRem(key, member);
  };

  await dispatcher._drain();

  // Only B should have been delivered; A was claimed by the sibling.
  assert.strictEqual(httpPost._calls.length, 1, 'expected exactly 1 delivery (the unclaimed one)');
  const delivered = JSON.parse(httpPost._calls[0].body);
  assert.strictEqual(delivered.channelArn, undefined, 'channelArn is not in event body but in member'); // sanity
  // The delivered URL identifies B.
  assert.strictEqual(httpPost._calls[0].opts.path, '/b');
}

// ── Tests for legacy migration ───────────────────────────────────────────────

async function testMigrationMovesLegacyListsToZset() {
  console.log('  Migration: 100 staged retry items → sorted set, zero loss');

  const httpPost = mockHttpPost(); // success on every call
  const channelStore = mockChannelStore();
  const redisMesh = mockRedisMesh();
  const dispatcher = new WebhookDispatcher({ channelStore, redisMesh, httpPost, targetLookup: publicLookup });

  // Stage 100 items in the OLD list format, spread across 5 channels.
  // All notBefore in the past so they'd be ready on first drain.
  const past = Date.now() - 10_000;
  const expected = [];
  for (let i = 0; i < 100; i++) {
    const arn = `legacy-arn-${i % 5}`;
    const key = `${LEGACY_KEY_PREFIX}${arn}`;
    const item = {
      url: `http://r/${i}`,
      event: { type: 'stream.started', id: `evt-${i}` },
      attempt: 2,
      notBefore: past,
    };
    expected.push({ arn, url: item.url, eventId: `evt-${i}` });
    await redisMesh.client.rPush(key, JSON.stringify(item));
  }
  assert.strictEqual(
    Object.keys(redisMesh._lists).length, 5,
    'sanity: expected 5 legacy lists before migration'
  );

  const result = await dispatcher._migrateLegacyKeys();
  assert.strictEqual(result.migrated, 100, 'all 100 items migrated');
  assert.strictEqual(result.lists, 5, '5 legacy lists processed');

  // Legacy lists deleted.
  assert.strictEqual(
    Object.keys(redisMesh._lists).length, 0,
    'all legacy lists removed post-migration'
  );

  // Sorted set has all 100, each scored at the original notBefore.
  const z = redisMesh._zsets[RETRY_ZSET];
  assert.strictEqual(z.length, 100, '100 members in sorted set');
  for (const entry of z) {
    assert.strictEqual(entry.score, past, 'score preserved from legacy notBefore');
    const parsed = JSON.parse(entry.value);
    assert.ok(parsed.channelArn.startsWith('legacy-arn-'), 'channelArn extracted from legacy key');
    assert.ok(parsed.url.startsWith('http://r/'), 'url preserved');
  }

  // Drain — all 100 should now deliver. Cap is 100, so a single tick
  // handles the whole batch.
  await dispatcher._drain();
  assert.strictEqual(httpPost._calls.length, 100, 'all 100 deliver post-migration');

  // The set should be empty after a successful drain.
  assert.strictEqual(
    (redisMesh._zsets[RETRY_ZSET] || []).length, 0,
    'sorted set drained to empty'
  );
}

async function testMigrationIdempotent() {
  console.log('  Migration: second invocation is a no-op');

  const httpPost = mockHttpPost();
  const channelStore = mockChannelStore();
  const redisMesh = mockRedisMesh();
  const dispatcher = new WebhookDispatcher({ channelStore, redisMesh, httpPost, targetLookup: publicLookup });

  // First call with no legacy keys returns zeros.
  const first = await dispatcher._migrateLegacyKeys();
  assert.strictEqual(first.migrated, 0);
  assert.strictEqual(first.lists, 0);

  // Stage a key AFTER first migration ran; in this dispatcher instance
  // the migration flag is set, so a second call must NOT process it.
  // (Migration is a one-shot per-process; the legacy key would persist
  // until another fresh process picks it up, which is acceptable for
  // a rolling upgrade.)
  await redisMesh.client.rPush(`${LEGACY_KEY_PREFIX}leftover`, JSON.stringify({
    url: 'http://x', event: {}, attempt: 2, notBefore: 1,
  }));
  const second = await dispatcher._migrateLegacyKeys();
  assert.strictEqual(second.migrated, 0, 'idempotency: no double-migration');
  assert.strictEqual(second.lists, 0);

  // A fresh dispatcher (new process) DOES pick up the leftover.
  const dispatcher2 = new WebhookDispatcher({ channelStore, redisMesh, httpPost, targetLookup: publicLookup });
  const third = await dispatcher2._migrateLegacyKeys();
  assert.strictEqual(third.migrated, 1, 'fresh process migrates pending key');
  assert.strictEqual(third.lists, 1);
}

// ── Tests for HMAC env var resolution (Audit-4 drift #1) ────────────────────
//
// resolveHmacSecret() reads process.env at call time, so we can exercise all
// five cases by setting/deleting the vars around each call.

function withEnv(vars, fn) {
  // Save and restore env vars around fn().
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { return fn(); }
  finally {
    for (const [k, sv] of Object.entries(saved)) {
      if (sv === undefined) delete process.env[k];
      else process.env[k] = sv;
    }
  }
}

function testHmacBothSetSameValue() {
  console.log('  HMAC: both vars set, same value → uses it, no error emitted');
  // Retrieve the resolver fresh by requiring the module — the exported
  // resolveHmacSecret reads process.env at call time.
  const { resolveHmacSecret } = require('../src/services/webhookDispatcher');
  const result = withEnv(
    { LVS_WEBHOOK_SECRET: 'shared-secret', WEBHOOK_HMAC_SECRET: 'shared-secret' },
    () => resolveHmacSecret()
  );
  assert.strictEqual(result.secret, 'shared-secret');
  assert.strictEqual(result.varName, 'LVS_WEBHOOK_SECRET');
}

function testHmacBothSetDifferentValues() {
  console.log('  HMAC: both vars set, different values → uses LVS_WEBHOOK_SECRET');
  const { resolveHmacSecret } = require('../src/services/webhookDispatcher');
  const result = withEnv(
    { LVS_WEBHOOK_SECRET: 'new-secret', WEBHOOK_HMAC_SECRET: 'old-secret' },
    () => resolveHmacSecret()
  );
  assert.strictEqual(result.secret, 'new-secret', 'should prefer LVS_WEBHOOK_SECRET');
  assert.strictEqual(result.varName, 'LVS_WEBHOOK_SECRET');
}

function testHmacOnlyLegacySet() {
  console.log('  HMAC: only WEBHOOK_HMAC_SECRET set → uses it (legacy path)');
  const { resolveHmacSecret } = require('../src/services/webhookDispatcher');
  const result = withEnv(
    { LVS_WEBHOOK_SECRET: undefined, WEBHOOK_HMAC_SECRET: 'legacy-secret' },
    () => resolveHmacSecret()
  );
  assert.strictEqual(result.secret, 'legacy-secret');
  assert.strictEqual(result.varName, 'WEBHOOK_HMAC_SECRET');
}

function testHmacOnlyNewVarSet() {
  console.log('  HMAC: only LVS_WEBHOOK_SECRET set → uses it (new path)');
  const { resolveHmacSecret } = require('../src/services/webhookDispatcher');
  const result = withEnv(
    { LVS_WEBHOOK_SECRET: 'new-only-secret', WEBHOOK_HMAC_SECRET: undefined },
    () => resolveHmacSecret()
  );
  assert.strictEqual(result.secret, 'new-only-secret');
  assert.strictEqual(result.varName, 'LVS_WEBHOOK_SECRET');
}

function testHmacNeitherSet() {
  console.log('  HMAC: neither var set → fails closed (secret null, varName none)');
  const { resolveHmacSecret } = require('../src/services/webhookDispatcher');
  const result = withEnv(
    { LVS_WEBHOOK_SECRET: undefined, WEBHOOK_HMAC_SECRET: undefined },
    () => resolveHmacSecret()
  );
  assert.strictEqual(result.secret, null);
  assert.strictEqual(result.varName, 'none');
}

// Verify that _deliver actually signs with the resolved secret.  We do
// this by constructing a dispatcher backed by a fresh module load that has
// a known secret wired, firing a delivery, and checking the
// X-LVS-Signature header on the captured call matches the expected HMAC.
async function testHmacSignatureAppliedOnDeliver() {
  console.log('  HMAC: _deliver applies X-LVS-Signature derived from resolved secret');
  const secret = 'test-hmac-secret-deliver';

  // Clear the module cache so a fresh require picks up the env var.
  delete require.cache[require.resolve('../src/services/webhookDispatcher')];
  const oldSpecific = process.env.LVS_WEBHOOK_SECRET;
  const oldLegacy   = process.env.WEBHOOK_HMAC_SECRET;
  process.env.LVS_WEBHOOK_SECRET = secret;
  delete process.env.WEBHOOK_HMAC_SECRET;

  let FreshDispatcher;
  try {
    FreshDispatcher = require('../src/services/webhookDispatcher');
  } finally {
    // Restore env; next require picks up the restored state if needed.
    if (oldSpecific === undefined) delete process.env.LVS_WEBHOOK_SECRET;
    else process.env.LVS_WEBHOOK_SECRET = oldSpecific;
    if (oldLegacy === undefined) delete process.env.WEBHOOK_HMAC_SECRET;
    else process.env.WEBHOOK_HMAC_SECRET = oldLegacy;
    // Put the original module back so subsequent tests are unaffected.
    delete require.cache[require.resolve('../src/services/webhookDispatcher')];
  }

  const httpPost = mockHttpPost({ status: 200 });
  const dispatcher = new FreshDispatcher({
    channelStore: mockChannelStore(),
    redisMesh: mockRedisMesh(),
    httpPost,
  });

  const event = { type: 'recording.completed', id: 'evt-sig-test' };
  await dispatcher._deliver('http://example.com/hook', event, 1, 'sig-arn');

  assert.strictEqual(httpPost._calls.length, 1, 'expected one HTTP call');
  const { opts, body } = httpPost._calls[0];
  const sigHeader = opts.headers['X-LVS-Signature'];
  assert.ok(sigHeader, 'expected X-LVS-Signature header to be present');
  assert.ok(sigHeader.startsWith('sha256='), 'expected sha256= prefix');

  const expectedSig = 'sha256=' + crypto
    .createHmac('sha256', secret)
    .update(Buffer.from(body, 'utf8'))
    .digest('hex');
  assert.strictEqual(sigHeader, expectedSig, 'HMAC signature must match');
}

// ── Runner ───────────────────────────────────────────────────────────────────

async function run() {
  console.log('Running webhookDispatcher tests...');
  testEventBridgeStreamStarted();
  testEventBridgeRecordingCompleted();
  testEventBridgeUnknownEventType();
  await testEmitNativeFormat();
  await testEmitEventBridgeFormat();
  await testEmitNoWebhookUrl();
  await testRetryQueueEnqueueOnFailure();
  await testExponentialBackoffDelays();
  await testMaxAttemptsCutoff();
  await testDrainOnlyTakesDueItems();
  await testDrainBatchCap();
  await testDrainAtomicClaim();
  await testMigrationMovesLegacyListsToZset();
  await testMigrationIdempotent();
  // HMAC env var resolution (Audit-4 drift #1)
  testHmacBothSetSameValue();
  testHmacBothSetDifferentValues();
  testHmacOnlyLegacySet();
  testHmacOnlyNewVarSet();
  testHmacNeitherSet();
  await testHmacSignatureAppliedOnDeliver();
  console.log('All webhookDispatcher tests passed\n');
}

if (require.main === module) {
  run().catch((err) => {
    console.error('Test failed:', err);
    process.exit(1);
  });
}

module.exports = { run };
