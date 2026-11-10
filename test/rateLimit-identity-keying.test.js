/**
 * Rate-limit buckets keyed on verified identity only
 * (src/middleware/rateLimitProfiles/identity.js + keyStrategies.js):
 *
 *   - a forged token (claims signed with the wrong key) gets no bucket of
 *     its own: it is charged to the client address
 *   - a verified stage token gets its own bucket, so honest clients behind
 *     one address do not share
 *   - failed auth is charged to the address bucket, which uses the route's
 *     stricter addressMax
 *   - server credentials (ADMIN / OPS / service token) are exempt
 *   - stream keys verify through channelStore and key per channel
 *   - verified identities are cached; failures are not
 */

'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');
const jwt = require('jsonwebtoken');

const { sign, signChat } = require('../src/auth/participantTokens');
const { generatePlaybackToken } = require('../src/auth/playbackAuth');
const { activeKey } = require('../src/auth/keys');
const { getStrategy } = require('../src/middleware/rateLimitProfiles/keyStrategies');
const { resolveIdentity, _clearIdentityCache } = require('../src/middleware/rateLimitProfiles/identity');
const { createRouteLimiter } = require('../src/middleware/rateLimit');

let seq = 0;
function uniqueAddr() {
  seq += 1;
  return `198.18.${(seq >> 8) & 255}.${seq & 255}`;
}

function mockReq({ addr, arn, token, query } = {}) {
  const r = {
    socket: { remoteAddress: addr || uniqueAddr() },
    headers: {},
    params: arn ? { arn: encodeURIComponent(arn) } : {},
    query: query || {},
  };
  if (token) r.headers.authorization = `Bearer ${token}`;
  return r;
}

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(n) { this.statusCode = n; return this; },
    set(k, v) { this.headers[k] = v; return this; },
    json(b) { this.body = b; return this; },
  };
}

function ctxFor(r, deps = {}) {
  return { address: r.socket.remoteAddress, identity: () => resolveIdentity(r, deps) };
}

async function run(mw, makeReq, n) {
  let passed = 0;
  let last = null;
  for (let i = 0; i < n; i++) {
    const res = mockRes();
    await mw(makeReq(i), res, () => { passed += 1; });
    last = res;
  }
  return { passed, last };
}

function forge(claims) {
  return jwt.sign(claims, 'not-the-server-key');
}

beforeEach(() => _clearIdentityCache());

describe('key strategies never trust unverified claims', () => {
  it('a forged token is keyed on the client address', async () => {
    const arn = 'arn:t:c:forged';
    const r = mockReq({ addr: '203.0.113.50', arn, token: forge({ mid: 'm-forged', arn, role: 'publisher' }) });
    const bucket = await getStrategy('arn+identity')(r, ctxFor(r));
    assert.deepStrictEqual(bucket, { key: `cold:${arn}:203.0.113.50`, kind: 'address' });
  });

  it('forged tokens with a fresh mid per request all share one bucket', async () => {
    const arn = `arn:t:c:spray-${Date.now()}`;
    const addr = uniqueAddr();
    const mw = createRouteLimiter({}, 'whep.create', { trust: {}, redis: null });
    const { passed, last } = await run(mw, (i) => mockReq({ addr, arn, token: forge({ mid: `m-${i}`, arn, role: 'subscriber' }) }), 61);
    assert.strictEqual(passed, 60, 'the 61st forged request is refused');
    assert.strictEqual(last.statusCode, 429);
  });

  it('a forged token does not skip the WHIP cold gate', async () => {
    const r = mockReq({ addr: '203.0.113.51', token: forge({ mid: 'm-x', arn: 'arn:t:c:1', role: 'publisher' }) });
    const bucket = await getStrategy('cold-or-warm')(r, ctxFor(r));
    assert.deepStrictEqual(bucket, { key: 'cold-whip:203.0.113.51', kind: 'address' });
  });

  it('an expired genuine token is charged to the address', async () => {
    const arn = 'arn:t:c:expired';
    const k = activeKey();
    const tok = jwt.sign(
      { arn, role: 'publisher', sub: 'u-exp', mid: 'm-exp', aud: 'stage', iss: 'live-video-streaming', exp: Math.floor(Date.now() / 1000) - 60 },
      k.privateKey, { algorithm: 'RS256', keyid: k.kid },
    );
    const r = mockReq({ addr: '203.0.113.52', arn, token: tok });
    const bucket = await getStrategy('identity')(r, ctxFor(r));
    assert.deepStrictEqual(bucket, { key: 'ip:203.0.113.52', kind: 'address' });
  });
});

