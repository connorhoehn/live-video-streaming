'use strict';

/**
 * Fleet-wide signing keyring (src/auth/keyring.js + src/auth/sharedKeySet.js).
 *
 * Each "pod" is a separate createKeyring() instance; pods that share one
 * FakeKeyringRedis behave like SFU replicas sharing one Redis.
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');

const { createKeyring } = require('../../src/auth/keyring');
const { KEYS_HASH, ROTATED_HASH } = require('../../src/auth/sharedKeySet');
const { FakeKeyringRedis } = require('./fake-keyring-redis');

const silentLog = { info() {}, warn() {}, error() {}, debug() {}, child() { return silentLog; } };
const NO_KEY_DIR = path.join(os.tmpdir(), 'lvs-keyring-test-no-such-dir');
const DAY_MS = 24 * 3600 * 1000;

const pods = [];
const tempDirs = [];

function pod({ env = {}, keyDir = NO_KEY_DIR, now } = {}) {
  const ring = createKeyring({ env, keyDir, log: silentLog, now });
  pods.push(ring);
  return ring;
}

function attach(ring, redis, extra = {}) {
  return ring.attachShared({ redis, timer: false, propagationMs: 0, ...extra });
}

function secretDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-keyring-secret-'));
  tempDirs.push(dir);
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  fs.writeFileSync(path.join(dir, 'private.pem'), privateKey);
  fs.writeFileSync(path.join(dir, 'public.pem'), publicKey);
  return dir;
}

function signOn(ring, claims = { arn: 'arn:test:channel/a', role: 'publisher' }) {
  const k = ring.activeKey();
  return jwt.sign(claims, k.privateKey, { algorithm: 'RS256', keyid: k.kid, expiresIn: 3600 });
}

function kidOf(token) {
  return jwt.decode(token, { complete: true }).header.kid;
}

/** Verify the way participantTokens/playbackAuth do: by the token's kid only. */
function verifyOn(ring, token) {
  const kid = kidOf(token);
  const key = ring.allPublicKeys({ kid }).find((k) => k.kid === kid);
  if (!key) {
    const err = new Error(`unknown kid ${kid}`);
    err.code = 'KID_UNKNOWN';
    throw err;
  }
  return jwt.verify(token, key.publicKey, { algorithms: ['RS256'] });
}

