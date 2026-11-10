'use strict';
/**
 * Cursor pagination (maxResults / nextToken) on the channel, recording, clip
 * and chat-ban lists, against a throwaway real redis-server.
 *
 * Contract (src/api/channels/pagination.js): no pagination parameter → the
 * bare array as before, capped at 1000 with X-LVS-Truncated and
 * X-LVS-Next-Token headers when cut short; either parameter → an envelope
 * { <resource>: [...], nextToken? }.
 *
 * Before: every list returned everything, the channel list read every
 * channel row, and the ban list made one Redis call per ban.
 *
 * Run: node --test test/api/channels/list-pagination.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createClient } = require('redis');
const { findRedisServer, startRedis } = require('../../helpers/server-process');

const ADMIN = 'list-pagination-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
process.env.RATE_LIMIT_PROFILE = 'internal-test';

const ChannelStore = require('../../../src/services/channelStore');
const chatBans = require('../../../src/api/channels/chatBans');
const apiRouter = require('../../../src/handlers/api/index');

const haveRedis = Boolean(findRedisServer());
const enc = encodeURIComponent;

let redisProc;
let client;
let store;
let server;
let base;
let recordings = [];
let clips = [];

before(async () => {
  if (!haveRedis) return;
  redisProc = await startRedis();
  client = createClient({ url: redisProc.url });
  await client.connect();
  store = new ChannelStore({ redisMesh: { connected: true, client } });
  const app = express();
  app.use('/api', apiRouter({
    channelStore: store,
    redisMesh: { client, connected: false }, // no ownership routing in this rig
    recordingManager: { listRecordings: async () => recordings.slice() },
    clipManager: { listClips: async () => clips.slice() },
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (client) await client.quit().catch(() => {});
  if (redisProc) await redisProc.stop();
});

async function get(path) {
  const res = await fetch(base + path, { headers: { authorization: `Bearer ${ADMIN}` } });
  const body = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  return { status: res.status, body, headers: res.headers };
}

async function walk(pathBase, resource, maxResults, onPage) {
  const seen = [];
  let token = null;
  for (let n = 0; n < 1000; n++) {
    const q = `maxResults=${maxResults}${token ? `&nextToken=${enc(token)}` : ''}`;
    const { status, body } = await get(`${pathBase}${pathBase.includes('?') ? '&' : '?'}${q}`);
    assert.equal(status, 200, JSON.stringify(body));
    assert.ok(Array.isArray(body[resource]));
    assert.ok(body[resource].length <= maxResults);
    seen.push(...body[resource]);
    if (onPage) await onPage(n);
    if (!body.nextToken) return seen;
    token = body.nextToken;
  }
  throw new Error('walk did not end');
}

describe('channels', { skip: !haveRedis && 'redis-server not on PATH' }, () => {
  const made = [];

  before(async () => {
    await client.flushDb();
    for (let i = 0; i < 9; i++) made.push((await store.create({ name: `c${i}` })).arn);
  });

  it('no parameters: the bare array, no stream keys', async () => {
    const { status, body, headers } = await get('/api/channels');
    assert.equal(status, 200);
    assert.ok(Array.isArray(body));
    assert.equal(body.length, 9);
    assert.ok(body.every((c) => c.streamKey === undefined));
    assert.equal(headers.get('x-lvs-truncated'), null);
  });

  it('a paginated walk returns every channel exactly once', async () => {
    const seen = await walk('/api/channels', 'channels', 4);
    assert.deepEqual(seen.map((c) => c.arn).sort(), made.slice().sort());
  });

  it('channels created and deleted during a walk do not disturb it', async () => {
    const before = new Set(made);
    let deleted = null;
    let created = null;
    const seen = await walk('/api/channels', 'channels', 2, async (n) => {
      if (n === 0) {
        created = (await store.create({ name: 'mid-walk' })).arn;
        // Whether the walk already passed the deleted channel is not
        // knowable from outside; either outcome is allowed for it.
        deleted = made[made.length - 1];
        await store.delete(deleted);
      }
    });
    const ids = seen.map((c) => c.arn);
    assert.equal(new Set(ids).size, ids.length, 'no duplicates');
    for (const arn of before) if (arn !== deleted) assert.ok(ids.includes(arn), `missing ${arn}`);
    // created: present iff it sorts after the cursor — either is allowed, never twice.
    assert.ok(ids.filter((a) => a === created).length <= 1);
    made.pop();
    made.push(created);
  });

  it('a page reads only its own rows (one HGETALL per channel on the page)', async () => {
    let hGetAlls = 0;
    const counting = new Proxy(client, {
      get(target, prop) {
        if (prop === 'hGetAll') return (...a) => { hGetAlls++; return target.hGetAll(...a); };
        const v = target[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const s = new ChannelStore({ redisMesh: { connected: true, client: counting } });
    const { items, next } = await s.listPage({ maxResults: 3 });
    assert.equal(items.length, 3);
    assert.ok(next);
    assert.equal(hGetAlls, 3);
  });

  it('invalid parameters are 400', async () => {
    assert.equal((await get('/api/channels?maxResults=0')).status, 400);
    assert.equal((await get('/api/channels?maxResults=101')).status, 400);
    assert.equal((await get('/api/channels?maxResults=abc')).status, 400);
    assert.equal((await get('/api/channels?nextToken=garbage')).status, 400);
  });

  it('a token from another list is refused', async () => {
    const foreign = require('../../../src/api/channels/pagination').encodeNextToken('bans', { u: 'x' });
    assert.equal((await get(`/api/channels?nextToken=${enc(foreign)}`)).status, 400);
  });

  it('the bare array is capped at 1000 with a truncation header and a continuation token', async () => {
    await client.flushDb();
    for (let i = 0; i < 1003; i++) await store.create({ name: `bulk${i}` });
    const { body, headers } = await get('/api/channels');
    assert.equal(body.length, 1000);
    assert.equal(headers.get('x-lvs-truncated'), 'true');
    const token = headers.get('x-lvs-next-token');
    assert.ok(token);
    const rest = await get(`/api/channels?nextToken=${enc(token)}`);
    assert.equal(rest.status, 200);
    assert.equal(rest.body.channels.length, 3);
    assert.equal(rest.body.nextToken, undefined);
  });
});

describe('recordings', { skip: !haveRedis && 'redis-server not on PATH' }, () => {
  const ARN = 'arn:local:ivs:channel/rec-pages';
  const rec = (i) => ({ recordingId: `2026-11-09T10-00-${String(i).padStart(2, '0')}-000Z-0000000${i % 10}`, n: i });

  it('no parameters: the bare array in index order', async () => {
    recordings = [rec(1), rec(2), rec(3)];
    const { body } = await get(`/api/channels/${enc(ARN)}/recordings`);
    assert.deepEqual(body.map((r) => r.n), [1, 2, 3]);
  });

  it('pages in index order and includes recordings finished during the walk', async () => {
    recordings = [rec(1), rec(2), rec(3), rec(4), rec(5)];
    const seen = await walk(`/api/channels/${enc(ARN)}/recordings`, 'recordings', 2, (n) => {
      if (n === 0) recordings.push(rec(6));
    });
    assert.deepEqual(seen.map((r) => r.n), [1, 2, 3, 4, 5, 6]);
  });

  it('the cursor recording removed by GC: resumes at the next later recording', async () => {
    recordings = [rec(1), rec(2), rec(3), rec(4)];
    const first = await get(`/api/channels/${enc(ARN)}/recordings?maxResults=2`);
    assert.deepEqual(first.body.recordings.map((r) => r.n), [1, 2]);
    recordings = [rec(3), rec(4)]; // 1 and 2 aged out
    const second = await get(`/api/channels/${enc(ARN)}/recordings?nextToken=${enc(first.body.nextToken)}`);
    assert.deepEqual(second.body.recordings.map((r) => r.n), [3, 4]);
    assert.equal(second.body.nextToken, undefined);
  });
});

describe('clips', { skip: !haveRedis && 'redis-server not on PATH' }, () => {
  const ARN = 'arn:local:ivs:channel/clip-pages';
  const clip = (i) => ({ clipId: `clip-${i}`, createdAt: `2026-11-09T10:00:0${i}.000Z` });

  it('no parameters: the bare array, newest first', async () => {
    clips = [clip(3), clip(2), clip(1)];
    const { body } = await get(`/api/channels/${enc(ARN)}/clips`);
    assert.deepEqual(body.map((c) => c.clipId), ['clip-3', 'clip-2', 'clip-1']);
    assert.ok(body[0].downloadUrl);
  });

  it('pages newest first; a clip deleted mid-walk is skipped, not duplicated', async () => {
    clips = [clip(5), clip(4), clip(3), clip(2), clip(1)];
    const seen = await walk(`/api/channels/${enc(ARN)}/clips`, 'clips', 2, (n) => {
      if (n === 0) clips = clips.filter((c) => c.clipId !== 'clip-3');
    });
    assert.deepEqual(seen.map((c) => c.clipId), ['clip-5', 'clip-4', 'clip-2', 'clip-1']);
  });
});

describe('chat bans', { skip: !haveRedis && 'redis-server not on PATH' }, () => {
  const ARN = 'arn:local:ivs:channel/ban-pages';
  const deps = () => ({ redisMesh: { client } });

  function res() {
    const r = { statusCode: 200, headers: {}, body: undefined };
    r.status = (c) => { r.statusCode = c; return r; };
    r.json = (b) => { r.body = b; return r; };
    r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; };
    r.end = () => r;
    return r;
  }

  before(async () => {
    await client.flushDb();
    for (const u of ['u3', 'u1', 'u5', 'u2', 'u4']) {
      await chatBans.banUser(deps())({ params: { arn: ARN }, body: { userId: u } }, res());
    }
    // An expired timed ban (its sorted-set entry gone, its record past expiry).
    await client.sAdd(`chatbans:${ARN}`, 'u0');
    await client.hSet(`chatban:${ARN}:u0`, { userId: 'u0', reason: '', bannedAt: new Date(0).toISOString(), expiresAt: new Date(1000).toISOString() });
  });

  async function list(query) {
    const r = res();
    await chatBans.listBans(deps())({ params: { arn: ARN }, query }, r);
    return r;
  }

  it('no parameters: the bare array; the expired ban is dropped and removed', async () => {
    const r = await list({});
    assert.ok(Array.isArray(r.body));
    assert.deepEqual(r.body.map((b) => b.userId), ['u1', 'u2', 'u3', 'u4', 'u5']);
    assert.equal(Number(await client.sIsMember(`chatbans:${ARN}`, 'u0')), 0);
    assert.equal(Object.keys(await client.hGetAll(`chatban:${ARN}:u0`)).length, 0);
  });

  it('pages by userId with a MULTI per page', async () => {
    const seen = [];
    let q = { maxResults: '2' };
    for (;;) {
      const r = await list(q);
      assert.equal(r.statusCode, 200);
      seen.push(...r.body.bans.map((b) => b.userId));
      if (!r.body.nextToken) break;
      q = { maxResults: '2', nextToken: r.body.nextToken };
    }
    assert.deepEqual(seen, ['u1', 'u2', 'u3', 'u4', 'u5']);
  });

  it('a ban lifted mid-walk is not returned; a bad token is 400', async () => {
    const first = await list({ maxResults: '2' });
    await chatBans.unbanUser(deps())({ params: { arn: ARN, userId: 'u3' } }, res());
    const second = await list({ maxResults: '2', nextToken: first.body.nextToken });
    assert.deepEqual(second.body.bans.map((b) => b.userId), ['u4', 'u5']);
    assert.equal((await list({ nextToken: 'nope' })).statusCode, 400);
  });
});
