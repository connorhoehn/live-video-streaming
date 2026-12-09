'use strict';
/**
 * RS256 signing keyring.
 *
 * Local half (unchanged from the original keys.js): the active signing key
 * comes from the mounted `jwt-keys` Secret (/etc/jwt-keys/private.pem +
 * public.pem, plus any private-*.pem), or is generated in memory at boot.
 *
 * Fleet half (attachShared): each pod publishes its PUBLIC key to a Redis
 * set (src/auth/sharedKeySet.js) and caches every other pod's public key,
 * so a token minted on any pod verifies on every pod and JWKS on any pod
 * lists every valid key. Private keys never leave the process.
 *
 *   - Verification reads the in-memory cache only; it never waits on Redis.
 *     A background tick (JWT_KEYSET_REFRESH_MS, default 5s) reloads the set
 *     when its version counter moves. If Redis is down the last known set
 *     keeps verifying.
 *   - An unknown kid triggers a background fetch of that one kid, deduped,
 *     negative-cached (30s) and rate-limited (token bucket, burst 10,
 *     2/s) so a flood of garbage kids cannot hammer Redis. resolveKid()
 *     lets async callers wait for it.
 *   - A pod signs with a newly generated key only after it has been in the
 *     set for one refresh interval plus a margin (JWT_KEYSET_PROPAGATION_MS),
 *     so peers already know it when its first token arrives. Secret keys
 *     need no wait: every pod has them.
 *   - Rotation (rotateSigningKeys) bumps a fleet epoch; every pod generates a
 *     new key, publishes it, waits, switches, and marks its old key rotated.
 *     Old keys stay verifiable until their last token can have expired.
 *   - A live pod refreshes its key's retireAfter every heartbeat; a dead
 *     pod's key drops out once its last possible token has expired.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { insecureDevMode } = require('../config/insecureDev');
const { parseCapEnv } = require('../config/caps');
const { createSharedKeySet, kidFor, KID_PATTERN } = require('./sharedKeySet');

const CLOCK_SKEW_SECONDS = 300;
const NEGATIVE_CACHE_MAX = 1000;

function readPem(file) {
  return fs.readFileSync(file, 'utf8');
}

function finiteCap(env, name, def) {
  const v = parseCapEnv(name, def, env);
  return Number.isFinite(v) ? v : def;
}

/**
 * The longest a token signed here can live, plus clock skew: the largest of
 * the participant (14 days), playback (24h) and chat (180 min) caps that the
 * mint routes enforce. A key must stay verifiable this long after its last
 * signature.
 */
function tokenRetentionSeconds(env = process.env) {
  return Math.max(
    finiteCap(env, 'LVS_PARTICIPANT_TOKEN_MAX_TTL_SECONDS', 14 * 24 * 3600),
    finiteCap(env, 'LVS_PLAYBACK_TOKEN_MAX_TTL_SECONDS', 24 * 3600),
    finiteCap(env, 'LVS_CHAT_TOKEN_MAX_SESSION_MINUTES', 180) * 60,
  ) + CLOCK_SKEW_SECONDS;
}

function positiveIntEnv(env, name, def) {
  const n = parseInt(env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : def;
}

function generateKeypair(now, source) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { privateKey, publicKey, kid: kidFor(publicKey), createdAt: now, source };
}