async function waitFor(cond, what, timeoutMs = 3000) {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function randomKid() {
  return crypto.randomBytes(8).toString('hex');
}

afterEach(() => {
  while (pods.length) pods.pop().detach();
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe('shared signing keyring', () => {
  it('a token minted on one pod verifies on another pod with its own ephemeral key', async () => {
    const redis = new FakeKeyringRedis();
    const a = pod();
    const b = pod();
    await attach(a, redis);
    await attach(b, redis);
    assert.notStrictEqual(a.activeKey().kid, b.activeKey().kid, 'each pod has its own private key');

    assert.strictEqual(verifyOn(b, signOn(a)).arn, 'arn:test:channel/a');
    // A attached first, so it learns B's key on its next refresh.
    await a.tick();
    assert.strictEqual(verifyOn(a, signOn(b)).role, 'publisher');
  });

  it('pods that never attach cannot verify each other (the pod-local split being fixed)', () => {
    const a = pod();
    const b = pod();
    assert.throws(() => verifyOn(b, signOn(a)), { code: 'KID_UNKNOWN' });
  });

  it('no private key is ever written to Redis', async () => {
    const redis = new FakeKeyringRedis();
    const a = pod();
    await attach(a, redis);
    await a.rotateSigningKeys();
    const everything = JSON.stringify([...redis.hashes.entries()].map(([k, h]) => [k, [...h.entries()]]));
    assert.ok(!/PRIVATE KEY/.test(everything));
    assert.ok(everything.includes(a.activeKey().kid));
  });

  it('rotation on one pod rotates the fleet; old tokens keep verifying, new tokens verify everywhere', async () => {
    const redis = new FakeKeyringRedis();
    const a = pod();
    const b = pod();
    await attach(a, redis, { propagationMs: 20 });
    await attach(b, redis, { propagationMs: 20 });
    const oldFromA = signOn(a);
    const oldFromB = signOn(b);
    const aKid0 = a.activeKey().kid;
    const bKid0 = b.activeKey().kid;

    const result = await a.rotateSigningKeys();
    assert.strictEqual(result.scope, 'fleet');
    assert.strictEqual(result.deprecatedKid, aKid0);
    assert.notStrictEqual(a.activeKey().kid, aKid0);

    // B notices the epoch on its next refresh and rotates its own key.
    await b.tick();
    await waitFor(() => b.activeKey().kid !== bKid0, 'pod B to rotate');
    await a.tick();
    await b.tick();

    const newFromA = signOn(a);
    const newFromB = signOn(b);
    assert.ok(verifyOn(b, newFromA));
    assert.ok(verifyOn(a, newFromB));
    assert.ok(verifyOn(b, oldFromA), 'token signed before the rotation still verifies on the other pod');
    assert.ok(verifyOn(a, oldFromB));
    assert.ok(verifyOn(a, oldFromA));
    assert.strictEqual(redis.hashes.get(ROTATED_HASH).has(aKid0), true, 'old key carries a rotation marker');
  });

  it('a rotating pod keeps signing with the old key until the new one has propagated', async () => {
    const redis = new FakeKeyringRedis();
    const a = pod();
    await attach(a, redis, { propagationMs: 60 });
    const kid0 = a.activeKey().kid;
    const rotation = a.rotateSigningKeys();
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(a.activeKey().kid, kid0, 'still the old key during propagation');
    const published = [...redis.hashes.get(KEYS_HASH).keys()];
    assert.strictEqual(published.length, 2, 'the new public key is already in the shared set');
    await rotation;
    assert.notStrictEqual(a.activeKey().kid, kid0);
  });

  it('an unknown kid is fetched from the shared set and then verifies', async () => {
    const redis = new FakeKeyringRedis();
    const b = pod();
    await attach(b, redis);
    const a = pod();
    await attach(a, redis); // published after B's last reload
    const token = signOn(a);
    assert.throws(() => verifyOn(b, token), { code: 'KID_UNKNOWN' });
    assert.strictEqual(await b.resolveKid(kidOf(token)), true);
    assert.ok(verifyOn(b, token));
    assert.strictEqual(b.stats().unknownKidFetches, 1);
  });

  it('unknown-kid fetches are rate-limited, negative-cached and skip malformed kids', async () => {
    const redis = new FakeKeyringRedis();
    const b = pod();
    await attach(b, redis, { fetchBurst: 3, fetchPerSec: 0.001 });
    const before = redis.count(`HGET ${KEYS_HASH}`);

    const lookups = [];
    for (let i = 0; i < 50; i++) {
      b.allPublicKeys({ kid: randomKid() });
      lookups.push(b.requestKid(randomKid()));
    }
    await Promise.all(lookups);
    const s = b.stats();
    assert.strictEqual(s.unknownKidFetches, 3, 'only the burst reaches Redis');
    assert.strictEqual(s.unknownKidRateLimited, 97);
    assert.strictEqual(redis.count(`HGET ${KEYS_HASH}`) - before, 3);

    // A kid just found missing is answered from the negative cache.
    const c = pod();
    await attach(c, redis);
    const kid = randomKid();
    assert.strictEqual(await c.requestKid(kid), false);
    assert.strictEqual(await c.requestKid(kid), false);
    assert.strictEqual(c.stats().unknownKidFetches, 1);
    assert.strictEqual(c.stats().unknownKidNegativeHits, 1);

    // Garbage that cannot be a kid never touches Redis.
    const n = redis.ops.length;
    assert.strictEqual(await c.requestKid('../../etc/passwd'), false);
    assert.strictEqual(await c.requestKid('x'.repeat(5000)), false);
    assert.strictEqual(redis.ops.length, n);
  });

  it('with Redis down, known keys still verify and nothing blocks', async () => {
    const redis = new FakeKeyringRedis();
    const a = pod();
    const b = pod();
    await attach(a, redis);
    await attach(b, redis, { opTimeoutMs: 50 });
    const token = signOn(a);

    redis.down = true;
    await b.tick();
    assert.ok(verifyOn(b, token), 'last known set keeps verifying');
    assert.strictEqual(await b.requestKid(randomKid()), false);

    redis.down = false;
    redis.hang = true;
    const t0 = Date.now();
    await b.tick();
    assert.ok(Date.now() - t0 < 1000, 'a stalled Redis is cut off by the command timeout');
    assert.ok(verifyOn(b, token));
  });

  it('JWKS on one pod serves the other pod\'s key', async () => {
    const createJwksHandler = require('../../src/api/jwks');
    const redis = new FakeKeyringRedis();
    const a = pod();
    const b = pod();
    await attach(a, redis);
    await attach(b, redis);

    const res = {
      statusCode: 200, headers: {}, body: null,
      status(c) { this.statusCode = c; return this; },
      set(k, v) { this.headers[k] = v; return this; },
      json(o) { this.body = o; return this; },
    };
    createJwksHandler({ keys: b })({}, res);
    assert.strictEqual(res.statusCode, 200);
    const kids = res.body.keys.map((k) => k.kid);
    assert.ok(kids.includes(a.activeKey().kid), 'A\'s key is in B\'s JWKS');
    assert.ok(kids.includes(b.activeKey().kid));
    assert.strictEqual(res.headers['Cache-Control'], 'public, max-age=30');
    for (const k of res.body.keys) assert.strictEqual(k.alg, 'RS256');
  });

  it('a rotated-out key drops out everywhere after its retire-after time and is pruned from Redis', async () => {
    let clock = Date.now();
    const now = () => clock;
    const redis = new FakeKeyringRedis();
    const env = { KEY_GRACE_PERIOD: '60' };
    const a = pod({ env, now });
    const b = pod({ env, now });
    await attach(a, redis);
    await attach(b, redis);
    const kid0 = a.activeKey().kid;
    const bKid0 = b.activeKey().kid;
    const oldToken = signOn(a);

    await a.rotateSigningKeys();
    await b.tick();
    await waitFor(() => b.activeKey().kid !== bKid0, 'pod B to rotate');
    clock += 30_000;
    await b.tick();
    assert.ok(verifyOn(b, oldToken), 'inside the grace window');

    clock += 31_000;
    await b.tick();
    await a.tick();
    assert.throws(() => verifyOn(b, oldToken), { code: 'KID_UNKNOWN' });
    assert.throws(() => verifyOn(a, oldToken), { code: 'KID_UNKNOWN' });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(redis.hashes.get(KEYS_HASH).has(kid0), false, 'retired entry pruned');
    assert.strictEqual(redis.hashes.get(ROTATED_HASH).has(kid0), false);
  });

  it('a dead pod\'s key stays verifiable until its longest-lived token has expired', async () => {
    let clock = Date.now();
    const now = () => clock;
    const redis = new FakeKeyringRedis();
    const a = pod({ now });
    const b = pod({ now });
    await attach(a, redis);
    await attach(b, redis);
    const token = signOn(a);
    const aKid = a.activeKey().kid;
    a.detach(); // pod A dies: no more heartbeats

    clock += 13 * DAY_MS;
    await b.tick();
    assert.ok(b.allPublicKeys().some((k) => k.kid === aKid), 'still there after 13 days (participant tokens live 14)');
    assert.ok(verifyOn(b, token));

    clock += 2 * DAY_MS; // past 14 days + skew + one heartbeat
    await b.tick();
    assert.ok(!b.allPublicKeys().some((k) => k.kid === aKid), 'gone after the longest token lifetime');
  });

  it('a live pod\'s heartbeat keeps its key from retiring and republishes after a Redis flush', async () => {
    let clock = Date.now();
    const now = () => clock;
    const redis = new FakeKeyringRedis();
    const a = pod({ now });
    const b = pod({ now });
    await attach(a, redis, { heartbeatMs: 60_000 });
    await attach(b, redis);
    for (let day = 0; day < 20; day++) {
      clock += DAY_MS;
      await a.tick();
    }
    await b.tick();
    assert.ok(verifyOn(b, signOn(a)), 'a pod alive for 20 days is still verifiable');

    redis.flush();
    await a.tick();
    assert.ok(redis.hashes.get(KEYS_HASH).has(a.activeKey().kid), 'republished after the flush');
  });

  it('a Secret key rotated out fleet-wide is not reused by a pod that boots later', async () => {
    const dir = secretDir();
    const redis = new FakeKeyringRedis();
    const a = pod({ keyDir: dir });
    const b = pod({ keyDir: dir });
    await attach(a, redis);
    await attach(b, redis);
    const secretKid = a.activeKey().kid;
    assert.strictEqual(b.activeKey().kid, secretKid, 'both pods sign with the mounted key');
    const oldToken = signOn(a);

    await a.rotateSigningKeys();
    await b.tick();
    await waitFor(() => b.activeKey().kid !== secretKid, 'B to rotate away from the Secret key');

    const c = pod({ keyDir: dir });
    await attach(c, redis);
    assert.notStrictEqual(c.activeKey().kid, secretKid, 'a late pod does not sign with the rotated-out Secret key');
    assert.ok(verifyOn(c, oldToken), 'but still verifies tokens it signed');
    await a.tick();
    assert.ok(verifyOn(a, signOn(c)));
  });

  it('during a rolling deploy, an old pod (no shared set) verifies a new pod\'s tokens via the mounted Secret', async () => {
    const dir = secretDir();
    const redis = new FakeKeyringRedis();
    const newPod = pod({ keyDir: dir });
    await attach(newPod, redis);
    const oldPod = pod({ keyDir: dir }); // never attaches: the previous release
    assert.ok(verifyOn(oldPod, signOn(newPod)));
    assert.ok(verifyOn(newPod, signOn(oldPod)));
  });

  it('ignores entries without a valid MAC when JWT_KEYSET_MAC_SECRET is set', async () => {
    const redis = new FakeKeyringRedis();
    const a = pod();
    const b = pod();
    await attach(a, redis, { macSecret: 'fleet-secret' });
    await attach(b, redis, { macSecret: 'fleet-secret' });
    assert.ok(verifyOn(b, signOn(a)));

    // Someone with Redis write access adds their own public key.
    const intruder = pod();
    await attach(intruder, redis, { macSecret: 'guessed-wrong' });
    await b.tick();
    assert.throws(() => verifyOn(b, signOn(intruder)), { code: 'KID_UNKNOWN' });
    assert.strictEqual(await b.resolveKid(intruder.activeKey().kid), false);
  });

  it('a 64-character MAC with non-ASCII characters is skipped, not thrown', async () => {
    const { createSharedKeySet } = require('../../src/auth/sharedKeySet');
    const redis = new FakeKeyringRedis();
    const a = pod();
    await attach(a, redis, { macSecret: 'fleet-secret' });
    const { publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const kid = randomKid();
    const now = Date.now();
    // 64 characters, like a hex SHA-256 MAC, but 128 bytes in UTF-8.
    await redis.hSet(KEYS_HASH, kid, JSON.stringify({
      kid, publicKey, createdAt: now, retireAfter: now + DAY_MS, nodeId: '', mac: '\u00e9'.repeat(64),
    }));
    const set = createSharedKeySet({ redis, macSecret: 'fleet-secret' });
    const { entries } = await set.loadAll();
    assert.ok(!entries.has(kid), 'the bad entry is dropped');
    assert.ok(entries.has(a.activeKey().kid), 'the good entries still load');
    assert.strictEqual(await set.getKid(kid), null);
  });

  it('readiness stays false while a generated key is propagating', async () => {
    const redis = new FakeKeyringRedis();
    const a = pod();
    const attaching = a.attachShared({ redis, timer: false, propagationMs: 40 });
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(a.signingKeysReady(), false);
    const status = await attaching;
    assert.strictEqual(status.ready, true);
    assert.strictEqual(status.shared, true);
  });

  describe('production safety', () => {
    const prod = { NODE_ENV: 'production', JWT_KEYSET_MAC_SECRET: 'm'.repeat(64) };

    it('refuses an unauthenticated shared key set in production (OPS-10)', async () => {
      const a = pod({ env: { NODE_ENV: 'production' } });
      await assert.rejects(attach(a, new FakeKeyringRedis()), /JWT_KEYSET_MAC_SECRET is unset/);
    });

    it('refuses to attach with an ephemeral key and no Redis', async () => {
      const a = pod({ env: prod });
      await assert.rejects(a.attachShared({ redis: null }), /could not be verified by any other pod/);
    });

    it('allows a mounted Secret without Redis but refuses pod-local rotation', async () => {
      const a = pod({ env: prod, keyDir: secretDir() });
      const status = await a.attachShared({ redis: null });
      assert.strictEqual(status.shared, false);
      await assert.rejects(a.rotateSigningKeys(), { code: 'KEYRING_NOT_SHARED' });
    });

    it('refuses rotation when the shared set is unreachable instead of splitting the fleet', async () => {
      const redis = new FakeKeyringRedis();
      const a = pod({ env: prod });
      await attach(a, redis);
      const kid = a.activeKey().kid;
      redis.down = true;
      await assert.rejects(a.rotateSigningKeys(), { code: 'KEYSET_UNAVAILABLE' });
      assert.strictEqual(a.activeKey().kid, kid);
    });

    it('INSECURE_DEV_MODE keeps the development behaviour', async () => {
      const a = pod({ env: { NODE_ENV: 'development', INSECURE_DEV_MODE: 'true' } });
      const status = await a.attachShared({ redis: null });
      assert.strictEqual(status.shared, false);
    });

    it('boots when Redis is down at start-up, not ready until the key is published', async () => {
      const redis = new FakeKeyringRedis();
      redis.down = true;
      const a = pod({ env: prod });
      const status = await attach(a, redis, { propagationMs: 0 });
      assert.strictEqual(status.ready, false);
      redis.down = false;
      await a.tick();
      assert.strictEqual(a.signingKeysReady(), true);
      assert.ok(redis.hashes.get(KEYS_HASH).has(a.activeKey().kid));
    });
  });

  describe('single pod without Redis (development)', () => {
    it('signs, verifies and rotates pod-locally exactly as before', async () => {
      const a = pod();
      const status = await a.attachShared({ redis: null });
      assert.strictEqual(status.shared, false);
      const token = signOn(a);
      assert.ok(verifyOn(a, token));
      const r = await a.rotateSigningKeys();
      assert.strictEqual(r.scope, 'pod');
      assert.ok(verifyOn(a, token), 'pre-rotation token still verifies');
      assert.ok(verifyOn(a, signOn(a)));
      assert.strictEqual(a.allPublicKeys().length, 2);
      assert.strictEqual(a.signingKeysReady(), true);
    });
  });

  describe('retention window', () => {
    it('defaults to the longest token lifetime plus clock skew', () => {
      assert.strictEqual(pod({ env: {} }).retentionSeconds(), 14 * 24 * 3600 + 300);
      assert.strictEqual(pod({ env: { LVS_PARTICIPANT_TOKEN_MAX_TTL_SECONDS: '3600' } }).retentionSeconds(), 24 * 3600 + 300);
    });

    it('KEY_GRACE_PERIOD overrides it; non-positive or garbage values are ignored', () => {
      assert.strictEqual(pod({ env: { KEY_GRACE_PERIOD: '7200' } }).retentionSeconds(), 7200);
      assert.strictEqual(pod({ env: { KEY_GRACE_PERIOD: '60.9' } }).retentionSeconds(), 60);
      assert.strictEqual(pod({ env: { KEY_GRACE_PERIOD: '0' } }).retentionSeconds(), 14 * 24 * 3600 + 300);
      assert.strictEqual(pod({ env: { KEY_GRACE_PERIOD: 'soon' } }).retentionSeconds(), 14 * 24 * 3600 + 300);
    });
  });
});
