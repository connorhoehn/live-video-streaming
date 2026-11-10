'use strict';
/**
 * Webhook delivery guarantees:
 *   - a delivery that exhausts its retries (or cannot be queued) lands in a
 *     bounded dead-letter list and can be replayed;
 *   - X-LVS-Signature-V2 signs `<t>.<body>`, while X-LVS-Signature stays the
 *     body-only HMAC existing receivers verify;
 *   - every event carries a per-channel sequence that increases across pods,
 *     and none at all when Redis cannot supply one;
 *   - production refuses to send unsigned.
 *
 * Run: node --test test/webhook-delivery-guarantees.test.js
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { fakeWebhookRedis, createStore } = require('./helpers/fake-webhook-redis');

const DISPATCHER_PATH = require.resolve('../src/services/webhookDispatcher');
const ARN = 'arn:aws:ivs:us-east-1:1:channel/guarantees';
const OTHER_ARN = 'arn:aws:ivs:us-east-1:1:channel/other';
const SECRET = 'delivery-guarantees-secret';
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

// The signing secret is resolved when the module loads.
function loadDispatcher(secret) {
  const saved = { a: process.env.LVS_WEBHOOK_SECRET, b: process.env.WEBHOOK_HMAC_SECRET, f: process.env.WEBHOOK_FORMAT };
  delete process.env.WEBHOOK_HMAC_SECRET;
  delete process.env.WEBHOOK_FORMAT;
  if (secret) process.env.LVS_WEBHOOK_SECRET = secret; else delete process.env.LVS_WEBHOOK_SECRET;
  delete require.cache[DISPATCHER_PATH];
  try {
    return require(DISPATCHER_PATH);
  } finally {
    for (const [k, v] of [['LVS_WEBHOOK_SECRET', saved.a], ['WEBHOOK_HMAC_SECRET', saved.b], ['WEBHOOK_FORMAT', saved.f]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

function recorder({ status = 200 } = {}) {
  const calls = [];
  const fn = async (opts, body) => {
    calls.push({ opts, raw: body.toString('utf8'), body: JSON.parse(body.toString('utf8')) });
    if (fn.fail) throw new Error('connect ECONNREFUSED');
    return { status: fn.status, body: '' };
  };
  fn.calls = calls;
  fn.status = status;
  fn.fail = false;
  return fn;
}

function pod(Dispatcher, { store = createStore(), post = recorder(), channels = { [ARN]: 'https://hooks.example.com/ch', [OTHER_ARN]: 'https://hooks.example.com/ch' } } = {}) {
  const mesh = fakeWebhookRedis(store);
  const d = new Dispatcher({
    channelStore: { get: async (arn) => (channels[arn] ? { arn, webhookUrl: channels[arn] } : null) },
    redisMesh: mesh,
    targetLookup: publicLookup,
    httpPost: post,
  });
  return { d, mesh, store, post };
}

// Make every queued retry due now and run the worker until the queue is empty.
async function drainAll(p, Dispatcher) {
  for (let i = 0; i < 10; i++) {
    const z = p.store.zsets.get(Dispatcher.RETRY_ZSET) || [];
    if (z.length === 0) return;
    for (const e of z) e.score = 0;
    await p.d._drain();
  }
}

const savedNodeEnv = process.env.NODE_ENV;
const savedDev = process.env.INSECURE_DEV_MODE;
afterEach(() => {
  if (savedNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedNodeEnv;
  if (savedDev === undefined) delete process.env.INSECURE_DEV_MODE; else process.env.INSECURE_DEV_MODE = savedDev;
});

describe('dead letters', () => {
  const D = loadDispatcher(SECRET);

  it('a delivery that exhausts its retries is dead-lettered with its event, target, attempts and error', async () => {
    const p = pod(D);
    p.post.fail = true;
    await p.d.emit(ARN, 'stream.started', { streamId: 's1' });
    await drainAll(p, D);
    assert.equal(p.post.calls.length, D.MAX_ATTEMPTS);

    const { source, entries } = await p.d.listDeadLetters();
    assert.equal(source, 'redis');
    assert.equal(entries.length, 1);
    const e = entries[0];
    assert.equal(e.url, 'https://hooks.example.com/ch');
    assert.equal(e.channelArn, ARN);
    assert.equal(e.eventType, 'stream.started');
    assert.equal(e.attempts, D.MAX_ATTEMPTS);
    assert.equal(e.reason, 'max_attempts');
    assert.match(e.lastError, /ECONNREFUSED/);
    assert.ok(Date.parse(e.firstAttemptAt) <= Date.parse(e.deadLetteredAt));
    assert.deepEqual(e.event, p.post.calls[0].body);
    const stored = p.store.lists.get(D.DEAD_LETTER_LIST)[0];
    assert.ok(!stored.includes(SECRET), 'the signing secret is never stored');
  });

  it('a non-2xx answer on the last attempt is dead-lettered with its HTTP status', async () => {
    const p = pod(D, { post: recorder({ status: 500 }) });
    await p.d._deliver('https://hooks.example.com/ch', { id: 'e1', type: 'stream.ended' }, D.MAX_ATTEMPTS, ARN);
    const [e] = (await p.d.listDeadLetters()).entries;
    assert.equal(e.httpStatus, 500);
  });

  it('replay on another pod redelivers the same event once and removes the entry', async () => {
    const store = createStore();
    const a = pod(D, { store });
    a.post.fail = true;
    await a.d.emit(ARN, 'recording.completed', { recordingId: 'r1' });
    await drainAll(a, D);
    const [entry] = (await a.d.listDeadLetters()).entries;

    const b = pod(D, { store });
    const out = await b.d.replayDeadLetter(entry.id);
    assert.deepEqual(out, { found: true, outcome: 'delivered' });
    assert.equal(b.post.calls.length, 1);
    assert.deepEqual(b.post.calls[0].body, entry.event, 'same event id and sequence');
    assert.deepEqual((await a.d.listDeadLetters()).entries, []);
    assert.deepEqual(await a.d.replayDeadLetter(entry.id), { found: false });
  });

  it('a replay that fails again goes back through retries rather than vanishing', async () => {
    const p = pod(D);
    p.post.fail = true;
    await p.d._deliver('https://hooks.example.com/ch', { id: 'e2', type: 'stream.ended' }, D.MAX_ATTEMPTS, ARN);
    const [entry] = (await p.d.listDeadLetters()).entries;
    assert.deepEqual(await p.d.replayDeadLetter(entry.id), { found: true, outcome: 'retrying' });
  });

  it('the list is capped', async () => {
    const p = pod(D);
    for (let i = 0; i < D.DEAD_LETTER_MAX + 5; i++) {
      await p.d._deadLetter({ url: 'https://hooks.example.com/ch', event: { id: `e${i}`, type: 'stream.started' }, channelArn: ARN, attempts: 5, reason: 'max_attempts' });
    }
    assert.equal(p.store.lists.get(D.DEAD_LETTER_LIST).length, D.DEAD_LETTER_MAX);
    assert.equal(JSON.parse(p.store.lists.get(D.DEAD_LETTER_LIST)[0]).event.id, `e${D.DEAD_LETTER_MAX + 4}`, 'newest kept');
  });

  it('a failure while Redis is down is held in memory, then moved to Redis on reconnect', async () => {
    const p = pod(D);
    p.post.fail = true;
    p.mesh.connected = false;
    await p.d.emit(ARN, 'stream.ended', {});
    assert.equal(p.post.calls.length, 1);
    const offline = await p.d.listDeadLetters();
    assert.equal(offline.source, 'memory');
    assert.equal(offline.entries[0].reason, 'retry_queue_unavailable');
    assert.equal(p.store.lists.get(D.DEAD_LETTER_LIST), undefined);

    p.mesh.connected = true;
    await p.d._drain();
    assert.equal(p.store.lists.get(D.DEAD_LETTER_LIST).length, 1);
    const online = await p.d.listDeadLetters();
    assert.equal(online.source, 'redis');
    assert.equal(online.entries.length, 1);
  });
});

describe('signatures', () => {
  const D = loadDispatcher(SECRET);

  it('X-LVS-Signature is still the body-only HMAC, byte for byte', async () => {
    const p = pod(D);
    await p.d.emit(ARN, 'stream.started', {});
    const { opts, raw } = p.post.calls[0];
    const expected = 'sha256=' + crypto.createHmac('sha256', SECRET).update(Buffer.from(raw, 'utf8')).digest('hex');
    assert.equal(opts.headers['X-LVS-Signature'], expected);
    assert.ok(!Number.isNaN(Date.parse(opts.headers['X-Webhook-Timestamp'])));
  });

  it('X-LVS-Signature-V2 signs `<t>.<body>` and fails for any other timestamp', async () => {
    const p = pod(D);
    const before = Math.floor(Date.now() / 1000);
    await p.d.emit(ARN, 'stream.started', {});
    const { opts, raw } = p.post.calls[0];
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(opts.headers['X-LVS-Signature-V2']);
    assert.ok(m, opts.headers['X-LVS-Signature-V2']);
    const t = Number(m[1]);
    assert.ok(t >= before && t <= before + 2);
    const sign = (ts) => crypto.createHmac('sha256', SECRET).update(`${ts}.${raw}`).digest('hex');
    assert.equal(m[2], sign(t));
    assert.notEqual(m[2], sign(t + 600), 'a replay with a fresh timestamp does not verify');
  });
});

describe('per-channel sequence', () => {
  const D = loadDispatcher(SECRET);

  it('increases across two pods and is independent per channel', async () => {
    const store = createStore();
    const a = pod(D, { store });
    const b = pod(D, { store });
    await a.d.emit(ARN, 'stream.started', {});
    await b.d.emit(ARN, 'session.created', {});
    await a.d.emit(ARN, 'stream.ended', {});
    await b.d.emit(OTHER_ARN, 'stream.started', {});
    const seqs = [...a.post.calls, ...b.post.calls]
      .filter((c) => c.body.channelArn === ARN)
      .map((c) => c.body.sequence).sort((x, y) => x - y);
    assert.deepEqual(seqs, [1, 2, 3]);
    assert.equal(b.post.calls.find((c) => c.body.channelArn === OTHER_ARN).body.sequence, 1);
    assert.equal(a.post.calls[0].opts.headers['X-LVS-Sequence'], '1');
    assert.equal(store.ttls.get(D.SEQUENCE_KEY_PREFIX + ARN), D.SEQUENCE_TTL_SEC);
  });

  it('a retry carries the sequence of the original event', async () => {
    const p = pod(D);
    p.post.fail = true;
    await p.d.emit(ARN, 'stream.started', {});
    p.post.fail = false;
    await drainAll(p, D);
    assert.equal(p.post.calls.length, 2);
    assert.equal(p.post.calls[1].body.sequence, p.post.calls[0].body.sequence);
  });

  it('is omitted (field and header) when Redis is unavailable', async () => {
    const p = pod(D);
    p.mesh.connected = false;
    await p.d.emit(ARN, 'stream.started', {});
    assert.equal('sequence' in p.post.calls[0].body, false);
    assert.equal(p.post.calls[0].opts.headers['X-LVS-Sequence'], undefined);
  });

  it('is not allocated for an event nobody receives', async () => {
    const p = pod(D, { channels: {} });
    await p.d.emit(ARN, 'stream.started', {});
    assert.equal(p.store.strings.size, 0);
  });
});

describe('unsigned deliveries', () => {
  const Unsigned = loadDispatcher(null);

  it('are refused in production, counted and dead-lettered', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.INSECURE_DEV_MODE;
    const p = pod(Unsigned);
    await p.d.emit(ARN, 'stream.started', {});
    assert.equal(p.post.calls.length, 0);
    assert.equal(p.d.stats.unsignedRefused, 1);
    const [e] = (await p.d.listDeadLetters()).entries;
    assert.equal(e.reason, 'unsigned_refused');
  });

  it('are refused in production even with INSECURE_DEV_MODE set', async () => {
    process.env.NODE_ENV = 'production';
    process.env.INSECURE_DEV_MODE = 'true';
    const p = pod(Unsigned);
    await p.d.emit(ARN, 'stream.started', {});
    assert.equal(p.post.calls.length, 0);
  });

  it('still go out outside production', async () => {
    process.env.NODE_ENV = 'development';
    const p = pod(Unsigned);
    await p.d.emit(ARN, 'stream.started', {});
    assert.equal(p.post.calls.length, 1);
    assert.equal(p.post.calls[0].opts.headers['X-LVS-Signature'], undefined);
    assert.equal(p.post.calls[0].opts.headers['X-LVS-Signature-V2'], undefined);
    assert.equal(p.d.stats.unsignedRefused, 0);
  });
});
