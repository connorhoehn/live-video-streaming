'use strict';
/**
 * Playback restriction policy (src/auth/playbackRestriction.js): validation,
 * origin and edge-country enforcement, storage on the channel through
 * ChannelStore, and enforcement in playbackAuth together with viewer-session
 * revocation.
 *
 * Run: node --test test/auth/playback-restriction.test.js
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  validatePlaybackRestrictionPolicy: validate,
  normalizePlaybackRestrictionPolicy: normalize,
  checkPlaybackRestriction: check,
  restrictionConfig,
} = require('../../src/auth/playbackRestriction');
const playbackAuth = require('../../src/auth/playbackAuth');
const ChannelStore = require('../../src/services/channelStore');

const { generatePlaybackToken } = playbackAuth;
const ARN = 'arn:local:ivs:channel/restricted';
const ENV_KEYS = ['RATE_LIMIT_TRUSTED_HOPS', 'RATE_LIMIT_TRUSTED_PROXIES', 'LVS_PLAYBACK_COUNTRY_HEADER', 'LVS_PLAYBACK_COUNTRY_MISSING'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

function req({ origin, peer = '203.0.113.9', headers = {}, token } = {}) {
  const h = { ...headers };
  if (origin !== undefined) h.origin = origin;
  if (token) h.authorization = `Bearer ${token}`;
  return { params: { arn: encodeURIComponent(ARN) }, query: {}, headers: h, socket: { remoteAddress: peer } };
}

function res() {
  return {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

const channel = (policy, extra = {}) => ({ arn: ARN, type: 'STANDARD', authorized: false, playbackRestrictionPolicy: normalize(policy), ...extra });

describe('validation', () => {
  it('accepts origins, ISO country codes, "*", the strict flag and null', () => {
    assert.equal(validate({ allowedOrigins: ['https://app.example.com', 'http://localhost:5199', '*'], allowedCountries: ['US', 'ca', '*'], enableStrictOriginEnforcement: true }), null);
    assert.equal(validate({}), null);
    assert.equal(validate(null), null);
  });

  it('refuses anything else', () => {
    assert.match(validate([]), /object or null/);
    assert.match(validate({ allowed: [] }), /unknown field/);
    assert.match(validate({ allowedOrigins: 'https://a.com' }), /array/);
    assert.match(validate({ allowedOrigins: ['https://a.com/path'] }), /not an http\(s\) origin/);
    assert.match(validate({ allowedOrigins: ['ftp://a.com'] }), /not an http\(s\) origin/);
    assert.match(validate({ allowedCountries: ['USA'] }), /ISO 3166-1/);
    assert.match(validate({ enableStrictOriginEnforcement: 'yes' }), /boolean/);
    assert.match(validate({ allowedOrigins: Array(101).fill('https://a.com') }), /at most 100/);
  });

  it('normalizes case and duplicates', () => {
    assert.deepEqual(normalize({ allowedOrigins: ['https://App.Example.com', 'https://app.example.com/'], allowedCountries: ['us', 'US'] }), {
      allowedOrigins: ['https://app.example.com'], allowedCountries: ['US'], enableStrictOriginEnforcement: false,
    });
  });
});

describe('origin', () => {
  const ch = channel({ allowedOrigins: ['https://app.example.com'] });

  it('allows a listed origin, refuses another, and allows a request with no Origin', () => {
    assert.equal(check(req({ origin: 'https://app.example.com' }), ch), null);
    assert.equal(check(req({ origin: 'https://APP.example.com' }), ch), null);
    assert.equal(check(req({ origin: 'https://evil.example.com' }), ch).code, 'ORIGIN_NOT_ALLOWED');
    assert.equal(check(req({ origin: 'null' }), ch).code, 'ORIGIN_NOT_ALLOWED');
    assert.equal(check(req({}), ch), null);
  });

  it('strict enforcement refuses a request with no Origin', () => {
    const strict = channel({ allowedOrigins: ['https://app.example.com'], enableStrictOriginEnforcement: true });
    assert.equal(check(req({}), strict).code, 'ORIGIN_REQUIRED');
    assert.equal(check(req({ origin: 'https://app.example.com' }), strict), null);
  });

  it('no policy, an empty list, or "*" restricts nothing', () => {
    assert.equal(check(req({ origin: 'https://x.com' }), { arn: ARN }), null);
    assert.equal(check(req({ origin: 'https://x.com' }), channel({ allowedOrigins: [] })), null);
    assert.equal(check(req({ origin: 'https://x.com' }), channel({ allowedOrigins: ['*'] })), null);
  });
});

describe('country (edge header)', () => {
  const ch = channel({ allowedCountries: ['US', 'CA'] });
  const viaEdge = (country, peer = '10.0.0.5') => req({ peer, headers: country ? { 'cloudfront-viewer-country': country } : {} });

  it('honours the header only from a trusted proxy', () => {
    process.env.RATE_LIMIT_TRUSTED_PROXIES = '10.0.0.0/8';
    assert.equal(check(viaEdge('US'), ch), null);
    assert.equal(check(viaEdge('de'), ch).code, 'COUNTRY_NOT_ALLOWED');
    // The same header straight from a client is ignored: country unknown.
    assert.equal(check(viaEdge('US', '198.51.100.7'), ch).code, 'COUNTRY_UNKNOWN');
  });

  it('with no trusted proxy configured the header is never believed', () => {
    assert.equal(check(viaEdge('US'), ch).code, 'COUNTRY_UNKNOWN');
  });

  it('a missing country fails closed by default and open when configured', () => {
    process.env.RATE_LIMIT_TRUSTED_HOPS = '1';
    assert.equal(check(viaEdge(null), ch).code, 'COUNTRY_UNKNOWN');
    assert.equal(check(viaEdge('not-a-code'), ch).code, 'COUNTRY_UNKNOWN');
    process.env.LVS_PLAYBACK_COUNTRY_MISSING = 'allow';
    assert.equal(check(viaEdge(null), ch), null);
    assert.equal(check(viaEdge('FR'), ch).code, 'COUNTRY_NOT_ALLOWED');
  });

  it('reads a configurable header name', () => {
    process.env.RATE_LIMIT_TRUSTED_HOPS = '1';
    process.env.LVS_PLAYBACK_COUNTRY_HEADER = 'X-Edge-Country';
    assert.equal(restrictionConfig().countryHeader, 'x-edge-country');
    assert.equal(check(req({ peer: '10.0.0.5', headers: { 'x-edge-country': 'CA' } }), ch), null);
    assert.equal(check(viaEdge('CA'), ch).code, 'COUNTRY_UNKNOWN', 'the default header is no longer read');
  });
});

describe('stored on the channel', () => {
  function fakeMesh() {
    const hashes = new Map();
    const h = (k) => { if (!hashes.has(k)) hashes.set(k, {}); return hashes.get(k); };
    const client = {
      async hSet(k, obj) { Object.assign(h(k), obj); return 1; },
      async hGetAll(k) { return { ...(hashes.get(k) || {}) }; },
      async hDel(k, f) { delete h(k)[f]; return 1; },
      async set() { return 'OK'; },
      async sAdd() { return 1; },
    };
    return { connected: true, client };
  }

  it('PATCH-style updates write, read back and clear the policy', async () => {
    const store = new ChannelStore({ redisMesh: fakeMesh() });
    const ch = await store.create({ name: 'policy' });
    assert.equal((await store.get(ch.arn)).playbackRestrictionPolicy, undefined);
    const updated = await store.update(ch.arn, { playbackRestrictionPolicy: { allowedOrigins: ['https://A.com'], allowedCountries: ['us'] } });
    assert.deepEqual(updated.playbackRestrictionPolicy, {
      allowedOrigins: ['https://a.com'], allowedCountries: ['US'], enableStrictOriginEnforcement: false,
    });
    const cleared = await store.update(ch.arn, { playbackRestrictionPolicy: null });
    assert.equal(cleared.playbackRestrictionPolicy, undefined);
  });
});

describe('playbackAuth enforcement', () => {
  const store = (ch) => ({ get: async (arn) => (arn === ARN ? ch : null) });

  it('applies the policy to a public channel before any credential check', async () => {
    const mw = playbackAuth({ channelStore: store(channel({ allowedOrigins: ['https://app.example.com'] })) });
    let r = res(); let called = false;
    await mw(req({ origin: 'https://evil.example.com' }), r, () => { called = true; });
    assert.equal(called, false);
    assert.equal(r.statusCode, 403);
    assert.equal(r.body.code, 'ORIGIN_NOT_ALLOWED');
    r = res(); called = false;
    await mw(req({ origin: 'https://app.example.com' }), r, () => { called = true; });
    assert.equal(called, true);
  });

  it('records the playback token\'s viewer and refuses a revoked session', async () => {
    const revoked = new Set(['u1:0']);
    const viewerRevocations = {
      isRevokedCached: (arn, v) => arn === ARN && revoked.has(`${v.viewerId}:${v.viewerSessionVersion}`),
    };
    const mw = playbackAuth({ channelStore: store({ arn: ARN, type: 'PRIVATE', authorized: true }), viewerRevocations });

    const ok = req({ token: generatePlaybackToken(ARN, { viewerId: 'u1', viewerSessionVersion: 1, viewerSession: 's1' }) });
    let called = false;
    await mw(ok, res(), () => { called = true; });
    assert.equal(called, true);
    assert.deepEqual(ok.playbackViewer, { viewerId: 'u1', viewerSession: 's1', viewerSessionVersion: 1 });

    const r = res(); called = false;
    await mw(req({ token: generatePlaybackToken(ARN, { viewerId: 'u1' }) }), r, () => { called = true; });
    assert.equal(called, false);
    assert.equal(r.statusCode, 403);
    assert.equal(r.body.code, 'VIEWER_SESSION_REVOKED');
  });
});
