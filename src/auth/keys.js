// The process's RS256 keyring (see src/auth/keyring.js for the design).
//
// Local keys: /etc/jwt-keys/{private,public}.pem and any private-*.pem from
// the mounted jwt-keys Secret, or an ephemeral keypair when none is mounted.
// Fleet-wide: attachSharedKeyring() publishes this pod's public key to Redis
// and loads every other pod's, so tokens verify on every pod and JWKS lists
// every valid key. Until it is called (single-pod dev, tests) the keyring is
// pod-local exactly as before.
//
// Wiring (src/app.js, after channelRedis.connect()):
//   await require('./auth/keys').attachSharedKeyring({ redis: this.dependencies.channelRedis, nodeId: this.config.nodeId });

const { createKeyring, kidFor, tokenRetentionSeconds } = require('./keyring');

const ring = createKeyring();

module.exports = {
  /** { privateKey, publicKey, kid, createdAt, source } used to sign. */
  activeKey: () => ring.activeKey(),
  /** Every verifiable public key; `{ kid }` schedules a fetch when that kid is unknown. */
  allPublicKeys: (hint) => ring.allPublicKeys(hint),
  /** { activeKey, allPublicKeys } snapshot. */
  load: (hint) => ring.load(hint),
  /** Pod-local rotation (dev / tests). */
  rotateKey: () => ring.rotateKey(),
  /** Fleet-wide rotation (admin route). */
  rotateSigningKeys: () => ring.rotateSigningKeys(),
  attachSharedKeyring: (opts) => ring.attachShared(opts),
  detachSharedKeyring: () => ring.detach(),
  resolveKid: (kid) => ring.resolveKid(kid),
  /** Readiness: false while this pod's newly published key is still propagating. */
  signingKeysReady: () => ring.signingKeysReady(),
  /** Seconds a rotated-out key keeps verifying. */
  retentionSeconds: () => ring.retentionSeconds(),
  keyringStatus: () => ring.status(),
  kidFor,
  tokenRetentionSeconds,
  // Test-only: forget the keyring so the next load() reads KEY_DIR again or
  // generates a new ephemeral pair. Production code MUST NOT call this.
  _resetForTest: () => ring._resetForTest(),
};
