const log = require('../log').child({ subsystem: 'auth' });
// RS256 keypair loader for JWT participant tokens.
// Reads /etc/jwt-keys/{private,public}.pem and any private-*.pem (rotation).
// Falls back to ephemeral in-process keypair when no PEMs are mounted (local dev).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const KEY_DIR = process.env.JWT_KEY_DIR || '/etc/jwt-keys';
let cached = null;
let warned = false;

function kidFor(publicKeyPem) {
  return crypto.createHash('sha256').update(publicKeyPem).digest('hex').slice(0, 16);
}

function readPem(file) {
  return fs.readFileSync(file, 'utf8');
}

function loadFromDisk() {
  if (!fs.existsSync(KEY_DIR)) return null;
  const entries = fs.readdirSync(KEY_DIR);

  // Active keypair: prefer private.pem + public.pem.
  let activePriv = null;
  let activePub = null;
  if (entries.includes('private.pem') && entries.includes('public.pem')) {
    activePriv = readPem(path.join(KEY_DIR, 'private.pem'));
    activePub = readPem(path.join(KEY_DIR, 'public.pem'));
  }

  // Rotation keys: private-*.pem (each pair is a private key — derive public).
  const rotationPrivs = entries
    .filter((f) => /^private-.+\.pem$/.test(f))
    .map((f) => readPem(path.join(KEY_DIR, f)));

  // If no fixed active pair, take the newest rotation key as active.
  if (!activePriv && rotationPrivs.length > 0) {
    activePriv = rotationPrivs[0];
    activePub = crypto.createPublicKey(activePriv).export({ type: 'spki', format: 'pem' });
  }

  if (!activePriv) return null;

  const allPubs = [{ publicKey: activePub, kid: kidFor(activePub) }];
  for (const priv of rotationPrivs) {
    const pub = crypto.createPublicKey(priv).export({ type: 'spki', format: 'pem' });
    const kid = kidFor(pub);
    if (!allPubs.find((k) => k.kid === kid)) allPubs.push({ publicKey: pub, kid });
  }

  return {
    activeKey: { privateKey: activePriv, publicKey: activePub, kid: kidFor(activePub) },
    allPublicKeys: allPubs
  };
}

function generateEphemeral() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const kid = kidFor(publicKey);
  return {
    activeKey: { privateKey, publicKey, kid },
    allPublicKeys: [{ publicKey, kid }]
  };
}

function load() {
  if (cached) return cached;
  const fromDisk = loadFromDisk();
  if (fromDisk) {
    cached = fromDisk;
    log.info({ keyDir: KEY_DIR, activeKid: cached.activeKey.kid, publicKeyCount: cached.allPublicKeys.length }, 'RS256 keys loaded');
    return cached;
  }
  cached = generateEphemeral();
  if (!warned) {
    log.warn({ keyDir: KEY_DIR, kid: cached.activeKey.kid }, 'no keys found, generated ephemeral keypair - tokens invalid after restart');
    warned = true;
  }
  return cached;
}

function activeKey() { return load().activeKey; }

// Grace period (seconds) during which a just-rotated-out kid still appears in
// JWKS so existing tokens keep verifying. Default 1h; override via env.
function graceMs() {
  const raw = parseInt(process.env.KEY_GRACE_PERIOD, 10);
  if (Number.isFinite(raw) && raw > 0) return raw * 1000;
  return 3600 * 1000;
}

function isExpiredDeprecation(k) {
  if (typeof k.deprecatedAt !== 'number') return false;
  return Date.now() - k.deprecatedAt >= graceMs();
}

function allPublicKeys() {
  // Filter expired deprecations on read so a long-idle pod doesn't keep
  // serving a kid that's been past grace for hours. The active key has no
  // deprecatedAt and is always included.
  return load().allPublicKeys.filter((k) => !isExpiredDeprecation(k));
}

// POST /api/admin/keys/rotate — generate a new RS256 keypair, promote it to
// active (subsequent tokens use the new kid), and keep the previous active
// kid in the JWKS keyring for KEY_GRACE_PERIOD seconds so already-issued
// tokens remain verifiable. Best-effort persists the new private key to
// KEY_DIR as `private-<kid>.pem` so the rotation survives pod restart —
// when the dir is missing or read-only the rotation still takes effect in
// memory but won't survive restart (logged as a warning).
function rotateKey() {
  const current = load();
  const old = current.activeKey;

  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const newKid = kidFor(publicKey);

  // If by sheer luck the new kid collides with the existing active (extremely
  // unlikely — 64-bit hash space) treat it as a no-op rather than self-deprecate.
  if (newKid === old.kid) {
    log.warn({ kid: newKid }, 'rotate produced same kid as active — skipping');
    return { activeKid: old.kid, deprecatedKid: null };
  }

  const now = Date.now();

  // Carry over alive prior deprecations (so multiple rotations within the
  // grace window leave all of them verifiable). Drop the old.kid entry first
  // since we're about to re-add it with a fresh deprecation timestamp.
  const carriedDeprecations = current.allPublicKeys
    .filter((k) => k.kid !== old.kid && k.kid !== newKid)
    .filter((k) => !isExpiredDeprecation(k));

  cached = {
    activeKey: { privateKey, publicKey, kid: newKid },
    allPublicKeys: [
      { publicKey, kid: newKid },
      { publicKey: old.publicKey, kid: old.kid, deprecatedAt: now },
      ...carriedDeprecations,
    ],
  };

  // Best-effort persist. We never throw on disk failure — the rotation has
  // already taken effect in memory and tokens are minting with the new kid.
  if (fs.existsSync(KEY_DIR)) {
    try {
      const target = path.join(KEY_DIR, `private-${newKid}.pem`);
      fs.writeFileSync(target, privateKey, { mode: 0o600 });
    } catch (err) {
      log.warn(
        { err: err.message, keyDir: KEY_DIR },
        'rotate persist failed — in-memory rotation still effective'
      );
    }
  }

  log.info({ oldKid: old.kid, newKid }, 'JWT signing key rotated');
  return { activeKid: newKid, deprecatedKid: old.kid };
}

// Test-only: clear the cached keyring so the next load() reads fresh from
// KEY_DIR (or generates a new ephemeral pair). Production code MUST NOT call
// this — it would invalidate every outstanding token on the next sign().
function _resetForTest() {
  cached = null;
  warned = false;
}

module.exports = { activeKey, allPublicKeys, kidFor, load, rotateKey, _resetForTest };
