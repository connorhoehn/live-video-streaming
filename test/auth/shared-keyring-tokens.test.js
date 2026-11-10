'use strict';

/**
 * Token verification through the real participantTokens / playbackAuth /
 * keys.js path once the process keyring is attached to the shared key set.
 * "This pod" is the process keyring (src/auth/keys.js); "the peer" is a
 * second createKeyring() instance sharing the same fake Redis.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');

process.env.JWT_KEY_DIR = path.join(os.tmpdir(), 'lvs-keyring-tokens-test-no-such-dir');

const keys = require('../../src/auth/keys');
const participantTokens = require('../../src/auth/participantTokens');
const { verifyPlaybackToken, generatePlaybackToken } = require('../../src/auth/playbackAuth');
const { createKeyring } = require('../../src/auth/keyring');
const { FakeKeyringRedis } = require('./fake-keyring-redis');

const silentLog = { info() {}, warn() {}, error() {}, debug() {}, child() { return silentLog; } };
const ISS = participantTokens.TOKEN_ISSUER;

function peerSign(peer, claims, ttl = 3600) {
  const k = peer.activeKey();
  return jwt.sign(claims, k.privateKey, { algorithm: 'RS256', keyid: k.kid, expiresIn: ttl });
}

describe('token verification across pods through the process keyring', () => {
  let redis;
  let peer;

  before(async () => {
    keys._resetForTest();
    redis = new FakeKeyringRedis();
    peer = createKeyring({ env: {}, keyDir: process.env.JWT_KEY_DIR, log: silentLog });
    await peer.attachShared({ redis, timer: false, propagationMs: 0 });
    await keys.attachSharedKeyring({ redis, timer: false, propagationMs: 0 });
  });

  after(() => {
    peer.detach();
    keys._resetForTest();
  });

  it('a stage token minted on the peer verifies here', () => {
    const token = peerSign(peer, { arn: 'arn:a', role: 'publisher', aud: 'stage', iss: ISS });
    const claims = participantTokens.verify(token, { tokenType: 'stage' });
    assert.strictEqual(claims.arn, 'arn:a');
    assert.strictEqual(claims.kid, peer.activeKey().kid);
  });

  it('a chat token minted on the peer verifies here', () => {
    const token = peerSign(peer, { arn: 'arn:a', sub: 'u1', capabilities: ['SEND_MESSAGE'], aud: 'chat', iss: ISS });
    assert.strictEqual(participantTokens.verify(token, { tokenType: 'chat' }).sub, 'u1');
  });

  it('a playback token minted on the peer verifies here', () => {
    const token = peerSign(peer, { channelArn: 'arn:a', aud: 'playback', iss: ISS }, 300);
    assert.strictEqual(verifyPlaybackToken(token).channelArn, 'arn:a');
  });

  it('tokens minted here verify on the peer', async () => {
    await peer.tick();
    const stage = participantTokens.sign({ arn: 'arn:b', role: 'subscriber' });
    const kid = jwt.decode(stage, { complete: true }).header.kid;
    const key = peer.allPublicKeys().find((k) => k.kid === kid);
    assert.ok(key, 'peer knows this pod\'s key');
    assert.strictEqual(jwt.verify(stage, key.publicKey, { algorithms: ['RS256'] }).arn, 'arn:b');
    const playback = generatePlaybackToken('arn:b');
    assert.ok(jwt.verify(playback, key.publicKey, { algorithms: ['RS256'], audience: 'playback' }));
  });

  it('an unknown kid fails with KID_UNKNOWN, is fetched, then verifies', async () => {
    const late = createKeyring({ env: {}, keyDir: process.env.JWT_KEY_DIR, log: silentLog });
    await late.attachShared({ redis, timer: false, propagationMs: 0 });
    try {
      const token = peerSign(late, { arn: 'arn:c', role: 'publisher', aud: 'stage', iss: ISS });
      assert.throws(() => participantTokens.verify(token), { code: 'KID_UNKNOWN' });
      // verify() already scheduled the fetch; resolveKid joins it.
      assert.strictEqual(await keys.resolveKid(late.activeKey().kid), true);
      assert.strictEqual(participantTokens.verify(token).arn, 'arn:c');
    } finally {
      late.detach();
    }
  });

  it('a token whose kid names one key but is signed by another is refused', () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const token = jwt.sign({ arn: 'arn:a', role: 'publisher', aud: 'stage', iss: ISS }, privateKey, {
      algorithm: 'RS256', keyid: peer.activeKey().kid, expiresIn: 60,
    });
    assert.throws(() => participantTokens.verify(token), /invalid signature/);
    assert.strictEqual(verifyPlaybackToken(token), null);
  });

  it('the admin rotation path rotates fleet-wide', async () => {
    const before = keys.activeKey().kid;
    const oldToken = participantTokens.sign({ arn: 'arn:d', role: 'publisher' });
    const r = await keys.rotateSigningKeys();
    assert.strictEqual(r.scope, 'fleet');
    assert.strictEqual(r.deprecatedKid, before);
    assert.notStrictEqual(keys.activeKey().kid, before);
    assert.strictEqual(participantTokens.verify(oldToken).arn, 'arn:d');
    const peerKid = peer.activeKey().kid;
    await peer.tick();
    for (let i = 0; i < 200 && peer.activeKey().kid === peerKid; i++) await new Promise((res) => setTimeout(res, 5));
    assert.notStrictEqual(peer.activeKey().kid, peerKid, 'the peer rotated on the epoch bump');
  });
});
