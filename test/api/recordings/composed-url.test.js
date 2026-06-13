'use strict';
/**
 * Unit tests for GET /api/recordings/:id/composed-url-current
 * (src/api/recordings/composed-url.js)
 *
 * Cross-repo drift fix — AUDIT-CROSS-REPO-2026-06-13 #3.
 *
 * Covers:
 *   1. 200 + correct shape with admin auth
 *   2. 401 without auth (bad bearer)
 *   3. 404 on unknown recordingId
 *   4. URL is composed from current LVS_BROWSER_URL, not the stored URL
 *   5. Trailing-slash on LVS_BROWSER_URL is stripped cleanly
 *   6. Falls back to composed.mp4 when no composedSegment / segments
 *   7. Uses composedSegment.key filename when present (preferred order)
 *   8. 400 when arn query param is missing
 */

const assert = require('assert');
const composedUrlFactory = require('../../../src/api/recordings/composed-url');

// ── helpers ──────────────────────────────────────────────────────────────────

function makeReq({ params = {}, query = {}, headers = {} } = {}) {
  return {
    params,
    query,
    headers,
    get(name) { return this.headers[name.toLowerCase()] || this.headers[name] || null; },
  };
}

function makeRes() {
  let statusCode = 200;
  let body = null;
  return {
    status(c) { statusCode = c; return this; },
    json(d)   { body = d; return this; },
    send(d)   { body = d; return this; },
    type()    { return this; },
    get _status() { return statusCode; },
    get _body()   { return body; },
  };
}

function makeRecordingManager(arn, records = []) {
  return {
    async listRecordings(a) {
      return a === arn ? records : [];
    },
  };
}

function makeChannelStore() {
  // Returns null for every ARN so stream-key auth falls through to admin check.
  return { async get() { return null; } };
}

// Run [auth, handler] pair against a req/res pair and return res.
// auth either calls next() (which resolves the promise) or responds directly
// (which sets res._body, never calling next). We detect the latter by
// watching res._body after a micro-tick.
async function invoke(pair, req, res) {
  const [auth, handler] = pair;
  let nextCalled = false;
  await new Promise((resolve) => {
    const next = () => { nextCalled = true; resolve(); };
    // auth may be sync or async; wrap in Promise.resolve so both are handled.
    Promise.resolve(auth(req, res, next)).then(() => {
      // If auth resolved without calling next, it responded directly.
      if (!nextCalled) resolve();
    }).catch(() => resolve());
  });
  if (!nextCalled) return res; // auth rejected — don't call handler
  await handler(req, res);
  return res;
}

// ── fixture data ──────────────────────────────────────────────────────────────

const TEST_ARN = 'arn:local:channel:test/ch-composed-url';
const TEST_REC_ID = '20260613-abcd1234';

const RECORD_WITH_COMPOSED = {
  recordingId: TEST_REC_ID,
  startedAt: '2026-06-13T00:00:00.000Z',
  composedSegment: { key: `${TEST_ARN.replace(/[^a-zA-Z0-9._-]/g, '_')}/${TEST_REC_ID}/composed.mp4`, url: 'file:///recordings/composed.mp4', size: 100 },
  segments: [{ key: 'old/path/recording_00001.mp4', url: 'file:///recordings/recording_00001.mp4' }],
};

const RECORD_NO_COMPOSED = {
  recordingId: TEST_REC_ID,
  startedAt: '2026-06-13T00:00:00.000Z',
  composedSegment: null,
  segments: [{ key: 'old/path/recording_00001.mp4', url: 'file:///recordings/recording_00001.mp4' }],
};

const RECORD_NO_SEGMENTS = {
  recordingId: TEST_REC_ID,
  startedAt: '2026-06-13T00:00:00.000Z',
  composedSegment: null,
  segments: [],
};

// ── tests ─────────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    failed++;
  }
}

