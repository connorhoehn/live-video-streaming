// GET /.well-known/jwks.json — RFC 7517 JWK Set for participant token public keys.

const crypto = require('crypto');
const { allPublicKeys } = require('../auth/keys');

module.exports = () => (req, res) => {
  try {
    const keys = allPublicKeys().map(({ publicKey, kid }) => {
      const jwk = crypto.createPublicKey(publicKey).export({ format: 'jwk' });
      return { ...jwk, alg: 'RS256', use: 'sig', kid };
    });
    res.json({ keys });
  } catch (e) { res.status(500).json({ error: e.message }); }
};
