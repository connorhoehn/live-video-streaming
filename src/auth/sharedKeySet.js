'use strict';
/**
 * Fleet-wide set of RS256 PUBLIC verification keys, stored in Redis.
 *
 * Every pod keeps its own private signing key in memory (from the mounted
 * `jwt-keys` Secret, or generated at boot). It publishes the matching public
 * key here so every other pod — and /.well-known/jwks.json on any pod — can
 * verify the tokens it mints. No private key is ever written to Redis.
 *
 * Redis layout (no Redis TTLs: a hash field cannot carry its own TTL before
 * Redis 7.4, so expiry is the `retireAfter` timestamp inside each entry and
 * every pod HDELs expired fields when it reloads the set):
 *
 *   lvs:jwks:keys     HASH  kid -> JSON { kid, publicKey, createdAt,
 *                                         retireAfter, nodeId, mac? }
 *                     The signing pod rewrites its active key's entry every
 *                     heartbeat, pushing retireAfter forward, so a dead pod's
 *                     key stays verifiable until its last token has expired.
 *   lvs:jwks:rotated  HASH  kid -> JSON { kid, rotatedAt, retireAfter, mac? }
 *                     Written only by rotation and never by a heartbeat, so a
 *                     pod still heartbeating a shared (Secret) key cannot undo
 *                     another pod's rotation. Its retireAfter overrides the
 *                     entry's.
 *   lvs:jwks:epoch    STRING counter. POST /api/admin/keys/rotate INCRs it;
 *                     every pod that sees it move rotates its own key.
 *   lvs:jwks:version  STRING counter, INCRed on every membership change (new
 *                     key, rotation, prune) so pods reload the hashes only
 *                     when something changed.
 *
 * Entry authentication: anyone who can write to Redis can add a public key
 * and so mint tokens every pod accepts. When JWT_KEYSET_MAC_SECRET is set
 * (the same value on every pod, from a Secret), each entry carries an
 * HMAC-SHA256 over its fields and entries without a valid MAC are ignored,
 * so Redis write access alone is no longer enough.
 */

const crypto = require('crypto');

const KEYS_HASH = 'lvs:jwks:keys';
const ROTATED_HASH = 'lvs:jwks:rotated';
const EPOCH_KEY = 'lvs:jwks:epoch';
const VERSION_KEY = 'lvs:jwks:version';

const KID_PATTERN = /^[0-9a-f]{16}$/;

function kidFor(publicKeyPem) {
  return crypto.createHash('sha256').update(publicKeyPem).digest('hex').slice(0, 16);
}

function unavailable(reason) {
  const err = new Error(`shared key set unavailable: ${reason}`);
  err.code = 'KEYSET_UNAVAILABLE';
  return err;
}

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(unavailable(`${what} timed out after ${ms}ms`)), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

