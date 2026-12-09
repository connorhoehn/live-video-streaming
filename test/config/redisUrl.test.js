'use strict';
// OPS-10: Redis AUTH / TLS from the environment fold into the one URL every
// Redis consumer takes.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { resolveRedisUrl, redactRedisUrl } = require('../../src/config/redisUrl');

describe('resolveRedisUrl', () => {
  it('returns the URL unchanged without REDIS_PASSWORD / REDIS_USERNAME / REDIS_TLS', () => {
    assert.equal(resolveRedisUrl('redis://redis:6377', {}), 'redis://redis:6377');
  });
  it('adds the password (and user), percent-encoded', () => {
    const url = resolveRedisUrl('redis://redis:6377', { REDIS_PASSWORD: 'p@ss/w:rd', REDIS_USERNAME: 'lvs' });
    const u = new URL(url);
    assert.equal(decodeURIComponent(u.password), 'p@ss/w:rd');
    assert.equal(u.username, 'lvs');
    assert.equal(u.host, 'redis:6377');
  });
  it('keeps credentials already in the URL', () => {
    assert.equal(new URL(resolveRedisUrl('redis://:given@redis:6377', { REDIS_PASSWORD: 'other' })).password, 'given');
  });
  it('REDIS_TLS=true switches to rediss://', () => {
    assert.ok(resolveRedisUrl('redis://redis:6377', { REDIS_TLS: 'true' }).startsWith('rediss://'));
    assert.ok(resolveRedisUrl('redis://redis:6377', { REDIS_TLS: 'false' }).startsWith('redis://'));
  });
  it('node-redis reads the password back', () => {
    const { createClient } = require('redis');
    const c = createClient({ url: resolveRedisUrl('redis://redis:6377', { REDIS_PASSWORD: 'p@ss/w:rd' }) });
    assert.equal(c.options.password, 'p@ss/w:rd');
  });
  it('redactRedisUrl hides the password', () => {
    assert.ok(!redactRedisUrl('redis://:secret@redis:6377').includes('secret'));
  });
});