function loadFromDisk(keyDir, now) {
  if (!fs.existsSync(keyDir)) return null;
  const entries = fs.readdirSync(keyDir);

  // Active keypair: prefer private.pem + public.pem.
  let activePriv = null;
  let activePub = null;
  if (entries.includes('private.pem') && entries.includes('public.pem')) {
    activePriv = readPem(path.join(keyDir, 'private.pem'));
    activePub = readPem(path.join(keyDir, 'public.pem'));
  }

  // Rotation keys: private-*.pem (each pair is a private key — derive public).
  const rotationPrivs = entries
    .filter((f) => /^private-.+\.pem$/.test(f))
    .map((f) => readPem(path.join(keyDir, f)));

  // If no fixed active pair, take the newest rotation key as active.
  if (!activePriv && rotationPrivs.length > 0) {
    activePriv = rotationPrivs[0];
    activePub = crypto.createPublicKey(activePriv).export({ type: 'spki', format: 'pem' });
  }

  if (!activePriv) return null;

  const allPubs = [{ publicKey: activePub, kid: kidFor(activePub), createdAt: now }];
  for (const priv of rotationPrivs) {
    const pub = crypto.createPublicKey(priv).export({ type: 'spki', format: 'pem' });
    const kid = kidFor(pub);
    if (!allPubs.find((k) => k.kid === kid)) allPubs.push({ publicKey: pub, kid, createdAt: now });
  }

  return {
    activeKey: { privateKey: activePriv, publicKey: activePub, kid: kidFor(activePub), createdAt: now, source: 'secret' },
    allPublicKeys: allPubs,
  };
}

/**
 * @param {object} [opts]
 * @param {object} [opts.env=process.env]
 * @param {string} [opts.keyDir]  default JWT_KEY_DIR or /etc/jwt-keys
 * @param {Function} [opts.now=Date.now]
 * @param {Function} [opts.sleep]  (ms) => Promise
 * @param {object} [opts.log]
 */
