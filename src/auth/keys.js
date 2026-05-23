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
function allPublicKeys() { return load().allPublicKeys; }

module.exports = { activeKey, allPublicKeys, kidFor, load };