describe('verified identities get their own buckets', () => {
  it('a stage token keys on (channel, memberId)', async () => {
    const arn = 'arn:t:c:verified';
    const tok = sign({ arn, role: 'subscriber', userId: 'u-1' });
    const r = mockReq({ arn, token: tok });
    const bucket = await getStrategy('arn+identity')(r, ctxFor(r));
    assert.strictEqual(bucket.kind, 'identity');
    assert.strictEqual(bucket.key, `warm:${arn}:stage:${arn}:${jwt.decode(tok).mid}`);
  });

  it('two verified users behind one address do not share a bucket', async () => {
    const arn = `arn:t:c:nat-${Date.now()}`;
    const addr = uniqueAddr();
    const a = sign({ arn, role: 'subscriber', userId: 'u-a' });
    const b = sign({ arn, role: 'subscriber', userId: 'u-b' });
    const mw = createRouteLimiter({}, 'whep.create', { trust: {}, redis: null });
    const ra = await run(mw, () => mockReq({ addr, arn, token: a }), 60);
    const rb = await run(mw, () => mockReq({ addr, arn, token: b }), 60);
    assert.strictEqual(ra.passed, 60);
    assert.strictEqual(rb.passed, 60);
    const extra = await run(mw, () => mockReq({ addr, arn, token: a }), 1);
    assert.strictEqual(extra.passed, 0, 'user A is still limited to its own 60');
  });

  it('a verified token skips the WHIP cold gate and is limited by the warm gate', async () => {
    const arn = `arn:t:c:warm-${Date.now()}`;
    const tok = sign({ arn, role: 'publisher', userId: 'u-pub' });
    const addr = uniqueAddr();
    const cold = createRouteLimiter({}, 'whip.cold', { trust: {}, redis: null });
    const warm = createRouteLimiter({}, 'whip.warm', { trust: {}, redis: null });
    let passed = 0;
    for (let i = 0; i < 31; i++) {
      const r = mockReq({ addr, arn, token: tok });
      const res = mockRes();
      let afterCold = false;
      await cold(r, res, () => { afterCold = true; });
      assert.ok(afterCold, 'the cold gate never refuses a verified publisher');
      await warm(r, res, () => { passed += 1; });
    }
    assert.strictEqual(passed, 30);
  });

  it('chat and playback tokens verify to their own identities', async () => {
    const arn = 'arn:t:c:kinds';
    const chat = mockReq({ token: signChat({ arn, userId: 'chatter', capabilities: ['SEND_MESSAGE'] }) });
    assert.deepStrictEqual(await resolveIdentity(chat), { kind: 'chat', id: `chat:${arn}:chatter` });
    const pb = mockReq({ token: generatePlaybackToken(arn, { viewerSession: 'vs-1' }) });
    assert.deepStrictEqual(await resolveIdentity(pb), { kind: 'playback', id: `playback:${arn}:vs-1` });
    const pbQuery = mockReq({ query: { token: generatePlaybackToken(arn, { viewerSession: 'vs-2' }) } });
    assert.deepStrictEqual(await resolveIdentity(pbQuery), { kind: 'playback', id: `playback:${arn}:vs-2` });
  });

  it('a stream key verifies through channelStore and keys per channel', async () => {
    const arn = 'arn:t:c:keyed';
    let lookups = 0;
    const channelStore = { async resolveByKey(k) { lookups += 1; return k === 'sk_live_valid' ? { arn } : null; } };
    const good = mockReq({ token: 'sk_live_valid' });
    assert.deepStrictEqual(await resolveIdentity(good, { channelStore }), { kind: 'streamKey', id: `key:${arn}` });
    const bad = mockReq({ token: 'sk_live_guess' });
    assert.deepStrictEqual(await resolveIdentity(bad, { channelStore }), { kind: 'invalid' });
    assert.strictEqual(lookups, 2);
  });

  it('a channelStore error is charged to the address, not admitted', async () => {
    const channelStore = { async resolveByKey() { throw new Error('redis down'); } };
    const r = mockReq({ addr: '203.0.113.53', token: 'sk_live_any' });
    const bucket = await getStrategy('identity')(r, ctxFor(r, { channelStore }));
    assert.deepStrictEqual(bucket, { key: 'ip:203.0.113.53', kind: 'address' });
  });
});

