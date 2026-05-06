'use strict';
/**
 * Unit tests for src/api/channels/clips.js handlers (hub task #2061).
 * downloadClip is excluded (requires real fs / file paths).
 */

const assert = require('assert');
const { createClip, listClips, getClip, deleteClip } = require('../../../src/api/channels/clips');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeReq({ body = {}, params = {} } = {}) {
  return { headers: {}, body, params };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    _headers: {},
    status(code) { this.statusCode = code; return this; },
    json(obj)   { this.body = obj; return this; },
    end()       { return this; },
    setHeader(k, v) { this._headers[k] = v; },
  };
  return res;
}

function makeClipManager(overrides = {}) {
  return {
    createClip: async () => ({ clipId: 'c1', arn: 'arn:x', startTime: 0, endTime: 10 }),
    listClips:  async () => [],
    getClip:    async () => null,
    deleteClip: async () => true,
    ...overrides,
  };
}

const ARN = 'arn:local:channel/ch-1';
const ENCODED_ARN = encodeURIComponent(ARN);

// ── Simple test runner ────────────────────────────────────────────────────────

let passed = 0; let failed = 0;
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

// ── createClip ────────────────────────────────────────────────────────────────

async function main() {
  console.log('clips.js — createClip');

  await test('400 when startTime is missing', async () => {
    const h = createClip({ clipManager: makeClipManager() });
    const req = makeReq({ body: { endTime: 10 }, params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await h(req, res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.error);
  });

  await test('400 when endTime is missing', async () => {
    const h = createClip({ clipManager: makeClipManager() });
    const req = makeReq({ body: { startTime: 0 }, params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await h(req, res);
    assert.strictEqual(res.statusCode, 400);
  });

  await test('503 when clipManager is not available', async () => {
    const h = createClip({ clipManager: null });
    const req = makeReq({ body: { startTime: 10, endTime: 20 }, params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await h(req, res);
    assert.strictEqual(res.statusCode, 503);
  });

  await test('201 with clip on success', async () => {
    const clip = { clipId: 'c1', arn: ARN };
    const h = createClip({ clipManager: makeClipManager({ createClip: async () => clip }) });
    const req = makeReq({ body: { startTime: 10, endTime: 20 }, params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await h(req, res);
    assert.strictEqual(res.statusCode, 201);
    assert.deepStrictEqual(res.body, clip);
  });

  await test('404 on CHANNEL_NOT_FOUND error', async () => {
    const err = Object.assign(new Error('no channel'), { code: 'CHANNEL_NOT_FOUND' });
    const h = createClip({ clipManager: makeClipManager({ createClip: async () => { throw err; } }) });
    const req = makeReq({ body: { startTime: 10, endTime: 20 }, params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await h(req, res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('404 on NO_SEGMENTS error', async () => {
    const err = Object.assign(new Error('no segs'), { code: 'NO_SEGMENTS' });
    const h = createClip({ clipManager: makeClipManager({ createClip: async () => { throw err; } }) });
    const req = makeReq({ body: { startTime: 10, endTime: 20 }, params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await h(req, res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('400 on INVALID_TIME error', async () => {
    const err = Object.assign(new Error('bad time'), { code: 'INVALID_TIME' });
    const h = createClip({ clipManager: makeClipManager({ createClip: async () => { throw err; } }) });
    const req = makeReq({ body: { startTime: 10, endTime: 20 }, params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await h(req, res);
    assert.strictEqual(res.statusCode, 400);
  });

  await test('400 on DURATION_TOO_LONG error', async () => {
    const err = Object.assign(new Error('too long'), { code: 'DURATION_TOO_LONG' });
    const h = createClip({ clipManager: makeClipManager({ createClip: async () => { throw err; } }) });
    const req = makeReq({ body: { startTime: 10, endTime: 20 }, params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await h(req, res);
    assert.strictEqual(res.statusCode, 400);
  });

  await test('500 on unexpected error', async () => {
    const h = createClip({ clipManager: makeClipManager({ createClip: async () => { throw new Error('boom'); } }) });
    const req = makeReq({ body: { startTime: 10, endTime: 20 }, params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await h(req, res);
    assert.strictEqual(res.statusCode, 500);
  });

  // ── listClips ───────────────────────────────────────────────────────────────

  console.log('clips.js — listClips');

  await test('returns [] when clipManager is null', async () => {
    const h = listClips({ clipManager: null });
    const req = makeReq({ params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await h(req, res);
    assert.deepStrictEqual(res.body, []);
  });

  await test('returns clip list from clipManager', async () => {
    const clips = [{ clipId: 'c1' }, { clipId: 'c2' }];
    const h = listClips({ clipManager: makeClipManager({ listClips: async () => clips }) });
    const req = makeReq({ params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await h(req, res);
    assert.deepStrictEqual(res.body, clips);
  });

  await test('500 on unexpected error', async () => {
    const h = listClips({ clipManager: makeClipManager({ listClips: async () => { throw new Error('db err'); } }) });
    const req = makeReq({ params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await h(req, res);
    assert.strictEqual(res.statusCode, 500);
  });

  // ── getClip ─────────────────────────────────────────────────────────────────

  console.log('clips.js — getClip');

  await test('503 when clipManager is null', async () => {
    const h = getClip({ clipManager: null });
    const req = makeReq({ params: { arn: ENCODED_ARN, clipId: 'c1' } });
    const res = makeRes();
    await h(req, res);
    assert.strictEqual(res.statusCode, 503);
  });

  await test('404 when clip does not exist', async () => {
    const h = getClip({ clipManager: makeClipManager({ getClip: async () => null }) });
    const req = makeReq({ params: { arn: ENCODED_ARN, clipId: 'no-such' } });
    const res = makeRes();
    await h(req, res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('200 with clip object when found', async () => {
    const clip = { clipId: 'c1', arn: ARN };
    const h = getClip({ clipManager: makeClipManager({ getClip: async () => clip }) });
    const req = makeReq({ params: { arn: ENCODED_ARN, clipId: 'c1' } });
    const res = makeRes();
    await h(req, res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body, clip);
  });

  // ── deleteClip ──────────────────────────────────────────────────────────────

  console.log('clips.js — deleteClip');

  await test('503 when clipManager is null', async () => {
    const h = deleteClip({ clipManager: null });
    const req = makeReq({ params: { arn: ENCODED_ARN, clipId: 'c1' } });
    const res = makeRes();
    await h(req, res);
    assert.strictEqual(res.statusCode, 503);
  });

  await test('404 when clipManager.deleteClip returns false', async () => {
    const h = deleteClip({ clipManager: makeClipManager({ deleteClip: async () => false }) });
    const req = makeReq({ params: { arn: ENCODED_ARN, clipId: 'no-such' } });
    const res = makeRes();
    await h(req, res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('204 on successful deletion', async () => {
    const h = deleteClip({ clipManager: makeClipManager({ deleteClip: async () => true }) });
    const req = makeReq({ params: { arn: ENCODED_ARN, clipId: 'c1' } });
    const res = makeRes();
    await h(req, res);
    assert.strictEqual(res.statusCode, 204);
  });

  // ── Summary ─────────────────────────────────────────────────────────────────

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
