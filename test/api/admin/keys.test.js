'use strict';
/**
 * Unit tests for src/api/admin/keys.js — the opsAuth-gated RS256 keypair
 * rotation endpoint operators hit instead of dropping a private-*.pem
 * into /etc/jwt-keys.
 *
 *   POST /api/admin/keys/rotate
 *
 * Validates: opsAuth wiring (missing/wrong bearer, server misconfig
 * posture), happy-path response shape, grace period and scope from the
 * keyring, 409 when the keyring is not shared in production, 503 when the
 * shared key set is unreachable, other failures → 500, deprecatedKid=null
 * pass-through, and the kids array reflecting allPublicKeys() output order.
 * KEY_GRACE_PERIOD parsing is covered in test/auth/shared-keyring.test.js.
 *
 * Key rotation is a write mutation gated by OPS_TOKEN (Wave 7 two-tier auth).
 * When OPS_TOKEN is unset, opsAuth falls back to ADMIN_TOKEN (backward-compat).
 *
 * Mocks src/auth/keys so the endpoint's (rotateSigningKeys,
 * allPublicKeys, retentionSeconds) bindings are replaced per-test via require.cache
 * injection, then re-requires src/api/admin/keys against the stub.
 */

const assert = require('assert');
const express = require('express');
const http = require('http');

const KEYS_MODULE_PATH = require.resolve('../../../src/auth/keys');
const ADMIN_KEYS_MODULE_PATH = require.resolve('../../../src/api/admin/keys');
const OPS_AUTH_MODULE_PATH = require.resolve('../../../src/auth/opsAuth');

// ── Module mocking ────────────────────────────────────────────────────────────

function loadAdminKeysWith({ rotateSigningKeys, allPublicKeys, retentionSeconds = () => 3600 }) {
  require.cache[KEYS_MODULE_PATH] = {
    id: KEYS_MODULE_PATH,
    filename: KEYS_MODULE_PATH,
    loaded: true,
    children: [],
    paths: [],
    exports: { rotateSigningKeys, allPublicKeys, retentionSeconds },
  };
  // Re-require opsAuth so it picks up the current env vars.
  delete require.cache[OPS_AUTH_MODULE_PATH];
  delete require.cache[ADMIN_KEYS_MODULE_PATH];
  return require('../../../src/api/admin/keys');
}

function restoreModuleCache() {
  delete require.cache[KEYS_MODULE_PATH];
  delete require.cache[OPS_AUTH_MODULE_PATH];
  delete require.cache[ADMIN_KEYS_MODULE_PATH];
}

// ── HTTP harness ──────────────────────────────────────────────────────────────

function makeApp(adminKeysFactory) {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/keys', adminKeysFactory());
  return app;
}

function req(app, { method, path, token, body = null }) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const headers = { 'content-type': 'application/json' };
      if (token) headers.authorization = `Bearer ${token}`;
      const payload = body ? JSON.stringify(body) : null;
      headers['content-length'] = payload ? Buffer.byteLength(payload) : 0;
      const r = http.request({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
        let data = '';
        res.on('data', c => { data += c; });
        res.on('end', () => {
          server.close();
          let parsed = null;
          try { parsed = data ? JSON.parse(data) : null; } catch { parsed = data; }
          resolve({ status: res.statusCode, body: parsed });
        });
      });
      r.on('error', reject);
      if (payload) r.write(payload);
      r.end();
    });
  });
}

// ── Stub helpers ─────────────────────────────────────────────────────────────

function happyStubs({
  activeKid = 'kid-new', deprecatedKid = 'kid-old', kids = ['kid-new', 'kid-old'], onRotate,
  scope = 'fleet', retireAfter = null, graceSeconds = 3600,
} = {}) {
  return {
    rotateSigningKeys: async () => {
      if (typeof onRotate === 'function') onRotate();
      return { activeKid, deprecatedKid, scope, retireAfter };
    },
    allPublicKeys: () => kids.map((kid) => ({ kid, publicKey: `pub-${kid}` })),
    retentionSeconds: () => graceSeconds,
  };
}

// ── Test runner ──────────────────────────────────────────────────────────────

let passed = 0; let failed = 0;
async function t(name, fn) {
  try { await fn(); console.log(`  ok - ${name}`); passed++; }
  catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    if (err.stack) console.error(err.stack.split('\n').slice(1, 4).join('\n'));
    failed++;
  }
}