const originalEnv = {};
function setEnv(key, val) {
  originalEnv[key] = process.env[key];
  if (val === undefined) delete process.env[key];
  else process.env[key] = val;
}
function restoreEnv() {
  for (const [k, v] of Object.entries(originalEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete originalEnv[k];
  }
}

async function main() {
  console.log('composed-url.js');

  // 1. 200 + correct shape with admin auth
  await test('200 + correct shape with admin auth', async () => {
    setEnv('ADMIN_TOKEN', 'test-secret');
    setEnv('LVS_BROWSER_URL', 'https://lvs.example.com');
    try {
      const pair = composedUrlFactory({
        channelStore: makeChannelStore(),
        recordingManager: makeRecordingManager(TEST_ARN, [RECORD_WITH_COMPOSED]),
      });
      const req = makeReq({
        params: { id: TEST_REC_ID },
        query: { arn: TEST_ARN },
        headers: { authorization: 'Bearer test-secret' },
      });
      const res = makeRes();
      await invoke(pair, req, res);
      assert.strictEqual(res._status, 200, `expected 200, got ${res._status}`);
      const body = res._body;
      assert.ok(body && typeof body.composedUrl === 'string', 'composedUrl must be a string');
      assert.ok(body && typeof body.playlistUrl === 'string', 'playlistUrl must be a string');
      assert.strictEqual(body.arn, TEST_ARN, 'arn must be echoed');
      assert.strictEqual(body.recordingId, TEST_REC_ID, 'recordingId must be echoed');
    } finally { restoreEnv(); }
  });

  // 2. 401 without auth (bad bearer)
  await test('401 without auth (bad bearer)', async () => {
    setEnv('ADMIN_TOKEN', 'test-secret');
    try {
      const pair = composedUrlFactory({ channelStore: makeChannelStore() });
      const req = makeReq({
        params: { id: TEST_REC_ID },
        query: { arn: TEST_ARN },
        headers: { authorization: 'Bearer wrong-token' },
      });
      const res = makeRes();
      await invoke(pair, req, res);
      assert.strictEqual(res._status, 401, `expected 401, got ${res._status}`);
    } finally { restoreEnv(); }
  });

  // 3. 404 on unknown recordingId
  await test('404 on unknown recordingId', async () => {
    setEnv('ADMIN_TOKEN', 'secret');
    setEnv('LVS_BROWSER_URL', 'https://lvs.example.com');
    try {
      const pair = composedUrlFactory({
        channelStore: makeChannelStore(),
        // recordingManager returns empty list → record not found
        recordingManager: makeRecordingManager(TEST_ARN, []),
      });
      const req = makeReq({
        params: { id: 'no-such-recording' },
        query: { arn: TEST_ARN },
        headers: { authorization: 'Bearer secret' },
      });
      const res = makeRes();
      await invoke(pair, req, res);
      assert.strictEqual(res._status, 404, `expected 404, got ${res._status}`);
    } finally { restoreEnv(); }
  });

  // 4. URL is composed from current LVS_BROWSER_URL, not the stored URL
  await test('URL is composed from current LVS_BROWSER_URL, not the stored URL', async () => {
    setEnv('ADMIN_TOKEN', 'secret');
    setEnv('LVS_BROWSER_URL', 'https://new-cluster.lvs.io');
    try {
      const pair = composedUrlFactory({
        channelStore: makeChannelStore(),
        recordingManager: makeRecordingManager(TEST_ARN, [RECORD_WITH_COMPOSED]),
      });
      const req = makeReq({
        params: { id: TEST_REC_ID },
        query: { arn: TEST_ARN },
        headers: { authorization: 'Bearer secret' },
      });
      const res = makeRes();
      await invoke(pair, req, res);
      assert.strictEqual(res._status, 200, `expected 200, got ${res._status}`);
      const { composedUrl } = res._body;
      // Must use the NEW env value, not any stored 'file://' URL
      assert.ok(
        composedUrl.startsWith('https://new-cluster.lvs.io/'),
        `composedUrl must start with current LVS_BROWSER_URL, got: ${composedUrl}`,
      );
      assert.ok(
        !composedUrl.startsWith('file://'),
        'composedUrl must not be the stored file:// URL',
      );
    } finally { restoreEnv(); }
  });

  // 5. Trailing slash on LVS_BROWSER_URL is stripped cleanly
  await test('trailing slash on LVS_BROWSER_URL is stripped cleanly', async () => {
    setEnv('ADMIN_TOKEN', 'secret');
    setEnv('LVS_BROWSER_URL', 'https://lvs.example.com/');
    try {
      const pair = composedUrlFactory({
        channelStore: makeChannelStore(),
        recordingManager: makeRecordingManager(TEST_ARN, [RECORD_NO_COMPOSED]),
      });
      const req = makeReq({
        params: { id: TEST_REC_ID },
        query: { arn: TEST_ARN },
        headers: { authorization: 'Bearer secret' },
      });
      const res = makeRes();
      await invoke(pair, req, res);
      assert.strictEqual(res._status, 200);
      const { composedUrl } = res._body;
      assert.ok(
        !composedUrl.includes('//api/'),
        `double slash found in composedUrl: ${composedUrl}`,
      );
    } finally { restoreEnv(); }
  });

  // 6. Falls back to composed.mp4 when no composedSegment / segments
  await test('falls back to composed.mp4 filename when no composedSegment or segments', async () => {
    setEnv('ADMIN_TOKEN', 'secret');
    setEnv('LVS_BROWSER_URL', 'https://lvs.example.com');
    try {
      const pair = composedUrlFactory({
        channelStore: makeChannelStore(),
        recordingManager: makeRecordingManager(TEST_ARN, [RECORD_NO_SEGMENTS]),
      });
      const req = makeReq({
        params: { id: TEST_REC_ID },
        query: { arn: TEST_ARN },
        headers: { authorization: 'Bearer secret' },
      });
      const res = makeRes();
      await invoke(pair, req, res);
      assert.strictEqual(res._status, 200);
      assert.ok(
        res._body.composedUrl.endsWith('/composed.mp4'),
        `expected composedUrl to end with /composed.mp4, got: ${res._body.composedUrl}`,
      );
    } finally { restoreEnv(); }
  });

  // 7. Uses composedSegment.key filename when present
  await test('uses composedSegment.key basename when composedSegment is present', async () => {
    setEnv('ADMIN_TOKEN', 'secret');
    setEnv('LVS_BROWSER_URL', 'https://lvs.example.com');
    try {
      const pair = composedUrlFactory({
        channelStore: makeChannelStore(),
        recordingManager: makeRecordingManager(TEST_ARN, [RECORD_WITH_COMPOSED]),
      });
      const req = makeReq({
        params: { id: TEST_REC_ID },
        query: { arn: TEST_ARN },
        headers: { authorization: 'Bearer secret' },
      });
      const res = makeRes();
      await invoke(pair, req, res);
      assert.strictEqual(res._status, 200);
      // composedSegment.key ends with composed.mp4
      assert.ok(
        res._body.composedUrl.endsWith('/composed.mp4'),
        `composedUrl should use composedSegment filename, got: ${res._body.composedUrl}`,
      );
      // Must NOT use the first segment filename (recording_00001.mp4) when composed is present
      assert.ok(
        !res._body.composedUrl.includes('recording_00001.mp4'),
        'composedUrl must prefer composedSegment.key over segments[0].key',
      );
    } finally { restoreEnv(); }
  });

  // 8. 400 when arn query param is missing
  await test('400 when arn query param is missing', async () => {
    setEnv('ADMIN_TOKEN', 'secret');
    try {
      const pair = composedUrlFactory({ channelStore: makeChannelStore() });
      const req = makeReq({
        params: { id: TEST_REC_ID },
        query: {},   // no arn
        headers: { authorization: 'Bearer secret' },
      });
      const res = makeRes();
      await invoke(pair, req, res);
      assert.strictEqual(res._status, 400, `expected 400, got ${res._status}`);
    } finally { restoreEnv(); }
  });

  // ── summary ────────────────────────────────────────────────────────────────
  console.log(`\n${passed} passing, ${failed} failing`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
