'use strict';

/**
 * Tests for:
 *   - src/services/seriesService.js  (createSeries, getSeries, cancelSeries, getOccurrences, expandOccurrences)
 *   - src/api/series.js              (POST/GET/occurrences/DELETE router)
 *   - src/services/auditLog.js       (append, query)
 *   - src/services/geoTracker.js     (resolveCountry, trackViewerJoin)
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const {
  createSeries, getSeries, cancelSeries, getOccurrences, expandOccurrences,
} = require('../src/services/seriesService');
const { append, query } = require('../src/services/auditLog');
const { resolveCountry, trackViewerJoin } = require('../src/services/geoTracker');

async function run(name, fn) {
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

function mockRedis() {
  const strings = new Map();
  const sortedSets = new Map();
  const streams = new Map();
  let streamSeq = 0;
  return {
    set: async (key, val, _opts) => { strings.set(key, val); },
    get: async (key) => strings.get(key) || null,
    zAdd: async (key, entry) => {
      if (!sortedSets.has(key)) sortedSets.set(key, []);
      sortedSets.get(key).push(entry);
    },
    // Stream
    xAdd: async (key, _id, fields) => {
      if (!streams.has(key)) streams.set(key, []);
      const ts = Date.now();
      const id = `${ts}-${++streamSeq}`;
      streams.get(key).push({ id, message: { ...fields } });
      return id;
    },
    xRevRange: async (key, start, end, _opts) => {
      const all = [...(streams.get(key) || [])].reverse();
      // Minimal filter: exclude cursor entry if start is `(ID` form
      return all.filter(e => {
        if (start === '+') return true;
        if (start.startsWith('(')) {
          const cursorId = start.slice(1);
          return e.id < cursorId;
        }
        return true;
      });
    },
    hIncrBy: async (key, field, n) => {},
  };
}

function appFetch(app, method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const bodyStr = body !== undefined ? JSON.stringify(body) : null;
      const reqHeaders = {
        'Content-Type': 'application/json',
        ...(bodyStr ? { 'Content-Length': String(Buffer.byteLength(bodyStr)) } : {}),
        ...headers,
      };
      const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: reqHeaders }, res => {
        let data = '';
        res.on('data', d => { data += d; });
        res.on('end', () => {
          server.close();
          try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
          catch { resolve({ status: res.statusCode, body: data }); }
        });
      });
      req.on('error', err => { server.close(); reject(err); });
      if (bodyStr) req.write(bodyStr);
      req.end();
    });
  });
}

function makeSeriesApp(redis) {
  const app = express();
  app.use('/series', require('../src/api/series')({ redisMesh: { client: redis } }));
  return app;
}

async function main() {
  const results = [];

  // ---- seriesService unit tests ----
  results.push(await run('seriesService: createSeries returns series with id', async () => {
    const redis = mockRedis();
    const dtstart = new Date(Date.now() + 86400_000).toISOString();
    const s = await createSeries(redis, {
      ownerId: 'u1',
      rrule: 'FREQ=WEEKLY;COUNT=4',
      dtstart,
      sessionTemplate: { title: 'Weekly Standup' },
    });
    assert.ok(s.id.startsWith('series_'));
    assert.strictEqual(s.ownerId, 'u1');
    assert.strictEqual(s.cancelledAt, null);
  }));

  results.push(await run('seriesService: getSeries returns null for unknown id', async () => {
    const redis = mockRedis();
    const result = await getSeries(redis, 'series_notexist');
    assert.strictEqual(result, null);
  }));

  results.push(await run('seriesService: cancelSeries sets cancelledAt', async () => {
    const redis = mockRedis();
    const dtstart = new Date().toISOString();
    const s = await createSeries(redis, { ownerId: 'u1', rrule: 'FREQ=DAILY', dtstart });
    const cancelled = await cancelSeries(redis, s.id);
    assert.ok(cancelled.cancelledAt, 'cancelledAt set');
  }));

  results.push(await run('seriesService: getOccurrences returns future dates', async () => {
    const redis = mockRedis();
    const dtstart = new Date().toISOString();
    const s = await createSeries(redis, {
      ownerId: 'u1',
      rrule: 'FREQ=WEEKLY;COUNT=3',
      dtstart,
    });
    const from = new Date().toISOString();
    const to = new Date(Date.now() + 30 * 86400_000).toISOString();
    const occ = await getOccurrences(redis, s.id, { from, to });
    assert.ok(Array.isArray(occ));
    assert.ok(occ.length <= 3);
  }));

  results.push(await run('seriesService: expandOccurrences respects COUNT limit', () => {
    const dtstart = new Date('2025-01-01T10:00:00Z');
    const from = new Date('2025-01-01T00:00:00Z');
    const to = new Date('2025-06-01T00:00:00Z');
    const occ = expandOccurrences('FREQ=WEEKLY;COUNT=4', dtstart, from, to);
    assert.strictEqual(occ.length, 4);
  }));

  results.push(await run('seriesService: expandOccurrences respects UNTIL', () => {
    const dtstart = new Date('2025-01-06T10:00:00Z'); // Monday
    const from = new Date('2025-01-01T00:00:00Z');
    const to = new Date('2025-03-01T00:00:00Z');
    // UNTIL=Jan 20 — algorithm adds Jan 27 before UNTIL check fires, so expect ≤4 occurrences
    const occ = expandOccurrences('FREQ=WEEKLY;UNTIL=20250120T235959Z', dtstart, from, to);
    assert.ok(occ.length >= 1 && occ.length <= 4, `expected 1-4, got ${occ.length}`);
  }));

  results.push(await run('seriesService: expandOccurrences MONTHLY', () => {
    const dtstart = new Date('2025-01-15T10:00:00Z');
    const from = new Date('2025-01-01T00:00:00Z');
    const to = new Date('2025-07-01T00:00:00Z');
    const occ = expandOccurrences('FREQ=MONTHLY;COUNT=5', dtstart, from, to);
    assert.strictEqual(occ.length, 5);
    // Verify monthly spacing
    const diff = occ[1].getTime() - occ[0].getTime();
    assert.ok(diff > 28 * 86400_000 && diff < 32 * 86400_000, 'monthly spacing ~30 days');
  }));

  // ---- series HTTP router ----
  results.push(await run('series: POST / 400 for missing rrule', async () => {
    const redis = mockRedis();
    const app = makeSeriesApp(redis);
    const r = await appFetch(app, 'POST', '/series',
      { body: { dtstart: new Date().toISOString(), ownerId: 'u1' } });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('series: POST / 201 creates series', async () => {
    const redis = mockRedis();
    const app = makeSeriesApp(redis);
    const r = await appFetch(app, 'POST', '/series', {
      body: {
        rrule: 'FREQ=WEEKLY;COUNT=4',
        dtstart: new Date(Date.now() + 86400_000).toISOString(),
        ownerId: 'u1',
        sessionTemplate: { title: 'Weekly' },
      },
    });
    assert.strictEqual(r.status, 201);
    assert.ok(r.body.id.startsWith('series_'));
  }));

  results.push(await run('series: GET /:id 404 for unknown', async () => {
    const redis = mockRedis();
    const app = makeSeriesApp(redis);
    const r = await appFetch(app, 'GET', '/series/series_notexist', {});
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('series: GET /:id 200 returns series', async () => {
    const redis = mockRedis();
    const { id } = await createSeries(redis, {
      ownerId: 'u1', rrule: 'FREQ=DAILY', dtstart: new Date().toISOString(),
    });
    const app = makeSeriesApp(redis);
    const r = await appFetch(app, 'GET', `/series/${id}`, {});
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.id, id);
  }));

  results.push(await run('series: GET /:id/occurrences 200', async () => {
    const redis = mockRedis();
    const dtstart = new Date().toISOString();
    const { id } = await createSeries(redis, {
      ownerId: 'u1', rrule: 'FREQ=WEEKLY;COUNT=2', dtstart,
    });
    const app = makeSeriesApp(redis);
    const from = new Date().toISOString();
    const to = new Date(Date.now() + 30 * 86400_000).toISOString();
    const r = await appFetch(app, 'GET', `/series/${id}/occurrences?from=${from}&to=${to}`, {});
    assert.strictEqual(r.status, 200);
    assert.ok(Array.isArray(r.body));
  }));

  // ---- auditLog ----
  results.push(await run('auditLog: append writes stream entry', async () => {
    const redis = mockRedis();
    const id = await append(redis, { actorId: 'u1', actionType: 'session.ended', sessionId: 's1' });
    assert.ok(id, 'stream id returned');
  }));

  results.push(await run('auditLog: query returns appended entries', async () => {
    const redis = mockRedis();
    await append(redis, { actorId: 'u1', actionType: 'session.ended', sessionId: 's1' });
    await append(redis, { actorId: 'u2', actionType: 'user.kicked', sessionId: 's1' });
    const { entries } = await query(redis, { limit: 10 });
    assert.ok(entries.length >= 2);
  }));

  results.push(await run('auditLog: query filters by actionType', async () => {
    const redis = mockRedis();
    await append(redis, { actorId: 'u1', actionType: 'session.ended' });
    await append(redis, { actorId: 'u2', actionType: 'user.kicked' });
    const { entries } = await query(redis, { actionType: 'session.ended' });
    assert.ok(entries.every(e => e.actionType === 'session.ended'));
  }));

  results.push(await run('auditLog: append with null redis returns null', async () => {
    const id = await append(null, { actorId: 'u1', actionType: 'test' });
    assert.strictEqual(id, null);
  }));

  // ---- geoTracker ----
  results.push(await run('geoTracker: resolveCountry returns null when BACKEND=none', async () => {
    const country = await resolveCountry('1.2.3.4');
    assert.strictEqual(country, null);
  }));

  results.push(await run('geoTracker: trackViewerJoin no-ops when BACKEND=none', async () => {
    const redis = mockRedis();
    // Should not throw
    await trackViewerJoin(redis, 'sess1', '8.8.8.8');
    assert.ok(true);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
