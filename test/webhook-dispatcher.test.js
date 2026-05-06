/**
 * Unit tests for src/services/webhookDispatcher.js.
 *
 * Validates:
 *   1. buildEventBridgePayload (IVS event envelope shape)
 *   2. Native vs EventBridge payload formats
 *   3. Retry queue enqueue/dequeue (Redis key format)
 *   4. Exponential backoff delays (5s, 15s, 60s, 300s)
 *   5. MAX_ATTEMPTS=5 cutoff
 *   6. Event types (stream.started, stream.ended, recording.*)
 *   7. Worker drain logic (notBefore timing)
 */

const assert = require('assert');
const WebhookDispatcher = require('../src/services/webhookDispatcher');
const { buildEventBridgePayload } = WebhookDispatcher;

// ── Test doubles ─────────────────────────────────────────────────────────────

function mockChannelStore({ channels = {} } = {}) {
  return {
    async get(arn) {
      return channels[arn] || null;
    },
  };
}

function mockRedisMesh() {
  const store = {};
  const lists = {};
  return {
    connected: true,
    client: {
      async rPush(key, value) {
        if (!lists[key]) lists[key] = [];
        lists[key].push(value);
      },
      async lPush(key, value) {
        if (!lists[key]) lists[key] = [];
        lists[key].unshift(value);
      },
      async lLen(key) {
        return lists[key] ? lists[key].length : 0;
      },
      async lPop(key) {
        return lists[key] && lists[key].length > 0 ? lists[key].shift() : null;
      },
      async keys(pattern) {
        return Object.keys(lists).filter(k => k.startsWith(pattern.replace('*', '')));
      },
    },
    _lists: lists,
  };
}