function toInt(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * @param {object} opts
 * @param {object} opts.redis  a node-redis client, or a RedisMeshState
 *   (`{ client, connected }`); resolved on every call so a client created
 *   or reconnected after attach is picked up.
 * @param {string} [opts.macSecret]  shared HMAC secret for entry authentication
 * @param {number} [opts.opTimeoutMs=1000]  per-command timeout. Commands are
 *   never left waiting in node-redis's offline queue.
 */
function createSharedKeySet({ redis, macSecret, opTimeoutMs = 1000 } = {}) {
  if (!redis) throw new Error('createSharedKeySet: redis required');

  function client() {
    if (redis.connected === false) throw unavailable('redis not connected');
    const c = redis.client !== undefined ? redis.client : redis;
    if (!c) throw unavailable('redis client not created');
    if (c.isReady === false) throw unavailable('redis client not ready');
    return c;
  }

  function run(what, fn) {
    let c;
    try { c = client(); } catch (e) { return Promise.reject(e); }
    return withTimeout(fn(c), opTimeoutMs, what);
  }

  function mac(fields) {
    if (!macSecret) return undefined;
    return crypto.createHmac('sha256', macSecret).update(fields.join('\n')).digest('hex');
  }

  function macOk(expected, actual) {
    if (!macSecret) return true;
    if (typeof actual !== 'string') return false;
    // Compare byte lengths: a string of the right length in characters but
    // with non-ASCII characters has more bytes, and timingSafeEqual throws a
    // RangeError on unequal lengths, which would stall the whole load.
    const a = Buffer.from(actual, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(b, a);
  }

  function keyFields(e) {
    return ['key', e.kid, e.publicKey, String(e.createdAt), String(e.retireAfter), String(e.nodeId || '')];
  }

  function rotatedFields(r) {
    return ['rotated', r.kid, String(r.rotatedAt), String(r.retireAfter)];
  }

  /** Parse + authenticate one keys-hash field. Returns null for anything unusable. */
  function parseKey(kid, raw) {
    let e;
    try { e = JSON.parse(raw); } catch (_) { return null; }
    if (!e || e.kid !== kid || typeof e.publicKey !== 'string') return null;
    if (!Number.isFinite(e.createdAt) || !Number.isFinite(e.retireAfter)) return null;
    if (!macOk(mac(keyFields(e)), e.mac)) return null;
    // The kid is derived from the key itself, so an entry cannot claim
    // another key's kid.
    try {
      crypto.createPublicKey(e.publicKey);
    } catch (_) { return null; }
    if (kidFor(e.publicKey) !== kid) return null;
    return { kid, publicKey: e.publicKey, createdAt: e.createdAt, retireAfter: e.retireAfter, nodeId: e.nodeId || null };
  }

  function parseRotated(kid, raw) {
    let r;
    try { r = JSON.parse(raw); } catch (_) { return null; }
    if (!r || r.kid !== kid || !Number.isFinite(r.rotatedAt) || !Number.isFinite(r.retireAfter)) return null;
    if (!macOk(mac(rotatedFields(r)), r.mac)) return null;
    return { kid, rotatedAt: r.rotatedAt, retireAfter: r.retireAfter };
  }

  function merge(entry, rotated) {
    if (!entry) return null;
    if (!rotated) return entry;
    return { ...entry, rotatedAt: rotated.rotatedAt, retireAfter: rotated.retireAfter };
  }

  return {
    KID_PATTERN,

    /** { epoch, version } — two small GETs, used on every refresh tick. */
    async readState() {
      const [epoch, version] = await run('MGET', (c) => c.mGet([EPOCH_KEY, VERSION_KEY]));
      return { epoch: toInt(epoch), version: toInt(version) };
    },

    /**
     * Every authenticated entry, with rotation markers applied.
     * @returns {Promise<{ entries: Map<string, object>, rotated: Map<string, object> }>}
     */
    async loadAll() {
      const [keysRaw, rotatedRaw] = await Promise.all([
        run('HGETALL', (c) => c.hGetAll(KEYS_HASH)),
        run('HGETALL', (c) => c.hGetAll(ROTATED_HASH)),
      ]);
      const rotated = new Map();
      for (const [kid, raw] of Object.entries(rotatedRaw || {})) {
        const r = parseRotated(kid, raw);
        if (r) rotated.set(kid, r);
      }
      const entries = new Map();
      for (const [kid, raw] of Object.entries(keysRaw || {})) {
        const e = merge(parseKey(kid, raw), rotated.get(kid));
        if (e) entries.set(kid, e);
      }
      return { entries, rotated };
    },

    /** One kid (unknown-kid lookup). Null when absent or unauthenticated. */
    async getKid(kid) {
      if (!KID_PATTERN.test(kid)) return null;
      const [raw, rotRaw] = await Promise.all([
        run('HGET', (c) => c.hGet(KEYS_HASH, kid)),
        run('HGET', (c) => c.hGet(ROTATED_HASH, kid)),
      ]);
      if (!raw) return null;
      return merge(parseKey(kid, raw), rotRaw ? parseRotated(kid, rotRaw) : null);
    },

    /**
     * Write (or refresh) a public key entry. `isNew` bumps the version so
     * peers reload; a heartbeat refresh does not.
     */
    async publish({ kid, publicKey, createdAt, retireAfter, nodeId }, { isNew = false } = {}) {
      const e = { kid, publicKey, createdAt, retireAfter, nodeId: nodeId || '' };
      const m = mac(keyFields(e));
      if (m) e.mac = m;
      await run('HSET', (c) => c.hSet(KEYS_HASH, kid, JSON.stringify(e)));
      if (isNew) await run('INCR', (c) => c.incr(VERSION_KEY));
    },

    /** Mark a key rotated out: it verifies until retireAfter, then drops out everywhere. */
    async markRotated({ kid, rotatedAt, retireAfter }) {
      const r = { kid, rotatedAt, retireAfter };
      const m = mac(rotatedFields(r));
      if (m) r.mac = m;
      await run('HSET', (c) => c.hSet(ROTATED_HASH, kid, JSON.stringify(r)));
      await run('INCR', (c) => c.incr(VERSION_KEY));
    },

    /** Ask every pod to rotate. Returns the new epoch. */
    async bumpEpoch() {
      return toInt(await run('INCR', (c) => c.incr(EPOCH_KEY)));
    },

    /** Delete retired kids from both hashes. */
    async prune(kids) {
      if (!kids.length) return;
      await Promise.all([
        run('HDEL', (c) => c.hDel(KEYS_HASH, kids)),
        run('HDEL', (c) => c.hDel(ROTATED_HASH, kids)),
      ]);
      await run('INCR', (c) => c.incr(VERSION_KEY));
    },
  };
}

module.exports = {
  createSharedKeySet,
  kidFor,
  KID_PATTERN,
  KEYS_HASH,
  ROTATED_HASH,
  EPOCH_KEY,
  VERSION_KEY,
};
