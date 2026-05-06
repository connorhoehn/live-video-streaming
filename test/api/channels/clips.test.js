'use strict';

/**
 * Unit tests for src/api/channels/clips.js handlers (hub#1950)
 *
 * Covers:
 *   createClip  — validation, no-clipManager 503, error codes → 4xx, success 201
 *   listClips   — no-clipManager [], success, 500
 *   getClip     — no-clipManager 503, not-found 404, success, 500
 *   downloadClip — no-clipManager 503, not-found 404, no-localPath 400, no-file 404, success pipe
 *   deleteClip  — no-clipManager 503, ok=false 404, success 204, 500
 */

const { describe, it } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const { createClip, listClips, getClip, downloadClip, deleteClip } =
  require('../../../src/api/channels/clips');

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeRes() {
  const r = { _status: 200, _body: null, _headers: {}, _ended: false };
  r.status = (code) => { r._status = code; return r; };
  r.json = (body) => { r._body = body; return r; };
  r.setHeader = (k, v) => { r._headers[k] = v; };
  r.end = () => { r._ended = true; };
  return r;
}

function makeClipManager({
  createResult = null, createError = null,
  listResult = [], listError = null,
  getResult = null, getError = null,
  deleteResult = true, deleteError = null,
  localPath = null,
} = {}) {
  return {
    createClip: async () => { if (createError) throw createError; return createResult; },
    listClips: async () => { if (listError) throw listError; return listResult; },
    getClip: async () => { if (getError) throw getError; return getResult; },
    deleteClip: async () => { if (deleteError) throw deleteError; return deleteResult; },
    storage: { localPath: localPath ? () => localPath : null },
  };
}

function makeReq({ arn = 'arn%3A1', clipId = 'clip-1', body = {} } = {}) {
  return { params: { arn, clipId }, body };
}

// ── createClip ────────────────────────────────────────────────────────────────

describe('createClip handler', () => {
  it('returns 400 when startTime is missing', async () => {
    const handler = createClip({ clipManager: makeClipManager() });
    const res = makeRes();
    await handler(makeReq({ body: { endTime: 't2' } }), res);
    assert.strictEqual(res._status, 400);
    assert.ok(res._body.error);
  });

  it('returns 400 when endTime is missing', async () => {
    const handler = createClip({ clipManager: makeClipManager() });
    const res = makeRes();
    await handler(makeReq({ body: { startTime: 't1' } }), res);
    assert.strictEqual(res._status, 400);
    assert.ok(res._body.error);
  });

  it('returns 503 when clipManager is absent', async () => {
    const handler = createClip({ clipManager: null });
    const res = makeRes();
    await handler(makeReq({ body: { startTime: 't1', endTime: 't2' } }), res);
    assert.strictEqual(res._status, 503);
  });

  it('returns 404 on CHANNEL_NOT_FOUND error', async () => {
    const err = Object.assign(new Error('not found'), { code: 'CHANNEL_NOT_FOUND' });
    const handler = createClip({ clipManager: makeClipManager({ createError: err }) });
    const res = makeRes();
    await handler(makeReq({ body: { startTime: 't1', endTime: 't2' } }), res);
    assert.strictEqual(res._status, 404);
  });

  it('returns 404 on NO_SEGMENTS error', async () => {
    const err = Object.assign(new Error('no segs'), { code: 'NO_SEGMENTS' });
    const handler = createClip({ clipManager: makeClipManager({ createError: err }) });
    const res = makeRes();
    await handler(makeReq({ body: { startTime: 't1', endTime: 't2' } }), res);
    assert.strictEqual(res._status, 404);
  });

  it('returns 400 on INVALID_TIME error', async () => {
    const err = Object.assign(new Error('bad time'), { code: 'INVALID_TIME' });
    const handler = createClip({ clipManager: makeClipManager({ createError: err }) });
    const res = makeRes();
    await handler(makeReq({ body: { startTime: 't1', endTime: 't2' } }), res);
    assert.strictEqual(res._status, 400);
  });

  it('returns 400 on DURATION_TOO_LONG error', async () => {
    const err = Object.assign(new Error('too long'), { code: 'DURATION_TOO_LONG' });
    const handler = createClip({ clipManager: makeClipManager({ createError: err }) });
    const res = makeRes();
    await handler(makeReq({ body: { startTime: 't1', endTime: 't2' } }), res);
    assert.strictEqual(res._status, 400);
  });

  it('returns 201 with clip on success', async () => {
    const clip = { id: 'c1', name: 'highlight' };
    const handler = createClip({ clipManager: makeClipManager({ createResult: clip }) });
    const res = makeRes();
    await handler(makeReq({ body: { startTime: 't1', endTime: 't2', name: 'highlight' } }), res);
    assert.strictEqual(res._status, 201);
    assert.deepStrictEqual(res._body, clip);
  });

  it('returns 500 on unexpected error', async () => {
    const err = new Error('db exploded');
    const handler = createClip({ clipManager: makeClipManager({ createError: err }) });
    const res = makeRes();
    await handler(makeReq({ body: { startTime: 't1', endTime: 't2' } }), res);
    assert.strictEqual(res._status, 500);
    assert.strictEqual(res._body.error, 'db exploded');
  });
});

// ── listClips ─────────────────────────────────────────────────────────────────

