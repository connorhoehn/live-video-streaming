/**
 * Client address used for rate-limit keying
 * (src/middleware/rateLimitProfiles/clientAddress.js):
 *
 *   - with no trust configured, X-Forwarded-For is ignored, so a client
 *     cannot move itself into a fresh bucket by sending one
 *   - with N trusted hops, the Nth address back from the TCP peer is used
 *   - with a trusted proxy list, the walk stops at the first untrusted hop
 *   - hops + list together require both
 *   - invalid settings resolve toward trusting less
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { clientAddress, parseTrust, trustFromEnv } = require('../src/middleware/rateLimitProfiles/clientAddress');
const { createRouteLimiter } = require('../src/middleware/rateLimit');

function req(peer, xff) {
  const r = { socket: { remoteAddress: peer }, headers: {} };
  if (xff !== undefined) r.headers['x-forwarded-for'] = xff;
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

describe('clientAddress with no trust configured', () => {
  const none = parseTrust({});

  it('uses the TCP peer and ignores X-Forwarded-For', () => {
    assert.strictEqual(clientAddress(req('10.1.2.3', '203.0.113.9'), none), '10.1.2.3');
  });

  it('strips the IPv4-mapped IPv6 prefix from the peer', () => {
    assert.strictEqual(clientAddress(req('::ffff:198.51.100.4'), none), '198.51.100.4');
  });

  it('is the default when neither env variable is set', () => {
    assert.strictEqual(trustFromEnv({}).hops, 0);
    assert.strictEqual(trustFromEnv({ RATE_LIMIT_TRUSTED_HOPS: '0' }).hops, 0);
  });

  it('a spoofed X-Forwarded-For does not change the bucket', async () => {
    const mw = createRouteLimiter({}, 'whip.cold', { trust: {}, redis: null });
    const peer = '10.250.0.1';
    let passed = 0;
    for (let i = 0; i < 11; i++) {
      const r = req(peer, `198.18.${i}.${i}`); // a different forged client every time
      r.params = {};
      const res = mockRes();
      await mw(r, res, () => { passed += 1; });
    }
    assert.strictEqual(passed, 10, 'all 11 requests share the peer\'s bucket; the 11th is refused');
  });
});

describe('clientAddress with trusted hops', () => {
  it('one hop: the address the ingress saw (rightmost entry), not what the client wrote', () => {
    const t = parseTrust({ hops: '1' });
    assert.strictEqual(clientAddress(req('10.0.5.5', '6.6.6.6, 203.0.113.7'), t), '203.0.113.7');
  });

  it('two hops: the second entry from the right', () => {
    const t = parseTrust({ hops: 2 });
    assert.strictEqual(clientAddress(req('10.0.5.5', '6.6.6.6, 203.0.113.7, 10.0.9.9'), t), '203.0.113.7');
  });

  it('falls back to the furthest address when the chain is shorter than N', () => {
    const t = parseTrust({ hops: 3 });
    assert.strictEqual(clientAddress(req('10.0.5.5', '203.0.113.7'), t), '203.0.113.7');
    assert.strictEqual(clientAddress(req('10.0.5.5'), t), '10.0.5.5');
  });

  it('accepts repeated X-Forwarded-For headers', () => {
    const t = parseTrust({ hops: 1 });
    const r = req('10.0.5.5');
    r.headers['x-forwarded-for'] = ['6.6.6.6', '203.0.113.8'];
    assert.strictEqual(clientAddress(r, t), '203.0.113.8');
  });

  it('distinct real clients behind one ingress get distinct buckets', async () => {
    const mw = createRouteLimiter({}, 'whip.cold', { trust: { hops: 1 }, redis: null });
    const ingress = '10.251.0.1';
    let passedA = 0;
    let passedB = 0;
    for (let i = 0; i < 10; i++) {
      const a = req(ingress, '203.0.113.21'); a.params = {};
      const b = req(ingress, '203.0.113.22'); b.params = {};
      await mw(a, mockRes(), () => { passedA += 1; });
      await mw(b, mockRes(), () => { passedB += 1; });
    }
    assert.strictEqual(passedA, 10);
    assert.strictEqual(passedB, 10);
  });

  it('a non-numeric hop count trusts nothing', () => {
    assert.strictEqual(parseTrust({ hops: 'two' }).hops, 0);
  });
});

describe('clientAddress with a trusted proxy list', () => {
  it('walks right to left through trusted proxies and stops at the first untrusted hop', () => {
    const t = parseTrust({ proxies: '10.0.0.0/16' });
    // peer (pod) and the ingress are trusted; the client-written entry is never reached
    assert.strictEqual(clientAddress(req('10.0.1.1', '6.6.6.6, 203.0.113.30, 10.0.2.2'), t), '203.0.113.30');
  });

  it('an untrusted peer is the client even when it sends X-Forwarded-For', () => {
    const t = parseTrust({ proxies: '10.0.0.0/16' });
    assert.strictEqual(clientAddress(req('198.51.100.50', '10.0.0.7'), t), '198.51.100.50');
  });

  it('supports single addresses, IPv6 CIDRs and the uniquelocal keyword', () => {
    assert.strictEqual(clientAddress(req('192.0.2.10', '203.0.113.31'), parseTrust({ proxies: '192.0.2.10' })), '203.0.113.31');
    assert.strictEqual(clientAddress(req('fd00::1', '2001:db8::5'), parseTrust({ proxies: 'fc00::/7' })), '2001:db8::5');
    assert.strictEqual(clientAddress(req('172.16.4.4', '203.0.113.32'), parseTrust({ proxies: 'uniquelocal' })), '203.0.113.32');
  });

  it('invalid entries are ignored; an all-invalid list trusts nothing', () => {
    const partial = parseTrust({ proxies: 'not-an-ip, 10.0.0.0/99, 10.0.0.0/8' });
    assert.strictEqual(clientAddress(req('10.3.3.3', '203.0.113.33'), partial), '203.0.113.33');
    const none = parseTrust({ proxies: 'garbage' });
    assert.strictEqual(none.hops, 0);
    assert.strictEqual(clientAddress(req('10.3.3.3', '203.0.113.33'), none), '10.3.3.3');
  });

  it('an unparseable forwarded entry ends the walk at the last trusted hop', () => {
    const t = parseTrust({ proxies: '10.0.0.0/8' });
    assert.strictEqual(clientAddress(req('10.0.1.1', 'unknown'), t), '10.0.1.1');
  });
});

describe('requests relayed by a peer pod (/api/proxy)', () => {
  const interPodHop = require('../src/cluster/interPodHop');
  const t = parseTrust({ hops: '1' });
  const path = '/api/channels/arn%3At%3Ac%3A1/whep';

  function relayed(sigHeaders) {
    // podA (10.0.9.9) relays: XFF = <what the ingress sent>, <ingress pod address podA saw>
    const r = req('10.0.9.9', '6.6.6.6, 203.0.113.45, 10.0.8.8');
    r.method = 'POST';
    r.originalUrl = path;
    for (const [k, v] of Object.entries(sigHeaders)) r.headers[k.toLowerCase()] = v;
    return r;
  }

  it('with a valid hop signature, resolves to the same client as a direct request', () => {
    const saved = process.env.LVS_PICKOFF_SECRET;
    process.env.LVS_PICKOFF_SECRET = 'pickoff-secret-for-test';
    try {
      const sig = interPodHop.signHeaders({ method: 'POST', path, proxied: true, senderNodeId: 'sfu-0' });
      assert.strictEqual(clientAddress(relayed(sig), t), '203.0.113.45');
      assert.strictEqual(clientAddress(req('10.0.8.8', '6.6.6.6, 203.0.113.45'), t), '203.0.113.45');
    } finally {
      if (saved === undefined) delete process.env.LVS_PICKOFF_SECRET; else process.env.LVS_PICKOFF_SECRET = saved;
    }
  });

  it('an unsigned or forged relay marker earns no extra hop', () => {
    const saved = process.env.LVS_PICKOFF_SECRET;
    process.env.LVS_PICKOFF_SECRET = 'pickoff-secret-for-test';
    try {
      assert.strictEqual(clientAddress(relayed({ 'X-Sfu-Proxied': '1' }), t), '10.0.8.8');
      const forged = { 'X-Sfu-Proxied': '1', 'X-Sfu-Hop-Signature': `v1;ts=${Date.now()};node=x;sig=${'0'.repeat(64)}` };
      assert.strictEqual(clientAddress(relayed(forged), t), '10.0.8.8');
    } finally {
      if (saved === undefined) delete process.env.LVS_PICKOFF_SECRET; else process.env.LVS_PICKOFF_SECRET = saved;
    }
  });
});

describe('clientAddress with hops and a proxy list together', () => {
  const t = parseTrust({ hops: '1', proxies: '10.0.0.0/16' });

  it('a direct request through the ingress uses the ingress-observed address', () => {
    assert.strictEqual(clientAddress(req('10.0.8.8', '6.6.6.6, 203.0.113.40'), t), '203.0.113.40');
  });

  it('a peer outside the list (direct to the pod) is the client whatever it sends', () => {
    assert.strictEqual(clientAddress(req('198.51.100.60', '203.0.113.40'), t), '198.51.100.60');
  });

  it('never walks past N hops even through trusted addresses', () => {
    assert.strictEqual(clientAddress(req('10.0.8.8', '6.6.6.6, 10.0.7.7'), t), '10.0.7.7');
  });
});
