// POST /api/admin/rotate-keys — trigger RS256 key rotation for JWT participant tokens.
//
// Rotation strategy:
//   1. Generate a new RSA keypair
//   2. Write new private-TIMESTAMP.pem to JWT_KEY_DIR
//   3. Move existing private.pem to private-OLD_TIMESTAMP.pem
//   4. Write new keypair as private.pem + public.pem (active pair)
//   5. Old keys remain in JWT_KEY_DIR for grace-period verification (allPublicKeys() includes them)
//   6. Manual cleanup: operator removes old private-*.pem files after grace period expires
//
// Auth: requires Bearer token with admin/operator role (not implemented yet — add when admin auth is wired).
// Returns: new kid (key ID) and public key count.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { kidFor } = require('../../auth/keys');

const KEY_DIR = process.env.JWT_KEY_DIR || '/etc/jwt-keys';

module.exports = () => async (req, res) => {
  try {
    // Ensure KEY_DIR exists
    if (!fs.existsSync(KEY_DIR)) {
      return res.status(500).json({
        error: 'JWT_KEY_DIR not mounted',
        message: `${KEY_DIR} does not exist — cannot persist rotated keys`
      });
    }

    // Generate new RSA keypair
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });

    const timestamp = Date.now();
    const kid = kidFor(publicKey);

    // 1. Archive existing private.pem as private-TIMESTAMP.pem
    const existingPrivPath = path.join(KEY_DIR, 'private.pem');
    if (fs.existsSync(existingPrivPath)) {
      const archivePath = path.join(KEY_DIR, `private-${timestamp}.pem`);
      fs.renameSync(existingPrivPath, archivePath);
    }

    // 2. Write new active keypair
    fs.writeFileSync(path.join(KEY_DIR, 'private.pem'), privateKey, { mode: 0o600 });
    fs.writeFileSync(path.join(KEY_DIR, 'public.pem'), publicKey, { mode: 0o644 });

    // 3. Clear cached keys so next sign() loads new keypair
    // keys.js caches on first load; we need to invalidate. For now, note that
    // the server must restart to pick up new keys. Future: add keys.reload().
    // For a production rotation: issue new private-TIMESTAMP.pem, restart pods
    // one-by-one (rolling restart), then cleanup old keys after grace period.

    // Count rotation keys
    const entries = fs.readdirSync(KEY_DIR);
    const rotationKeyCount = entries.filter((f) => /^private-.+\.pem$/.test(f)).length;

    res.json({
      ok: true,
      kid,
      publicKeyCount: 1 + rotationKeyCount, // active + archived
      message: 'key rotated — restart pods to activate',
      timestamp
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