describe('failed auth is charged to the address bucket', () => {
  it('bad tokens and no-token requests from one address drain one addressMax budget', async () => {
    const addr = uniqueAddr();
    const arn = 'arn:t:c:mint';
    const mw = createRouteLimiter({}, 'token.participant', { trust: {}, redis: null });
    // production addressMax for token.participant is 30
    const forged = await run(mw, (i) => mockReq({ addr, arn, token: forge({ sub: `s-${i}`, arn, role: 'publisher' }) }), 20);
    const anon = await run(mw, () => mockReq({ addr, arn }), 11);
    assert.strictEqual(forged.passed, 20);
    assert.strictEqual(anon.passed, 10, 'the 31st address-keyed request is refused');
    assert.strictEqual(anon.last.statusCode, 429);
    assert.ok(Number(anon.last.headers['Retry-After']) >= 1);
  });

  it('a verified caller on the same address keeps its own, larger budget', async () => {
    const addr = uniqueAddr();
    const arn = 'arn:t:c:mint2';
    const mw = createRouteLimiter({}, 'token.participant', { trust: {}, redis: null });
    await run(mw, () => mockReq({ addr, arn, token: 'garbage-token' }), 31);
    const tok = sign({ arn, role: 'publisher', userId: 'u-owner' });
    const ok = await run(mw, () => mockReq({ addr, arn, token: tok }), 40);
    assert.strictEqual(ok.passed, 40);
  });
});

describe('server credentials are exempt', () => {
  it('ADMIN_TOKEN, OPS_TOKEN and LVS_SERVICE_TOKEN skip the gate', async () => {
    const saved = { a: process.env.ADMIN_TOKEN, o: process.env.OPS_TOKEN, s: process.env.LVS_SERVICE_TOKEN };
    process.env.ADMIN_TOKEN = 'admin-secret-for-test';
    process.env.OPS_TOKEN = 'ops-secret-for-test';
    process.env.LVS_SERVICE_TOKEN = 'service-secret-for-test';
    try {
      const mw = createRouteLimiter({}, 'channel.create', { trust: {}, redis: null });
      const addr = uniqueAddr();
      for (const tok of ['admin-secret-for-test', 'ops-secret-for-test', 'service-secret-for-test']) {
        const r = await run(mw, () => mockReq({ addr, token: tok }), 100);
        assert.strictEqual(r.passed, 100, `${tok} is never limited`);
      }
      const wrong = await run(mw, () => mockReq({ addr, token: 'ops-secret-guess' }), 31);
      assert.strictEqual(wrong.passed, 30, 'a wrong secret is limited per address');
    } finally {
      for (const [k, env] of [['a', 'ADMIN_TOKEN'], ['o', 'OPS_TOKEN'], ['s', 'LVS_SERVICE_TOKEN']]) {
        if (saved[k] === undefined) delete process.env[env]; else process.env[env] = saved[k];
      }
    }
  });
});

describe('verification cost', () => {
  it('a verified token is verified once and then served from the cache', async () => {
    const metrics = require('../src/observability/cluster-metrics');
    const original = metrics.incJwtVerified;
    let verifies = 0;
    metrics.incJwtVerified = (...args) => { verifies += 1; if (original) return original(...args); return undefined; };
    try {
      const tok = sign({ arn: 'arn:t:c:cache', role: 'subscriber', userId: 'u-cache' });
      for (let i = 0; i < 5; i++) await resolveIdentity(mockReq({ token: tok }));
      assert.strictEqual(verifies, 1);
      // Failures are not cached: each forged token costs a verify.
      for (let i = 0; i < 3; i++) await resolveIdentity(mockReq({ token: forge({ sub: `x-${i}`, arn: 'a', role: 'publisher' }) }));
      assert.strictEqual(verifies, 4);
    } finally {
      metrics.incJwtVerified = original;
    }
  });

  it('identity is resolved once per request across the WHIP cold and warm gates', async () => {
    const r = mockReq({ token: sign({ arn: 'arn:t:c:memo', role: 'publisher', userId: 'u-m' }) });
    const p1 = resolveIdentity(r);
    const p2 = resolveIdentity(r);
    assert.strictEqual(p1, p2);
  });
});