async function main() {
  console.log('admin/keys.js — RS256 keypair rotation endpoint');

  const TOKEN = 'test-admin-secret-keys-rotate';
  const originalAdminToken = process.env.ADMIN_TOKEN;
  const originalGracePeriod = process.env.KEY_GRACE_PERIOD;
  process.env.ADMIN_TOKEN = TOKEN;
  delete process.env.KEY_GRACE_PERIOD;

  try {
    // ── Auth posture ─────────────────────────────────────────────────────────

    await t('POST /rotate with no Authorization header → 401', async () => {
      const factory = loadAdminKeysWith(happyStubs());
      const res = await req(makeApp(factory), { method: 'POST', path: '/api/admin/keys/rotate', body: {} });
      assert.strictEqual(res.status, 401);
      assert.match(res.body.error, /ops token required/);
      restoreModuleCache();
    });

    await t('POST /rotate with wrong bearer → 401', async () => {
      const factory = loadAdminKeysWith(happyStubs());
      const res = await req(makeApp(factory), {
        method: 'POST', path: '/api/admin/keys/rotate', token: 'wrong-token', body: {},
      });
      assert.strictEqual(res.status, 401);
      restoreModuleCache();
    });

    await t('both OPS_TOKEN and ADMIN_TOKEN unset → 500 server-misconfigured (strict posture)', async () => {
      delete process.env.ADMIN_TOKEN;
      delete process.env.OPS_TOKEN;
      const factory = loadAdminKeysWith(happyStubs());
      const res = await req(makeApp(factory), {
        method: 'POST', path: '/api/admin/keys/rotate', token: TOKEN, body: {},
      });
      assert.strictEqual(res.status, 500);
      assert.match(res.body.error, /OPS_TOKEN|misconfigured/);
      process.env.ADMIN_TOKEN = TOKEN;
      restoreModuleCache();
    });

    // ── Happy-path response shape ────────────────────────────────────────────

    await t('valid token → 200 with rotation result', async () => {
      let rotateCalled = 0;
      const factory = loadAdminKeysWith(happyStubs({
        activeKid: 'aaaaaaaaaaaaaaaa', deprecatedKid: 'bbbbbbbbbbbbbbbb',
        kids: ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb'],
        onRotate: () => { rotateCalled++; },
      }));
      const res = await req(makeApp(factory), {
        method: 'POST', path: '/api/admin/keys/rotate', token: TOKEN, body: {},
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(rotateCalled, 1, 'rotateSigningKeys() should be invoked exactly once');
      assert.strictEqual(res.body.activeKid, 'aaaaaaaaaaaaaaaa');
      assert.strictEqual(res.body.deprecatedKid, 'bbbbbbbbbbbbbbbb');
      assert.strictEqual(res.body.gracePeriodSeconds, 3600, 'grace comes from keys.retentionSeconds()');
      assert.deepStrictEqual(res.body.kids, ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb']);
      restoreModuleCache();
    });

    await t('response body only contains kid (not publicKey) from allPublicKeys()', async () => {
      const factory = loadAdminKeysWith(happyStubs({
        kids: ['k1', 'k2', 'k3'],
      }));
      const res = await req(makeApp(factory), {
        method: 'POST', path: '/api/admin/keys/rotate', token: TOKEN, body: {},
      });
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(res.body.kids, ['k1', 'k2', 'k3'],
        'kids must be flat string array — publicKey field stripped by .map(k => k.kid)');
      restoreModuleCache();
    });

    // ── Grace period and rotation scope ──────────────────────────────────────

    await t('gracePeriodSeconds and scope come from the keyring', async () => {
      const factory = loadAdminKeysWith(happyStubs({ graceSeconds: 7200, scope: 'pod' }));
      const res = await req(makeApp(factory), {
        method: 'POST', path: '/api/admin/keys/rotate', token: TOKEN, body: {},
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.gracePeriodSeconds, 7200);
      assert.strictEqual(res.body.scope, 'pod');
      restoreModuleCache();
    });

    await t('fleet rotation reports scope fleet and the old key retire time', async () => {
      const retireAfter = Date.UTC(2030, 0, 1);
      const factory = loadAdminKeysWith(happyStubs({ scope: 'fleet', retireAfter }));
      const res = await req(makeApp(factory), {
        method: 'POST', path: '/api/admin/keys/rotate', token: TOKEN, body: {},
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.scope, 'fleet');
      assert.strictEqual(res.body.retireAfter, new Date(retireAfter).toISOString());
      restoreModuleCache();
    });

    await t('keyring not shared in production → 409 KEYRING_NOT_SHARED', async () => {
      const factory = loadAdminKeysWith({
        ...happyStubs(),
        rotateSigningKeys: async () => {
          const e = new Error('signing keys are pod-local'); e.code = 'KEYRING_NOT_SHARED'; throw e;
        },
      });
      const res = await req(makeApp(factory), {
        method: 'POST', path: '/api/admin/keys/rotate', token: TOKEN, body: {},
      });
      assert.strictEqual(res.status, 409);
      assert.strictEqual(res.body.code, 'KEYRING_NOT_SHARED');
      restoreModuleCache();
    });

    await t('shared key set unreachable → 503 KEYSET_UNAVAILABLE', async () => {
      const factory = loadAdminKeysWith({
        ...happyStubs(),
        rotateSigningKeys: async () => {
          const e = new Error('shared key set unavailable: redis not connected'); e.code = 'KEYSET_UNAVAILABLE'; throw e;
        },
      });
      const res = await req(makeApp(factory), {
        method: 'POST', path: '/api/admin/keys/rotate', token: TOKEN, body: {},
      });
      assert.strictEqual(res.status, 503);
      assert.strictEqual(res.body.code, 'KEYSET_UNAVAILABLE');
      restoreModuleCache();
    });

    // ── rotateSigningKeys error paths ────────────────────────────────────────────────

    await t('rotateSigningKeys() throws → 500 with error body', async () => {
      const factory = loadAdminKeysWith({
        rotateSigningKeys: async () => { throw new Error('keypair-generation-failed'); },
        allPublicKeys: () => [],
      });
      const res = await req(makeApp(factory), {
        method: 'POST', path: '/api/admin/keys/rotate', token: TOKEN, body: {},
      });
      assert.strictEqual(res.status, 500);
      assert.strictEqual(res.body.error, 'keypair-generation-failed');
      restoreModuleCache();
    });

    await t('rotateSigningKeys() throws → catch swallows before allPublicKeys() is touched', async () => {
      let allPubKeysCalled = 0;
      const factory = loadAdminKeysWith({
        rotateSigningKeys: async () => { throw new Error('boom'); },
        allPublicKeys: () => { allPubKeysCalled++; return []; },
      });
      const res = await req(makeApp(factory), {
        method: 'POST', path: '/api/admin/keys/rotate', token: TOKEN, body: {},
      });
      assert.strictEqual(res.status, 500);
      assert.strictEqual(allPubKeysCalled, 0,
        'allPublicKeys() must NOT be called when rotateSigningKeys() throws — guard against double work in the failure path');
      restoreModuleCache();
    });

    // ── Edge cases on the rotation result shape ─────────────────────────────

    await t('deprecatedKid=null (no prior key, first rotation) → 200 with null pass-through', async () => {
      const factory = loadAdminKeysWith(happyStubs({
        activeKid: 'kid-first', deprecatedKid: null, kids: ['kid-first'],
      }));
      const res = await req(makeApp(factory), {
        method: 'POST', path: '/api/admin/keys/rotate', token: TOKEN, body: {},
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.activeKid, 'kid-first');
      assert.strictEqual(res.body.deprecatedKid, null);
      assert.deepStrictEqual(res.body.kids, ['kid-first']);
      restoreModuleCache();
    });

    await t('allPublicKeys() empty → 200 with kids: []', async () => {
      const factory = loadAdminKeysWith({
        rotateSigningKeys: async () => ({ activeKid: 'kx', deprecatedKid: null, scope: 'pod' }),
        allPublicKeys: () => [],
      });
      const res = await req(makeApp(factory), {
        method: 'POST', path: '/api/admin/keys/rotate', token: TOKEN, body: {},
      });
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(res.body.kids, []);
      restoreModuleCache();
    });

    await t('GET /rotate is not registered → 404', async () => {
      const factory = loadAdminKeysWith(happyStubs());
      const res = await req(makeApp(factory), {
        method: 'GET', path: '/api/admin/keys/rotate', token: TOKEN,
      });
      // adminAuth runs first (200 token check passes), then express's router
      // has no GET handler → falls through to default 404.
      assert.strictEqual(res.status, 404);
      restoreModuleCache();
    });

  } finally {
    if (originalAdminToken === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = originalAdminToken;
    if (originalGracePeriod === undefined) delete process.env.KEY_GRACE_PERIOD;
    else process.env.KEY_GRACE_PERIOD = originalGracePeriod;
    restoreModuleCache();
  }

  console.log(`\nadmin/keys.js: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