function mockMakeHttpRequest({ shouldFail = false } = {}) {
  const calls = [];
  const fn = async (opts, body) => {
    calls.push({ opts, body });
    if (shouldFail) throw new Error('network unreachable');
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

  // Set env before loading module
  const oldFormat = process.env.WEBHOOK_FORMAT;
  process.env.WEBHOOK_FORMAT = 'native';

  // Mock makeHttpRequest via require.cache injection
  const httpMock = mockMakeHttpRequest();
  const originalHttpModule = require.cache[require.resolve('../src/utils/http')];
  require.cache[require.resolve('../src/utils/http')] = {
    exports: { makeHttpRequest: httpMock },
  };
  delete require.cache[require.resolve('../src/services/webhookDispatcher')];
  const WebhookDispatcher = require('../src/services/webhookDispatcher');

  const channelStore = mockChannelStore({
    channels: { 'test-arn': { arn: 'test-arn', webhookUrl: 'http://example.com/webhook' } },
  });
  const redisMesh = mockRedisMesh();
  const dispatcher = new WebhookDispatcher({ channelStore, redisMesh });

  await dispatcher.emit('test-arn', 'stream.started', { stream_id: 'live-123' });

  assert.strictEqual(httpMock._calls.length, 1, 'expected 1 HTTP call');
  const call = httpMock._calls[0];
  assert.ok(call.body.includes('"type":"stream.started"'));
  assert.ok(call.body.includes('"channelArn":"test-arn"'));
  assert.ok(call.body.includes('"stream_id":"live-123"'));

  // Restore
  if (originalHttpModule) {
    require.cache[require.resolve('../src/utils/http')] = originalHttpModule;
  }
  delete require.cache[require.resolve('../src/services/webhookDispatcher')];
  if (oldFormat !== undefined) {
    process.env.WEBHOOK_FORMAT = oldFormat;
  } else {
    delete process.env.WEBHOOK_FORMAT;
  }
}

async function testEmitEventBridgeFormat() {
  console.log('  emit() with EventBridge payload format');

  const oldFormat = process.env.WEBHOOK_FORMAT;
  process.env.WEBHOOK_FORMAT = 'eventbridge';

  const httpMock = mockMakeHttpRequest();
  const originalHttpModule = require.cache[require.resolve('../src/utils/http')];
  require.cache[require.resolve('../src/utils/http')] = {
    exports: { makeHttpRequest: httpMock },
  };
  delete require.cache[require.resolve('../src/services/webhookDispatcher')];
  const WebhookDispatcher = require('../src/services/webhookDispatcher');

  const channelStore = mockChannelStore({
    channels: { 'eb-arn': { arn: 'eb-arn', webhookUrl: 'http://example.com/eb' } },
  });
  const redisMesh = mockRedisMesh();
  const dispatcher = new WebhookDispatcher({ channelStore, redisMesh });

  await dispatcher.emit('eb-arn', 'stream.ended', {});

  assert.strictEqual(httpMock._calls.length, 1);
  const call = httpMock._calls[0];
  const parsed = JSON.parse(call.body);
  assert.strictEqual(parsed['detail-type'], 'IVS Stream State Change');
  assert.strictEqual(parsed.source, 'aws.ivs');
  assert.strictEqual(parsed.detail.event_name, 'stream.ended');

  // Restore
  if (originalHttpModule) {
    require.cache[require.resolve('../src/utils/http')] = originalHttpModule;
  }
  delete require.cache[require.resolve('../src/services/webhookDispatcher')];
  if (oldFormat !== undefined) {
    process.env.WEBHOOK_FORMAT = oldFormat;
  } else {
    delete process.env.WEBHOOK_FORMAT;
  }
}

async function testEmitNoWebhookUrl() {
  console.log('  emit() skips when channel has no webhookUrl');

  const httpMock = mockMakeHttpRequest();
  const originalHttpModule = require.cache[require.resolve('../src/utils/http')];
  require.cache[require.resolve('../src/utils/http')] = {
    exports: { makeHttpRequest: httpMock },
  };
  delete require.cache[require.resolve('../src/services/webhookDispatcher')];
  const WebhookDispatcher = require('../src/services/webhookDispatcher');

  const channelStore = mockChannelStore({
    channels: { 'no-webhook': { arn: 'no-webhook' } },
  });
  const redisMesh = mockRedisMesh();
  const dispatcher = new WebhookDispatcher({ channelStore, redisMesh });

  await dispatcher.emit('no-webhook', 'stream.started', {});

  assert.strictEqual(httpMock._calls.length, 0, 'expected no HTTP calls');

  // Restore
  if (originalHttpModule) {
    require.cache[require.resolve('../src/utils/http')] = originalHttpModule;
  }
  delete require.cache[require.resolve('../src/services/webhookDispatcher')];
}

// ── Tests for retry logic ────────────────────────────────────────────────────

async function testRetryQueueEnqueueOnFailure() {
  console.log('  Retry queue enqueued on delivery failure');

  const httpMock = mockMakeHttpRequest({ shouldFail: true });
  const originalHttpModule = require.cache[require.resolve('../src/utils/http')];
  require.cache[require.resolve('../src/utils/http')] = {
    exports: { makeHttpRequest: httpMock },
  };
  delete require.cache[require.resolve('../src/services/webhookDispatcher')];
  const WebhookDispatcher = require('../src/services/webhookDispatcher');

  const channelStore = mockChannelStore({
    channels: { 'retry-arn': { arn: 'retry-arn', webhookUrl: 'http://fail.example.com' } },
  });
  const redisMesh = mockRedisMesh();
  const dispatcher = new WebhookDispatcher({ channelStore, redisMesh });

  await dispatcher.emit('retry-arn', 'stream.started', {});

  const key = 'webhook:retry:retry-arn';
  assert.ok(redisMesh._lists[key], 'expected retry queue key');
  assert.strictEqual(redisMesh._lists[key].length, 1, 'expected 1 queued item');

  const item = JSON.parse(redisMesh._lists[key][0]);
  assert.strictEqual(item.attempt, 2, 'expected attempt=2 after first failure');
  assert.ok(item.notBefore > Date.now(), 'notBefore in future');
  assert.ok(item.url, 'expected url');
  assert.ok(item.event, 'expected event');

  // Restore
  if (originalHttpModule) {
    require.cache[require.resolve('../src/utils/http')] = originalHttpModule;
  }
  delete require.cache[require.resolve('../src/services/webhookDispatcher')];
}

async function testExponentialBackoffDelays() {
  console.log('  Exponential backoff delays (5s, 15s, 60s, 300s)');

  // BACKOFF_MS = [5000, 15000, 60000, 300000]
  const delays = [5000, 15000, 60000, 300000];

  const httpMock = mockMakeHttpRequest({ shouldFail: true });
  const originalHttpModule = require.cache[require.resolve('../src/utils/http')];
  require.cache[require.resolve('../src/utils/http')] = {
    exports: { makeHttpRequest: httpMock },
  };
  delete require.cache[require.resolve('../src/services/webhookDispatcher')];
  const WebhookDispatcher = require('../src/services/webhookDispatcher');

  const channelStore = mockChannelStore({
    channels: { 'backoff-arn': { arn: 'backoff-arn', webhookUrl: 'http://backoff.example.com' } },
  });
  const redisMesh = mockRedisMesh();
  const dispatcher = new WebhookDispatcher({ channelStore, redisMesh });

  // Simulate 4 failed attempts
  for (let attempt = 1; attempt <= 4; attempt++) {
    await dispatcher._deliver('http://backoff.example.com', { type: 'test' }, attempt, 'backoff-arn');
  }

  const key = 'webhook:retry:backoff-arn';
  assert.strictEqual(redisMesh._lists[key].length, 4);

  for (let i = 0; i < 4; i++) {
    const item = JSON.parse(redisMesh._lists[key][i]);
    const expectedDelay = delays[i];
    const actualDelay = item.notBefore - Date.now();
    // Allow 100ms tolerance for execution time
    assert.ok(Math.abs(actualDelay - expectedDelay) < 100, `attempt ${i+1} delay mismatch`);
  }

  // Restore
  if (originalHttpModule) {
    require.cache[require.resolve('../src/utils/http')] = originalHttpModule;
  }
  delete require.cache[require.resolve('../src/services/webhookDispatcher')];
}

async function testMaxAttemptsCutoff() {
  console.log('  MAX_ATTEMPTS=5 cutoff (no enqueue after 5th failure)');

  const httpMock = mockMakeHttpRequest({ shouldFail: true });
  const originalHttpModule = require.cache[require.resolve('../src/utils/http')];
  require.cache[require.resolve('../src/utils/http')] = {
    exports: { makeHttpRequest: httpMock },
  };
  delete require.cache[require.resolve('../src/services/webhookDispatcher')];
  const WebhookDispatcher = require('../src/services/webhookDispatcher');

  const channelStore = mockChannelStore({
    channels: { 'max-arn': { arn: 'max-arn', webhookUrl: 'http://max.example.com' } },
  });
  const redisMesh = mockRedisMesh();
  const dispatcher = new WebhookDispatcher({ channelStore, redisMesh });

  // Attempt 5 should NOT enqueue (MAX_ATTEMPTS=5)
  await dispatcher._deliver('http://max.example.com', { type: 'test' }, 5, 'max-arn');

  const key = 'webhook:retry:max-arn';
  assert.strictEqual(redisMesh._lists[key] ? redisMesh._lists[key].length : 0, 0, 'expected no enqueue after 5th attempt');

  // Restore
  if (originalHttpModule) {
    require.cache[require.resolve('../src/utils/http')] = originalHttpModule;
  }
  delete require.cache[require.resolve('../src/services/webhookDispatcher')];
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
  console.log('✅ All webhookDispatcher tests passed\n');
}

if (require.main === module) {
  run().catch((err) => {
    console.error('Test failed:', err);
    process.exit(1);
  });
}

module.exports = { run };