function createKeyring(opts = {}) {
  const env = opts.env || process.env;
  const keyDir = opts.keyDir || env.JWT_KEY_DIR || '/etc/jwt-keys';
  const now = opts.now || Date.now;
  const sleep = opts.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = opts.log || require('../log').child({ subsystem: 'auth' });

  let local = null;            // { activeKey, allPublicKeys: [local entries] }
  let warned = false;
  let remote = new Map();      // kid -> entry from the shared set
  let rotatedMarks = new Map(); // kid -> { rotatedAt, retireAfter }
  let shared = null;           // attachment state, null when pod-local

  const negative = new Map();  // kid -> negative-cache expiry
  const inflight = new Map();  // kid -> Promise<boolean>
  const bucket = { tokens: 0, last: 0 };
  const stats = { unknownKidFetches: 0, unknownKidRateLimited: 0, unknownKidNegativeHits: 0 };
  let lastTickWarnAt = 0;

  function isProduction() {
    return env.NODE_ENV === 'production' && !insecureDevMode(env);
  }

  function load(hint) {
    ensureLocal();
    return { activeKey: local.activeKey, allPublicKeys: allPublicKeys(hint) };
  }

  function ensureLocal() {
    if (local) return local;
    const fromDisk = loadFromDisk(keyDir, now());
    if (fromDisk) {
      local = fromDisk;
      log.info({ keyDir, activeKid: local.activeKey.kid, publicKeyCount: local.allPublicKeys.length }, 'RS256 keys loaded');
      return local;
    }
    const k = generateKeypair(now(), 'ephemeral');
    local = { activeKey: k, allPublicKeys: [{ publicKey: k.publicKey, kid: k.kid, createdAt: k.createdAt }] };
    if (!warned) {
      log.warn({ keyDir, kid: k.kid },
        'no keys found, generated ephemeral keypair - other pods verify its tokens only through the shared key set; tokens invalid after restart');
      warned = true;
    }
    return local;
  }

  function activeKey() { return ensureLocal().activeKey; }

  // How long a rotated-out key stays verifiable. KEY_GRACE_PERIOD (seconds)
  // overrides; the default is the longest token lifetime, so every token
  // issued before the rotation keeps verifying until it expires.
  function graceMs() {
    const raw = parseInt(env.KEY_GRACE_PERIOD, 10);
    if (Number.isFinite(raw) && raw > 0) return raw * 1000;
    return tokenRetentionSeconds(env) * 1000;
  }

  function isExpiredDeprecation(k) {
    if (typeof k.deprecatedAt !== 'number') return false;
    return now() - k.deprecatedAt >= graceMs();
  }

  /**
   * Every key a token may currently verify against: this pod's keys (minus
   * expired deprecations and fleet-retired Secret keys) plus every unretired
   * key from the shared set. With `{ kid }` and that kid absent, a background
   * fetch of it is scheduled (see requestKid).
   */
  function allPublicKeys(hint) {
    const l = ensureLocal();
    const t = now();
    const activeKid = l.activeKey.kid;
    const out = l.allPublicKeys.filter((k) => {
      if (isExpiredDeprecation(k)) return false;
      if (k.kid === activeKid) return true;
      const mark = rotatedMarks.get(k.kid);
      return !(mark && mark.retireAfter <= t);
    });
    if (remote.size > 0) {
      const seen = new Set(out.map((k) => k.kid));
      for (const e of remote.values()) {
        if (e.retireAfter > t && !seen.has(e.kid)) {
          out.push(e);
          seen.add(e.kid);
        }
      }
    }
    if (hint && typeof hint.kid === 'string' && !out.some((k) => k.kid === hint.kid)) {
      requestKid(hint.kid);
    }
    return out;
  }

  /** Promote `next` to active; the old active stays verifiable for graceMs(). */
  function switchActive(next) {
    const l = ensureLocal();
    const old = l.activeKey;
    const t = now();
    const carried = l.allPublicKeys
      .filter((k) => k.kid !== old.kid && k.kid !== next.kid)
      .filter((k) => !isExpiredDeprecation(k));
    local = {
      activeKey: next,
      allPublicKeys: [
        { publicKey: next.publicKey, kid: next.kid, createdAt: next.createdAt },
        { publicKey: old.publicKey, kid: old.kid, createdAt: old.createdAt, deprecatedAt: t },
        ...carried,
      ],
    };
    return old;
  }

  /**
   * Pod-local rotation (synchronous): new keypair, promoted at once. Used in
   * development and when the shared set is unreachable outside production.
   * When the shared set is attached the new key and the rotation marker are
   * also published (best effort), but peers may see tokens from the new key
   * before they have it — fleet rotation goes through rotateSigningKeys().
   */
  function rotateKey() {
    const old = activeKey();
    const next = generateKeypair(now(), 'rotated');
    if (next.kid === old.kid) {
      log.warn({ kid: next.kid }, 'rotate produced same kid as active — skipping');
      return { activeKid: old.kid, deprecatedKid: null };
    }
    switchActive(next);
    if (shared) {
      const s = shared;
      const t = now();
      Promise.resolve()
        .then(() => s.set.publish(entryFor(next), { isNew: true }))
        .then(() => s.set.markRotated({ kid: old.kid, rotatedAt: t, retireAfter: t + graceMs() }))
        .then(() => { s.publishedKid = next.kid; s.lastHeartbeatAt = now(); })
        .catch((err) => log.warn({ err: err.message }, 'publishing locally rotated key to the shared set failed'));
    }
    log.info({ oldKid: old.kid, newKid: next.kid }, 'JWT signing key rotated (this pod)');
    return { activeKid: next.kid, deprecatedKid: old.kid };
  }

  // ── Shared key set ──────────────────────────────────────────────────────

  function entryFor(k) {
    return {
      kid: k.kid,
      publicKey: k.publicKey,
      createdAt: k.createdAt,
      // Tokens minted before the next heartbeat expire by this time.
      retireAfter: now() + tokenRetentionSeconds(env) * 1000 + shared.heartbeatMs,
      nodeId: shared.nodeId,
    };
  }

  async function publishOwn({ isNew }) {
    const k = activeKey();
    await shared.set.publish(entryFor(k), { isNew });
    shared.lastHeartbeatAt = now();
    shared.publishedKid = k.kid;
  }

  async function fullReload(version) {
    const { entries, rotated } = await shared.set.loadAll();
    const t = now();
    const ownKid = activeKey().kid;
    const expired = [];
    const live = new Map();
    for (const [kid, e] of entries) {
      if (e.retireAfter <= t && kid !== ownKid) expired.push(kid);
      else live.set(kid, e);
    }
    for (const [kid, r] of rotated) {
      if (!entries.has(kid) && r.retireAfter <= t) expired.push(kid);
    }
    remote = live;
    rotatedMarks = rotated;
    shared.lastVersion = version;
    shared.lastFullAt = t;
    if (expired.length) {
      shared.set.prune(expired).catch((err) => log.warn({ err: err.message }, 'pruning retired keys failed'));
    }
    return entries;
  }

  /** Publish + wait + switch this pod's signing key; mark the old one rotated. */
  async function rotateOwn(reason) {
    const s = shared;
    const old = activeKey();
    const next = generateKeypair(now(), 'rotated');
    await s.set.publish(entryFor(next), { isNew: true });
    const switchAt = now() + s.propagationMs;
    const retireAfter = switchAt + graceMs();
    await s.set.markRotated({ kid: old.kid, rotatedAt: switchAt, retireAfter });
    rotatedMarks.set(old.kid, { kid: old.kid, rotatedAt: switchAt, retireAfter });
    remote.set(next.kid, { kid: next.kid, publicKey: next.publicKey, createdAt: next.createdAt, retireAfter: entryFor(next).retireAfter, nodeId: s.nodeId });
    // Keep signing with the old key until peers have refreshed.
    await sleep(s.propagationMs);
    if (shared !== s) throw new Error('shared key set detached during rotation');
    switchActive(next);
    s.publishedKid = next.kid;
    s.lastHeartbeatAt = now();
    log.info({ oldKid: old.kid, newKid: next.kid, reason, retireAfter: new Date(retireAfter).toISOString() },
      'JWT signing key rotated');
    return { activeKid: next.kid, deprecatedKid: old.kid, retireAfter };
  }

  function startRotation(reason) {
    const s = shared;
    s.rotating = rotateOwn(reason)
      .catch((err) => {
        log.error({ err: err.message, reason }, 'JWT signing key rotation failed — retrying on the next refresh');
        if (reason === 'epoch' && shared === s) s.localEpoch -= 1;
        return null;
      })
      .finally(() => { if (shared === s) s.rotating = null; });
    return s.rotating;
  }

  async function bootstrap() {
    const s = shared;
    const { epoch, version } = await s.set.readState();
    if (s.localEpoch === null) s.localEpoch = epoch;
    await fullReload(version);
    let propagated = false;
    if (rotatedMarks.has(activeKey().kid)) {
      // The fleet already rotated this (Secret) key out: never sign with it.
      log.warn({ kid: activeKey().kid }, 'mounted signing key was rotated out fleet-wide — generating a new key');
      await rotateOwn('rotated-out-at-boot'); // waits for propagation itself
      propagated = true;
    } else {
      await publishOwn({ isNew: true });
    }
    // A Secret key is verifiable on every pod already; a generated one only
    // once peers have refreshed.
    s.readyAt = propagated || activeKey().source === 'secret' ? now() : now() + s.propagationMs;
    log.info({ kid: activeKey().kid, source: activeKey().source }, 'signing key published to the shared key set');
  }

  async function tick() {
    const s = shared;
    if (!s || s.ticking) return;
    s.ticking = true;
    try {
      if (s.publishedKid === null) {
        await bootstrap();
        return;
      }
      const { epoch, version } = await s.set.readState();
      if (epoch < s.localEpoch) s.localEpoch = epoch; // Redis was flushed
      let entries = null;
      if (version !== s.lastVersion || now() - s.lastFullAt >= s.fullReloadMs) {
        entries = await fullReload(version);
      }
      const own = activeKey();
      if (!s.rotating) {
        if (epoch > s.localEpoch) {
          s.localEpoch = epoch;
          startRotation('epoch');
        } else if (rotatedMarks.has(own.kid)) {
          startRotation('active-key-rotated-elsewhere');
        }
      }
      if (entries && !entries.has(own.kid)) await publishOwn({ isNew: true });
      else if (now() - s.lastHeartbeatAt >= s.heartbeatMs) await publishOwn({ isNew: false });
    } catch (err) {
      const t = now();
      if (t - lastTickWarnAt >= 60_000) {
        lastTickWarnAt = t;
        log.warn({ err: err.message }, 'shared key set refresh failed — verifying with the last known keys');
      }
    } finally {
      s.ticking = false;
    }
  }

  /**
   * Join the fleet-wide key set. Call once at boot, after the Redis client
   * exists; resolves once this pod's key is published and (for a generated
   * key) peers have had time to load it. Never rejects because Redis is
   * down — the refresh tick keeps trying and signingKeysReady() stays false.
   *
   * Production (NODE_ENV=production without INSECURE_DEV_MODE) refuses to
   * continue when there is no Redis and the signing key is ephemeral: no
   * other pod could verify its tokens.
   *
   * @param {object} o
   * @param {object|null} o.redis  node-redis client or RedisMeshState
   * @param {string} [o.nodeId]
   */
  async function attachShared(o = {}) {
    const l = ensureLocal();
    if (!o.redis) {
      if (isProduction() && l.activeKey.source !== 'secret') {
        throw new Error('JWT signing keys: no jwt-keys Secret is mounted and no shared key set (Redis) is configured — '
          + 'tokens minted by this pod could not be verified by any other pod. Mount the jwt-keys Secret or provide Redis.');
      }
      log.warn({ activeKid: l.activeKey.kid, source: l.activeKey.source },
        'shared key set not configured — signing keys are pod-local');
      return status();
    }
    if (shared) detach();
    const refreshMs = o.refreshMs || positiveIntEnv(env, 'JWT_KEYSET_REFRESH_MS', 5000);
    const macSecret = o.macSecret !== undefined ? o.macSecret : (env.JWT_KEYSET_MAC_SECRET || undefined);
    if (isProduction() && !macSecret) {
      // The boot check (src/config/keysetMacSecret.js) stops a production
      // server before it gets here; a caller that skipped it is refused too.
      throw new Error('JWT_KEYSET_MAC_SECRET is unset — refusing to trust an unauthenticated shared key set in production');
    }
    shared = {
      set: createSharedKeySet({ redis: o.redis, macSecret, opTimeoutMs: o.opTimeoutMs || 1000 }),
      nodeId: o.nodeId || env.HOSTNAME || os.hostname(),
      refreshMs,
      propagationMs: o.propagationMs != null ? o.propagationMs : positiveIntEnv(env, 'JWT_KEYSET_PROPAGATION_MS', refreshMs + 1000),
      heartbeatMs: o.heartbeatMs || 60_000,
      fullReloadMs: o.fullReloadMs || 5 * 60_000,
      negativeCacheMs: o.negativeCacheMs || 30_000,
      fetchBurst: o.fetchBurst || 10,
      fetchPerSec: o.fetchPerSec || 2,
      localEpoch: null,
      lastVersion: null,
      lastFullAt: 0,
      lastHeartbeatAt: 0,
      publishedKid: null,
      readyAt: Infinity,
      rotating: null,
      ticking: false,
      timer: null,
    };
    bucket.tokens = shared.fetchBurst;
    bucket.last = now();
    const s = shared;
    s.ticking = true;
    try {
      await bootstrap();
    } catch (err) {
      const msg = 'shared key set unreachable at boot — retrying every refresh; this pod is not ready to sign';
      if (isProduction()) log.error({ err: err.message }, msg);
      else log.warn({ err: err.message }, msg);
    } finally {
      s.ticking = false;
    }
    if (o.timer !== false) {
      s.timer = setInterval(() => { tick(); }, refreshMs);
      if (s.timer.unref) s.timer.unref();
    }
    if (o.waitForPropagation !== false && Number.isFinite(s.readyAt) && s.readyAt > now()) {
      await sleep(s.readyAt - now());
    }
    return status();
  }

  function detach() {
    if (!shared) return;
    if (shared.timer) clearInterval(shared.timer);
    shared = null;
    remote = new Map();
    rotatedMarks = new Map();
    inflight.clear();
    negative.clear();
  }

  function takeFetchToken() {
    const t = now();
    bucket.tokens = Math.min(shared.fetchBurst, bucket.tokens + ((t - bucket.last) / 1000) * shared.fetchPerSec);
    bucket.last = t;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  /**
   * Look an unknown kid up in the shared set, in the background. Resolves
   * true when the kid is now known. Never touches Redis for a malformed kid,
   * a kid looked up and missing in the last negativeCacheMs, or when the
   * fetch budget is spent.
   */
  function requestKid(kid) {
    const s = shared;
    if (!s || typeof kid !== 'string' || !KID_PATTERN.test(kid)) return Promise.resolve(false);
    if (remote.has(kid)) return Promise.resolve(true);
    if (inflight.has(kid)) return inflight.get(kid);
    const t = now();
    const negUntil = negative.get(kid);
    if (negUntil !== undefined) {
      if (negUntil > t) { stats.unknownKidNegativeHits += 1; return Promise.resolve(false); }
      negative.delete(kid);
    }
    if (!takeFetchToken()) { stats.unknownKidRateLimited += 1; return Promise.resolve(false); }
    stats.unknownKidFetches += 1;
    const remember = () => {
      if (negative.size >= NEGATIVE_CACHE_MAX) negative.clear();
      negative.set(kid, now() + s.negativeCacheMs);
    };
    const p = s.set.getKid(kid)
      .then((e) => {
        if (shared === s && e && e.retireAfter > now()) {
          remote.set(kid, e);
          return true;
        }
        remember();
        return false;
      })
      .catch(() => { remember(); return false; })
      .finally(() => inflight.delete(kid));
    inflight.set(kid, p);
    return p;
  }

  /** Async: true when `kid` verifies here, fetching it from the shared set if needed. */
  async function resolveKid(kid) {
    if (allPublicKeys().some((k) => k.kid === kid)) return true;
    return requestKid(kid);
  }

  /**
   * Fleet-wide rotation (POST /api/admin/keys/rotate). With the shared set:
   * bump the epoch (every pod rotates within one refresh), rotate this pod,
   * resolve once it signs with the new key. Without it: pod-local rotation
   * outside production; refused in production, where it would split the fleet.
   */
  async function rotateSigningKeys() {
    if (shared) {
      const s = shared;
      if (s.rotating) await s.rotating;
      let epoch;
      try {
        epoch = await s.set.bumpEpoch();
      } catch (err) {
        if (isProduction()) {
          err.code = err.code || 'KEYSET_UNAVAILABLE';
          throw err;
        }
        log.warn({ err: err.message }, 'shared key set unreachable — rotating this pod only (development)');
        return { ...rotateKey(), scope: 'pod', retireAfter: now() + graceMs() };
      }
      s.localEpoch = epoch;
      const run = rotateOwn('admin');
      s.rotating = run.catch(() => null).finally(() => { if (shared === s) s.rotating = null; });
      try {
        const r = await run;
        return { ...r, scope: 'fleet', epoch };
      } catch (err) {
        if (shared === s) s.localEpoch = epoch - 1; // the next tick retries
        err.code = err.code || 'KEYSET_UNAVAILABLE';
        throw err;
      }
    }
    if (isProduction()) {
      const err = new Error('signing keys are pod-local (no shared key set attached) — a rotation here would split the fleet');
      err.code = 'KEYRING_NOT_SHARED';
      throw err;
    }
    return { ...rotateKey(), scope: 'pod', retireAfter: now() + graceMs() };
  }

  /** False only while attached and this pod's key is not yet published + propagated. */
  function signingKeysReady() {
    if (!shared) return true;
    return shared.publishedKid !== null && now() >= shared.readyAt;
  }

  function status() {
    const l = ensureLocal();
    return {
      shared: Boolean(shared),
      ready: signingKeysReady(),
      activeKid: l.activeKey.kid,
      source: l.activeKey.source,
      publishedKid: shared ? shared.publishedKid : null,
      epoch: shared ? shared.localEpoch : null,
      remoteKeys: remote.size,
    };
  }

  function _resetForTest() {
    detach();
    local = null;
    warned = false;
  }

  return {
    load,
    activeKey,
    allPublicKeys,
    rotateKey,
    rotateSigningKeys,
    attachShared,
    detach,
    tick,
    requestKid,
    resolveKid,
    signingKeysReady,
    retentionSeconds: () => Math.round(graceMs() / 1000),
    status,
    stats: () => ({ ...stats }),
    _resetForTest,
  };
}

module.exports = { createKeyring, kidFor, tokenRetentionSeconds };
