// GET /.well-known/jwks.json — RFC 7517 JWK Set for participant token public keys.
//
// Serves every currently valid key: this pod's, plus (once the shared key set
// is attached, src/auth/keyring.js) every other pod's, including rotated-out
// keys until their last token has expired. Any pod therefore answers the same
// set. Cached 30s: a newly published key is used only after
// JWT_KEYSET_PROPAGATION_MS (default 6s), so a verifier holding an older copy
// meets an unknown kid and should refetch (standard JWKS client behaviour).

const crypto = require('crypto');

const CACHE_CONTROL = 'public, max-age=30';

module.exports = ({ keys = require('../auth/keys') } = {}) => (req, res) => {
  try {
    const out = keys.allPublicKeys().map(({ publicKey, kid }) => {
      const jwk = crypto.createPublicKey(publicKey).export({ format: 'jwk' });
      return { ...jwk, alg: 'RS256', use: 'sig', kid };
    });
    if (typeof res.set === 'function') res.set('Cache-Control', CACHE_CONTROL);
    res.json({ keys: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
};

module.exports.CACHE_CONTROL = CACHE_CONTROL;
