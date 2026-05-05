/**
 * Unit tests for src/api/srt.js — SRT ingest API router.
 *
 * Validates:
 *   1. GET /api/srt/status returns 503 when srtIngestServer unavailable
 *   2. GET /api/srt/status returns 200 + session list when server available
 *   3. GET /api/srt/status omits streamKey from sessions (security)
 *   4. GET /api/srt/status handles getSessions() throwing (500)
 *   5. GET /api/srt/status handles null listener (stopped mode)
 *   6. POST /api/srt/start returns 503 when server unavailable
 *   7. POST /api/srt/start returns 400 when streamKey missing
 *   8. POST /api/srt/start returns 200 when startStream succeeds
 *   9. POST /api/srt/start returns 500 when startStream throws
 *  10. POST /api/srt/start validates JSON body parsing
 *  11. POST /api/srt/start rejects empty streamKey
 *  12. GET /api/srt/status returns activeSessions count correctly
 */

const { describe, it } = require('node:test');
const assert = require('assert');
const express = require('express');
const makeSrtRouter = require('../src/api/srt');

// ── Test helpers ─────────────────────────────────────────────────────────────

function makeApp(deps) {
  const app = express();
  app.use('/api/srt', makeSrtRouter(deps));
  return app;
}

function request(app, method, path, body = null) {
  return new Promise((resolve, reject) => {
    let data = '';
    const req = {
      method,
      url: path,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body,
      on: () => {},
      pipe: () => {}
    };

    const res = {
      statusCode: 200,
      _headers: {},
      _body: null,
      setHeader(k, v) { this._headers[k] = v; },
      status(code) { this.statusCode = code; return this; },
      json(obj) {
        this._body = obj;
        resolve({ statusCode: this.statusCode, body: obj, headers: this._headers });
        return this;
      },
      send(data) {
        this._body = data;
        resolve({ statusCode: this.statusCode, body: data, headers: this._headers });
        return this;
      }
    };

    // Simulate Express request handling
    try {
      app.handle(req, res, (err) => {
        if (err) reject(err);
        else resolve({ statusCode: res.statusCode, body: res._body, headers: res._headers });
      });
    } catch (err) {
      reject(err);
    }
  });
}

function mockSrtIngestServer({ sessions = [], listener = null, throwOnGet = false, throwOnStart = false } = {}) {
  return {
    getSessions() {
      if (throwOnGet) throw new Error('getSessions failed');
      return sessions;
    },
    async startStream(streamKey) {
      if (throwOnStart) throw new Error('startStream failed');
      return { ok: true, streamKey };
    },
    listener
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('SRT API Router', () => {
  describe('GET /api/srt/status', () => {
    it('returns 503 when srtIngestServer is null', async () => {
      const app = makeApp({ srtIngestServer: null });
      const res = await request(app, 'GET', '/api/srt/status');

      assert.strictEqual(res.statusCode, 503);
      assert.strictEqual(res.body.error, 'SRT ingest not available');
      assert.strictEqual(res.body.enabled, false);
    });

    it('returns 503 when srtIngestServer is undefined', async () => {
      const app = makeApp({});
      const res = await request(app, 'GET', '/api/srt/status');

      assert.strictEqual(res.statusCode, 503);
      assert.strictEqual(res.body.enabled, false);
    });

    it('returns 200 with enabled=true and session list when server available', async () => {
      const sessions = [
        { arn: 'arn:aws:ivs:us-west-2:123:channel/abc', participantId: 'p1', startedAt: '2026-05-04T12:00:00Z', streamKey: 'secret' },
        { arn: 'arn:aws:ivs:us-west-2:123:channel/def', participantId: 'p2', startedAt: '2026-05-04T12:05:00Z', streamKey: 'secret2' }
      ];
      const listener = { port: 5004, mode: 'listener' };
      const app = makeApp({ srtIngestServer: mockSrtIngestServer({ sessions, listener }) });

      const res = await request(app, 'GET', '/api/srt/status');

      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.enabled, true);
      assert.strictEqual(res.body.port, 5004);
      assert.strictEqual(res.body.mode, 'listener');
      assert.strictEqual(res.body.activeSessions, 2);
      assert.strictEqual(res.body.sessions.length, 2);
      assert.strictEqual(res.body.sessions[0].arn, 'arn:aws:ivs:us-west-2:123:channel/abc');
      assert.strictEqual(res.body.sessions[0].participantId, 'p1');
    });

    it('omits streamKey from sessions (security check)', async () => {
      const sessions = [
        { arn: 'arn:test', participantId: 'p1', startedAt: '2026-05-04T12:00:00Z', streamKey: 'SHOULD_NOT_APPEAR' }
      ];
      const app = makeApp({ srtIngestServer: mockSrtIngestServer({ sessions, listener: { port: 5004, mode: 'listener' } }) });

      const res = await request(app, 'GET', '/api/srt/status');

      assert.strictEqual(res.body.sessions[0].streamKey, undefined);
      assert.strictEqual(res.body.sessions[0].arn, 'arn:test');
    });

    it('handles getSessions() throwing (500 error)', async () => {
      const app = makeApp({ srtIngestServer: mockSrtIngestServer({ throwOnGet: true }) });
      const res = await request(app, 'GET', '/api/srt/status');

      assert.strictEqual(res.statusCode, 500);
      assert.ok(res.body.error);
      assert.ok(res.body.error.includes('getSessions failed'));
    });

    it('handles null listener (stopped mode)', async () => {
      const sessions = [];
      const app = makeApp({ srtIngestServer: mockSrtIngestServer({ sessions, listener: null }) });

      const res = await request(app, 'GET', '/api/srt/status');

      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.port, null);
      assert.strictEqual(res.body.mode, 'stopped');
    });
  });

  describe('POST /api/srt/start', () => {
    it('returns 503 when srtIngestServer is null', async () => {
      const app = makeApp({ srtIngestServer: null });
      const res = await request(app, 'POST', '/api/srt/start', { streamKey: 'test-key' });

      assert.strictEqual(res.statusCode, 503);
      assert.strictEqual(res.body.error, 'SRT ingest not available');
    });

    it('returns 400 when streamKey missing from body', async () => {
      const app = makeApp({ srtIngestServer: mockSrtIngestServer() });
      const res = await request(app, 'POST', '/api/srt/start', {});

      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(res.body.error, 'streamKey required');
    });

    it('returns 400 when streamKey is empty string', async () => {
      const app = makeApp({ srtIngestServer: mockSrtIngestServer() });
      const res = await request(app, 'POST', '/api/srt/start', { streamKey: '' });

      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(res.body.error, 'streamKey required');
    });

    it('returns 200 + ok:true when startStream succeeds', async () => {
      const app = makeApp({ srtIngestServer: mockSrtIngestServer() });
      const res = await request(app, 'POST', '/api/srt/start', { streamKey: 'valid-key-123' });

      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.ok, true);
      assert.strictEqual(res.body.streamKey, 'valid-key-123');
    });

    it('returns 500 when startStream throws', async () => {
      const app = makeApp({ srtIngestServer: mockSrtIngestServer({ throwOnStart: true }) });
      const res = await request(app, 'POST', '/api/srt/start', { streamKey: 'test-key' });

      assert.strictEqual(res.statusCode, 500);
      assert.ok(res.body.error);
      assert.ok(res.body.error.includes('startStream failed'));
    });

    it('validates body is present (no body → 400)', async () => {
      const app = makeApp({ srtIngestServer: mockSrtIngestServer() });
      const res = await request(app, 'POST', '/api/srt/start', null);

      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(res.body.error, 'streamKey required');
    });
  });
});