describe('listClips handler', () => {
  it('returns empty array when clipManager is absent', async () => {
    const handler = listClips({ clipManager: null });
    const res = makeRes();
    await handler(makeReq(), res);
    assert.deepStrictEqual(res._body, []);
  });

  it('returns clips array on success', async () => {
    const clips = [{ id: 'c1' }, { id: 'c2' }];
    const handler = listClips({ clipManager: makeClipManager({ listResult: clips }) });
    const res = makeRes();
    await handler(makeReq(), res);
    assert.deepStrictEqual(res._body, clips);
  });

  it('returns 500 on list error', async () => {
    const err = new Error('redis gone');
    const handler = listClips({ clipManager: makeClipManager({ listError: err }) });
    const res = makeRes();
    await handler(makeReq(), res);
    assert.strictEqual(res._status, 500);
  });
});

// ── getClip ───────────────────────────────────────────────────────────────────

describe('getClip handler', () => {
  it('returns 503 when clipManager is absent', async () => {
    const handler = getClip({ clipManager: null });
    const res = makeRes();
    await handler(makeReq(), res);
    assert.strictEqual(res._status, 503);
  });

  it('returns 404 when clip not found', async () => {
    const handler = getClip({ clipManager: makeClipManager({ getResult: null }) });
    const res = makeRes();
    await handler(makeReq(), res);
    assert.strictEqual(res._status, 404);
  });

  it('returns clip metadata on success', async () => {
    const clip = { id: 'c1', name: 'highlight', duration: 30 };
    const handler = getClip({ clipManager: makeClipManager({ getResult: clip }) });
    const res = makeRes();
    await handler(makeReq(), res);
    assert.deepStrictEqual(res._body, clip);
  });

  it('returns 500 on get error', async () => {
    const err = new Error('timeout');
    const handler = getClip({ clipManager: makeClipManager({ getError: err }) });
    const res = makeRes();
    await handler(makeReq(), res);
    assert.strictEqual(res._status, 500);
  });
});

// ── downloadClip ──────────────────────────────────────────────────────────────

describe('downloadClip handler', () => {
  it('returns 503 when clipManager is absent', async () => {
    const handler = downloadClip({ clipManager: null });
    const res = makeRes();
    await handler(makeReq(), res);
    assert.strictEqual(res._status, 503);
  });

  it('returns 404 when clip not found', async () => {
    const handler = downloadClip({ clipManager: makeClipManager({ getResult: null }) });
    const res = makeRes();
    await handler(makeReq(), res);
    assert.strictEqual(res._status, 404);
  });

  it('returns 400 when storage has no localPath method', async () => {
    const clip = { id: 'c1', storageKey: 'k.mp4' };
    const handler = downloadClip({ clipManager: makeClipManager({ getResult: clip, localPath: null }) });
    const res = makeRes();
    await handler(makeReq(), res);
    assert.strictEqual(res._status, 400);
    assert.ok(res._body.error.includes('cloud'));
  });

  it('returns 404 when file does not exist on disk', async () => {
    const clip = { id: 'c1', storageKey: 'k.mp4' };
    const origExists = fs.existsSync;
    fs.existsSync = () => false;
    try {
      const handler = downloadClip({ clipManager: makeClipManager({ getResult: clip, localPath: '/tmp/clip.mp4' }) });
      const res = makeRes();
      await handler(makeReq(), res);
      assert.strictEqual(res._status, 404);
    } finally {
      fs.existsSync = origExists;
    }
  });

  it('sets Content-Type header and pipes file to response on success', async () => {
    const clip = { id: 'c1', storageKey: 'k.mp4' };
    const origExists = fs.existsSync;
    const origReadStream = fs.createReadStream;
    let pipeDest = null;
    fs.existsSync = () => true;
    fs.createReadStream = () => ({ pipe: (dest) => { pipeDest = dest; } });
    try {
      const handler = downloadClip({ clipManager: makeClipManager({ getResult: clip, localPath: '/tmp/clip.mp4' }) });
      const res = makeRes();
      await handler(makeReq(), res);
      assert.strictEqual(res._headers['Content-Type'], 'video/mp4');
      assert.ok(pipeDest !== null, 'stream was piped to response');
    } finally {
      fs.existsSync = origExists;
      fs.createReadStream = origReadStream;
    }
  });
});

// ── deleteClip ────────────────────────────────────────────────────────────────

describe('deleteClip handler', () => {
  it('returns 503 when clipManager is absent', async () => {
    const handler = deleteClip({ clipManager: null });
    const res = makeRes();
    await handler(makeReq(), res);
    assert.strictEqual(res._status, 503);
  });

  it('returns 404 when deleteClip returns false', async () => {
    const handler = deleteClip({ clipManager: makeClipManager({ deleteResult: false }) });
    const res = makeRes();
    await handler(makeReq(), res);
    assert.strictEqual(res._status, 404);
  });

  it('responds 204 on successful delete', async () => {
    const handler = deleteClip({ clipManager: makeClipManager({ deleteResult: true }) });
    const res = makeRes();
    await handler(makeReq(), res);
    assert.strictEqual(res._status, 204);
    assert.ok(res._ended, 'end() was called for 204');
  });

  it('returns 500 on delete error', async () => {
    const err = new Error('storage failure');
    const handler = deleteClip({ clipManager: makeClipManager({ deleteError: err }) });
    const res = makeRes();
    await handler(makeReq(), res);
    assert.strictEqual(res._status, 500);
  });
});
