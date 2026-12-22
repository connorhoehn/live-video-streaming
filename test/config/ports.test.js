'use strict';
// RTC range and gossip port derived from PORT (src/config/ports.js).
// Run: node --test test/config/ports.test.js

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { resolveRtcPortRange, resolveClusterPort } = require('../../src/config/ports');

describe('RTC port range', () => {
  it('PORT 3000-3055 keeps the original formula', () => {
    for (let port = 3000; port <= 3055; port++) {
      const offset = (port - 3000) * 1000;
      const { min, max } = resolveRtcPortRange(port, {});
      assert.equal(min, Math.max(10000 + offset, 10000), `min for ${port}`);
      assert.equal(max, Math.min(10000 + offset + 999, 65535), `max for ${port}`);
    }
  });

  it('any other PORT gets a valid range', () => {
    for (const port of [80, 2999, 3056, 8080, 20000, 65535]) {
      assert.deepEqual(resolveRtcPortRange(port, {}), { min: 10000, max: 10999, source: 'fallback' });
    }
  });

  it('the environment overrides it, and a bad value names the variable', () => {
    assert.deepEqual(resolveRtcPortRange(3001, { MEDIASOUP_MIN_PORT: '41000', MEDIASOUP_MAX_PORT: '41999' }),
      { min: 41000, max: 41999, source: 'env' });
    assert.throws(() => resolveRtcPortRange(8080, { MEDIASOUP_MIN_PORT: '41000' }), /MEDIASOUP_MAX_PORT must be set/);
    assert.throws(() => resolveRtcPortRange(8080, { MEDIASOUP_MIN_PORT: '5', MEDIASOUP_MAX_PORT: '2' }), /MEDIASOUP_MIN_PORT/);
    assert.throws(() => resolveRtcPortRange(8080, { MEDIASOUP_MIN_PORT: '1', MEDIASOUP_MAX_PORT: '70000' }), /MEDIASOUP_MAX_PORT=70000/);
  });
});

describe('gossip port', () => {
  it('follows PORT, takes CLUSTER_PORT, and refuses an impossible one', () => {
    assert.equal(resolveClusterPort(3001, 4100, {}), 4101);
    assert.equal(resolveClusterPort(8080, 4100, {}), 9180);
    assert.equal(resolveClusterPort(65000, 4100, { CLUSTER_PORT: '4101' }), 4101);
    assert.throws(() => resolveClusterPort(65000, 4100, {}), /set CLUSTER_PORT/);
  });
});
