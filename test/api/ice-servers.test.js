'use strict';

/**
 * Unit tests for src/api/ice-servers.js — the GET /api/ice-servers payload
 * builder + express handler.
 *
 * Coverage:
 *   1. empty by default (backward-compat — keeps the legacy iceServers:[]
 *      behaviour the SDK fetchIceServers() helper depends on)
 *   2. LVS_TURN_URL + LVS_TURN_STATIC_SECRET → use-auth-secret entry with
 *      base64(HMAC-SHA1) credential, transport=udp + transport=tcp expanded
 *   3. URL that already pins ?transport= is left untouched (no double-expand)
 *   4. credential is deterministic for a fixed (now, userId, secret) triple —
 *      protects the algorithm from accidental drift
 *   5. LVS_TURN_URL without secret → empty servers + structured log.warn
 *   6. legacy TURN_PUBLIC_URL still works when LVS_TURN_URL is unset
 *   7. STUN_PUBLIC_URL is appended in all branches
 *   8. handler reads req.user.id / req.user.sub for the username
 */

const assert = require('assert');
const crypto = require('crypto');
const { buildIceServersPayload, createIceServersHandler } = require('../../src/api/ice-servers');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    if (err.stack) console.error(err.stack);
    failed++;
  }
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
  };
}

(async () => {
  console.log('ice-servers — buildIceServersPayload');

  await test('returns empty iceServers when no env configured', async () => {
    const out = buildIceServersPayload({ env: {} });
    assert.deepStrictEqual(out.iceServers, []);
    assert.strictEqual(out.iceTransportPolicy, 'all');
  });

  await test('honors ICE_TRANSPORT_POLICY=relay', async () => {
    const out = buildIceServersPayload({ env: { ICE_TRANSPORT_POLICY: 'relay' } });
    assert.strictEqual(out.iceTransportPolicy, 'relay');
  });

  await test('LVS_TURN_URL + secret mints use-auth-secret credentials', async () => {
    const env = {
      LVS_TURN_URL: 'turn:local-ivs.test:3478',
      LVS_TURN_STATIC_SECRET: 'topsecret',
      LVS_TURN_TTL_SECONDS: '7200',
    };
    const now = 1_700_000_000_000; // fixed epoch-ms
    const out = buildIceServersPayload({ env, now, userId: 'alice' });
    assert.strictEqual(out.iceServers.length, 1);
    const s = out.iceServers[0];

    const expectedExpiry = Math.floor(now / 1000) + 7200;
    const expectedUsername = `${expectedExpiry}:alice`;
    assert.strictEqual(s.username, expectedUsername);

    const expectedCred = crypto
      .createHmac('sha1', 'topsecret')
      .update(expectedUsername)
      .digest('base64');
    assert.strictEqual(s.credential, expectedCred);

    // Both transports expanded
    assert.deepStrictEqual(s.urls, [
      'turn:local-ivs.test:3478?transport=udp',
      'turn:local-ivs.test:3478?transport=tcp',
    ]);
  });

  await test('URL with explicit ?transport= is not re-expanded', async () => {
    const env = {
      LVS_TURN_URL: 'turn:foo.example:3478?transport=tcp',
      LVS_TURN_STATIC_SECRET: 's',
    };
    const out = buildIceServersPayload({ env, now: 1_700_000_000_000 });
    assert.deepStrictEqual(out.iceServers[0].urls, ['turn:foo.example:3478?transport=tcp']);
  });

  await test('comma-separated LVS_TURN_URL expands each endpoint', async () => {
    const env = {
      LVS_TURN_URL: 'turn:a.example:3478, turn:b.example:3478',
      LVS_TURN_STATIC_SECRET: 's',
    };
    const out = buildIceServersPayload({ env, now: 1_700_000_000_000 });
    assert.deepStrictEqual(out.iceServers[0].urls, [
      'turn:a.example:3478?transport=udp',
      'turn:a.example:3478?transport=tcp',
      'turn:b.example:3478?transport=udp',
      'turn:b.example:3478?transport=tcp',
    ]);
  });

  await test('LVS_TURN_URL without secret → empty + warn', async () => {
    let warned = null;
    const log = { warn: (ctx, msg) => { warned = { ctx, msg }; } };
    const out = buildIceServersPayload({
      env: { LVS_TURN_URL: 'turn:foo.example:3478' },
      log,
    });
    assert.deepStrictEqual(out.iceServers, []);
    assert.ok(warned, 'expected log.warn to fire');
    assert.strictEqual(warned.ctx.turnUrl, 'turn:foo.example:3478');
    assert.ok(/LVS_TURN_STATIC_SECRET/.test(warned.msg));
  });

  await test('legacy TURN_PUBLIC_URL path is preserved when LVS_TURN_URL unset', async () => {
    const env = {
      TURN_PUBLIC_URL: 'turn:legacy.example:3478',
      TURN_PUBLIC_USER: 'u',
      TURN_PUBLIC_PASS: 'p',
    };
    const out = buildIceServersPayload({ env });
    assert.strictEqual(out.iceServers.length, 1);
    assert.strictEqual(out.iceServers[0].urls, 'turn:legacy.example:3478');
    assert.strictEqual(out.iceServers[0].username, 'u');
    assert.strictEqual(out.iceServers[0].credential, 'p');
  });

  await test('STUN_PUBLIC_URL is appended in addition to TURN', async () => {
    const env = {
      LVS_TURN_URL: 'turn:t.example:3478',
      LVS_TURN_STATIC_SECRET: 's',
      STUN_PUBLIC_URL: 'stun:stun.example:3478',
    };
    const out = buildIceServersPayload({ env, now: 1_700_000_000_000 });
    assert.strictEqual(out.iceServers.length, 2);
    assert.strictEqual(out.iceServers[1].urls, 'stun:stun.example:3478');
  });

  await test('STUN_PUBLIC_URL alone returns a STUN entry', async () => {
    const out = buildIceServersPayload({ env: { STUN_PUBLIC_URL: 'stun:stun.example:3478' } });
    assert.deepStrictEqual(out.iceServers, [{ urls: 'stun:stun.example:3478' }]);
  });

  // ── handler ──────────────────────────────────────────────────────────────

  console.log('ice-servers — createIceServersHandler');

  await test('handler returns JSON payload with iceServers + iceTransportPolicy', async () => {
    const handler = createIceServersHandler({});
    const res = makeRes();
    handler({}, res);
    assert.ok(res.body, 'handler did not call res.json');
    assert.ok(Array.isArray(res.body.iceServers));
    assert.strictEqual(typeof res.body.iceTransportPolicy, 'string');
  });

  await test('handler picks userId from req.user.id when present', async () => {
    // Set env BEFORE handler reads it (handler calls buildIceServersPayload
    // which reads process.env at request time).
    const prev = {
      LVS_TURN_URL: process.env.LVS_TURN_URL,
      LVS_TURN_STATIC_SECRET: process.env.LVS_TURN_STATIC_SECRET,
    };
    process.env.LVS_TURN_URL = 'turn:t.example:3478';
    process.env.LVS_TURN_STATIC_SECRET = 'k';
    try {
      const handler = createIceServersHandler({});
      const res = makeRes();
      handler({ user: { id: 'bob-42' } }, res);
      const s = res.body.iceServers[0];
      assert.ok(s.username.endsWith(':bob-42'),
        `expected username to end with :bob-42, got ${s.username}`);
    } finally {
      if (prev.LVS_TURN_URL === undefined) delete process.env.LVS_TURN_URL;
      else process.env.LVS_TURN_URL = prev.LVS_TURN_URL;
      if (prev.LVS_TURN_STATIC_SECRET === undefined) delete process.env.LVS_TURN_STATIC_SECRET;
      else process.env.LVS_TURN_STATIC_SECRET = prev.LVS_TURN_STATIC_SECRET;
    }
  });

  await test('handler falls back to "anon" when req.user is missing', async () => {
    const prev = {
      LVS_TURN_URL: process.env.LVS_TURN_URL,
      LVS_TURN_STATIC_SECRET: process.env.LVS_TURN_STATIC_SECRET,
    };
    process.env.LVS_TURN_URL = 'turn:t.example:3478';
    process.env.LVS_TURN_STATIC_SECRET = 'k';
    try {
      const handler = createIceServersHandler({});
      const res = makeRes();
      handler({}, res);
      const s = res.body.iceServers[0];
      assert.ok(s.username.endsWith(':anon'),
        `expected username to end with :anon, got ${s.username}`);
    } finally {
      if (prev.LVS_TURN_URL === undefined) delete process.env.LVS_TURN_URL;
      else process.env.LVS_TURN_URL = prev.LVS_TURN_URL;
      if (prev.LVS_TURN_STATIC_SECRET === undefined) delete process.env.LVS_TURN_STATIC_SECRET;
      else process.env.LVS_TURN_STATIC_SECRET = prev.LVS_TURN_STATIC_SECRET;
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
