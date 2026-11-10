'use strict';
/**
 * Stage (participant) tokens and chat tokens are separate credentials.
 *
 *   - Newly minted tokens carry `aud` ('stage' | 'chat') and
 *     `iss: 'live-video-streaming'`, the same shape playback tokens use.
 *   - Tokens minted before the type claim existed are classified from the
 *     claims they already carry: a stage token has a media role
 *     (publisher | subscriber) and no capabilities; a chat token has chat
 *     capabilities and no role. Anything else is unclassifiable and refused.
 *   - Media and recording credential checks (bearerAuth, channelAuth,
 *     verifyAny) accept stage tokens only; verify(token, { tokenType: 'chat' })
 *     accepts chat tokens only.
 *
 * Run: node --test test/auth/token-type-separation.test.js
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const ARN = 'arn:aws:ivs:us-west-2:123:channel/token-types';
const AUTH_MODULES = [
  '../../src/auth/participantTokens',
  '../../src/auth/bearerAuth',
  '../../src/auth/channelAuth',
  '../../src/auth/recordingAuth',
];

const savedEnv = {};
let participantTokens;
let keys;

beforeEach(() => {
  for (const k of ['ADMIN_TOKEN', 'OPS_TOKEN', 'JWT_SECRET', 'LVS_JWT_HS256_ALLOWED', 'INSECURE_DEV_MODE']) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  for (const m of AUTH_MODULES) delete require.cache[require.resolve(m)];
  delete require.cache[require.resolve('../../src/config/flags')];
  participantTokens = require('../../src/auth/participantTokens');
  keys = require('../../src/auth/keys');
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  delete require.cache[require.resolve('../../src/config/flags')];
});

// A token as the pre-type-claim signers produced it: same key, no aud/iss.
function legacyToken(claims) {
  const k = keys.activeKey();
  return jwt.sign(claims, k.privateKey, { algorithm: 'RS256', expiresIn: 600, keyid: k.kid });
}
function legacyStage(role = 'subscriber') {
  return legacyToken({ arn: ARN, role, participantId: 'p-legacy' });
}
function legacyChat(capabilities = ['VIEW_MESSAGES', 'SEND_MESSAGE']) {
  return legacyToken({ arn: ARN, sub: 'chat-user', capabilities });
}

function mkReq(token, extra = {}) {
  return {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    params: { arn: encodeURIComponent(ARN) },
    query: {},
    ...extra,
  };
}
function mkRes() {
  const r = { statusCode: 200, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}
async function runMiddleware(mw, token) {
  const req = mkReq(token);
  const res = mkRes();
  let passed = false;
  await mw(req, res, () => { passed = true; });
  return { passed, status: passed ? 200 : res.statusCode, req };
}
const noStreamKeys = { resolveByKey: async () => null };

describe('newly minted tokens carry their type', () => {
  it('sign() stamps aud=stage and the service issuer', () => {
    const payload = jwt.decode(participantTokens.sign({ arn: ARN, role: 'publisher' }));
    assert.equal(payload.aud, 'stage');
    assert.equal(payload.iss, 'live-video-streaming');
  });

  it('signChat() stamps aud=chat and the service issuer', () => {
    const payload = jwt.decode(participantTokens.signChat({ arn: ARN, userId: 'u1' }));
    assert.equal(payload.aud, 'chat');
    assert.equal(payload.iss, 'live-video-streaming');
  });

  it('verify() reports the type of each kind', () => {
    assert.equal(participantTokens.verify(participantTokens.sign({ arn: ARN, role: 'subscriber' })).tokenType, 'stage');
    assert.equal(participantTokens.verify(participantTokens.signChat({ arn: ARN, userId: 'u1' })).tokenType, 'chat');
  });
});

describe('legacy tokens without a type claim', () => {
  it('a legacy token with a media role and no capabilities is a stage token', () => {
    assert.equal(participantTokens.classifyTokenType(jwt.decode(legacyStage('publisher'))), 'stage');
    assert.equal(participantTokens.verify(legacyStage('subscriber'), { tokenType: 'stage' }).tokenType, 'stage');
  });

  it('a legacy token with chat capabilities and no role is a chat token', () => {
    assert.equal(participantTokens.classifyTokenType(jwt.decode(legacyChat())), 'chat');
    assert.equal(participantTokens.verify(legacyChat(), { tokenType: 'chat' }).tokenType, 'chat');
  });

  it('a legacy token carrying both a role and capabilities is refused', () => {
    const tok = legacyToken({ arn: ARN, role: 'publisher', capabilities: ['SEND_MESSAGE'] });
    assert.equal(participantTokens.classifyTokenType(jwt.decode(tok)), null);
    assert.throws(() => participantTokens.verify(tok), { code: 'TOKEN_TYPE_UNKNOWN' });
  });

  it('a legacy token with neither a media role nor chat capabilities is refused', () => {
    for (const claims of [{ arn: ARN }, { arn: ARN, role: 'admin' }, { arn: ARN, capabilities: ['NOT_A_CAP'] }]) {
      assert.throws(() => participantTokens.verify(legacyToken(claims)), { code: 'TOKEN_TYPE_UNKNOWN' });
    }
  });

  it('legacy stage tokens still pass the media credential checks', async () => {
    const { channelAuth } = require('../../src/auth/channelAuth');
    const out = await runMiddleware(channelAuth(noStreamKeys, { playback: true }), legacyStage());
    assert.equal(out.passed, true);
    assert.equal(out.req.authMode, 'jwt');
  });
});

describe('typed tokens must be internally consistent', () => {
  it('aud=stage without a media role is refused', () => {
    const tok = legacyToken({ arn: ARN, aud: 'stage', iss: 'live-video-streaming' });
    assert.throws(() => participantTokens.verify(tok), { code: 'TOKEN_TYPE_UNKNOWN' });
  });

  it('aud=chat carrying a media role is refused', () => {
    const tok = legacyToken({ arn: ARN, role: 'subscriber', capabilities: ['VIEW_MESSAGES'], aud: 'chat', iss: 'live-video-streaming' });
    assert.throws(() => participantTokens.verify(tok), { code: 'TOKEN_TYPE_UNKNOWN' });
  });

  it('a typed token from another issuer is refused', () => {
    const tok = legacyToken({ arn: ARN, role: 'subscriber', aud: 'stage', iss: 'someone-else' });
    assert.throws(() => participantTokens.verify(tok), { code: 'TOKEN_TYPE_UNKNOWN' });
  });

  it('a playback token is not a stage or chat token', () => {
    const { generatePlaybackToken } = require('../../src/auth/playbackAuth');
    const tok = generatePlaybackToken(ARN);
    assert.throws(() => participantTokens.verify(tok, { tokenType: 'stage' }));
    assert.throws(() => participantTokens.verify(tok, { tokenType: 'chat' }));
  });
});

describe('chat tokens are refused on media credential checks', () => {
  for (const [label, mint] of [
    ['new', () => participantTokens.signChat({ arn: ARN, userId: 'u1', capabilities: ['SEND_MESSAGE'] })],
    ['legacy', () => legacyChat()],
  ]) {
    it(`${label} chat token: verifyAny refuses it`, () => {
      const { verifyAny } = require('../../src/auth/bearerAuth');
      assert.throws(() => verifyAny(mint()), { code: 'TOKEN_TYPE_MISMATCH' });
    });

    it(`${label} chat token: channelAuth read route (viewer media) refuses it`, async () => {
      const { channelAuth } = require('../../src/auth/channelAuth');
      const out = await runMiddleware(channelAuth(noStreamKeys, { playback: true }), mint());
      assert.equal(out.passed, false);
      assert.equal(out.status, 403);
    });

    it(`${label} chat token: recording auth refuses it`, async () => {
      const recordingAuth = require('../../src/auth/recordingAuth');
      const out = await runMiddleware(recordingAuth(noStreamKeys, { allowQueryToken: true }), mint());
      assert.equal(out.passed, false);
      assert.equal(out.status, 403);
    });

    it(`${label} chat token: bearerAuth consumer-transport route (no requireRole) refuses it`, async () => {
      const bearerAuth = require('../../src/auth/bearerAuth');
      const mw = bearerAuth(noStreamKeys)({ allowStreamKey: true, allowJwt: true });
      const out = await runMiddleware(mw, mint());
      assert.equal(out.passed, false);
      assert.equal(out.status, 403);
    });
  }

  it('a stage subscriber token still passes the same checks', async () => {
    const tok = participantTokens.sign({ arn: ARN, role: 'subscriber' });
    const { channelAuth } = require('../../src/auth/channelAuth');
    const bearerAuth = require('../../src/auth/bearerAuth');
    assert.equal((await runMiddleware(channelAuth(noStreamKeys, { playback: true }), tok)).passed, true);
    assert.equal((await runMiddleware(bearerAuth(noStreamKeys)({ allowJwt: true }), tok)).passed, true);
  });
});

describe('stage tokens are refused where a chat token is required', () => {
  it('verify(token, { tokenType: "chat" }) refuses a new stage token', () => {
    const tok = participantTokens.sign({ arn: ARN, role: 'publisher' });
    assert.throws(() => participantTokens.verify(tok, { tokenType: 'chat' }), { code: 'TOKEN_TYPE_MISMATCH' });
  });

  it('verify(token, { tokenType: "chat" }) refuses a legacy stage token', () => {
    assert.throws(() => participantTokens.verify(legacyStage('publisher'), { tokenType: 'chat' }), { code: 'TOKEN_TYPE_MISMATCH' });
  });

  it('verify(token, { tokenType: "chat" }) accepts a chat token', () => {
    const out = participantTokens.verify(participantTokens.signChat({ arn: ARN, userId: 'u1' }), { tokenType: 'chat' });
    assert.equal(out.arn, ARN);
    assert.equal(out.sub, 'u1');
  });

  it('an unknown tokenType expectation is a programming error', () => {
    const tok = participantTokens.signChat({ arn: ARN, userId: 'u1' });
    assert.throws(() => participantTokens.verify(tok, { tokenType: 'playback' }), /unknown tokenType/);
  });
});

describe('HS256 fallback is held to the same type rule', () => {
  beforeEach(() => {
    process.env.JWT_SECRET = 'token-type-hs256-secret';
    process.env.LVS_JWT_HS256_ALLOWED = 'true';
  });

  it('accepts an HS256 token with a media role', () => {
    const { verifyAny } = require('../../src/auth/bearerAuth');
    const tok = jwt.sign({ arn: ARN, role: 'publisher' }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: 60 });
    const out = verifyAny(tok);
    assert.equal(out.role, 'publisher');
    assert.equal(out.tokenType, 'stage');
  });

  it('refuses a role-less HS256 chat-shaped token', () => {
    const { verifyAny } = require('../../src/auth/bearerAuth');
    const tok = jwt.sign({ arn: ARN, sub: 'u', capabilities: ['SEND_MESSAGE'] }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: 60 });
    assert.throws(() => verifyAny(tok));
  });
});
