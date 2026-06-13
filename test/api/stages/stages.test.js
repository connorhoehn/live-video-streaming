/**
 * Unit tests for POST /api/stages (IVS CreateStage parity, audit finding #2 / Wave 8 IVS Layer C).
 *
 * VNL replenish-pool.ts blocker: Lambda calls CreateStageCommand and reads
 *   response.stage.arn, response.stage.endpoints.whip, response.stage.endpoints.events.
 *
 * Coverage:
 *   1. 200 + correct shape on happy path with auto-generated name.
 *   2. 200 + custom name preserved in stage.name.
 *   3. 401 without any token (opsAuth blocks).
 *   4. 401 with admin-only token when OPS_TOKEN is set (must be ops tier).
 *   5. stage.arn is a valid arn:local:ivs:stage/<uuid> string.
 *   6. endpoints.whip is a valid URL with the right host.
 *   7. autoParticipantRecordingConfiguration echoed back in response.
 *   8. channelArn present and matches a well-formed LVS channel ARN.
 */

'use strict';

const assert = require('assert');

// ── Test env setup ────────────────────────────────────────────────────────────

// Set env BEFORE requiring modules so opsAuth reads the correct tokens.
const SAVED_OPS_TOKEN = process.env.OPS_TOKEN;
const SAVED_ADMIN_TOKEN = process.env.ADMIN_TOKEN;
const SAVED_BROWSER_URL = process.env.LVS_BROWSER_URL;

// Use a distinct ops and admin token so the auth-tier test can send the
// admin-only token and expect a 401.
process.env.OPS_TOKEN = 'test-ops-secret';
process.env.ADMIN_TOKEN = 'test-admin-readonly';
process.env.LVS_BROWSER_URL = 'https://sfu-dev.connorhoehn.com';

const createStageFactory = require('../../../src/api/stages/create');
const opsAuth = require('../../../src/auth/opsAuth');

// ── Test doubles ──────────────────────────────────────────────────────────────

const OPS_HDR = { authorization: 'Bearer test-ops-secret' };
const ADMIN_ONLY_HDR = { authorization: 'Bearer test-admin-readonly' };

function makeChannelStore(overrides = {}) {
  return {
    async create({ name } = {}) {
      const id = 'test-uuid-1234';
      const arn = `arn:local:ivs:channel/${id}`;
      return {
        arn,
        name: name || id,
        streamKey: 'sk-test',
        createdAt: new Date().toISOString(),
        ingestEndpoint: `https://sfu-dev.connorhoehn.com/api/channels/${encodeURIComponent(arn)}/whip`,
        playbackUrl: `https://sfu-dev.connorhoehn.com/api/channels/${encodeURIComponent(arn)}/whep`,
        ...overrides,
      };
    },
  };
}

function makeReq({ headers = OPS_HDR, body = {} } = {}) {
  return { headers, body };
}

function makeRes() {
  const r = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
  };
  return r;
}

// Simulate opsAuth middleware decision inline so we can test 401 paths without
// spinning up a full Express stack.  Returns { status, body } on rejection,
// null on pass-through.
function runOpsAuth(req) {
  return new Promise((resolve) => {
    opsAuth(req, {
      status(code) {
        return {
          json(body) { resolve({ status: code, body }); },
        };
      },
    }, () => resolve(null));
  });
}

// ── Simple test runner ────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    failed++;
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('stages.js — POST /api/stages');

  // 1. Happy path — auto-generated name.
  await test('200 + correct shape with no name provided', async () => {
    const handler = createStageFactory({ channelStore: makeChannelStore() });
    const res = makeRes();
    await handler(makeReq(), res);

    assert.strictEqual(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
    assert.ok(res.body && res.body.stage, 'body.stage must be present');
    const { stage } = res.body;
    assert.ok(typeof stage.arn === 'string', 'stage.arn must be a string');
    assert.ok(typeof stage.name === 'string', 'stage.name must be a string');
    assert.ok(stage.endpoints && typeof stage.endpoints === 'object', 'stage.endpoints must be an object');
    assert.ok(typeof stage.endpoints.whip === 'string', 'endpoints.whip must be a string');
    assert.ok(typeof stage.endpoints.events === 'string', 'endpoints.events must be a string');
    assert.ok(typeof stage.createTime === 'string', 'stage.createTime must be a string');
    assert.ok(!isNaN(Date.parse(stage.createTime)), 'createTime must be a valid ISO8601 date');
  });

  // 2. Custom name preserved.
  await test('200 + custom name preserved in stage.name', async () => {
    const store = {
      async create({ name }) {
        const arn = `arn:local:ivs:channel/custom-uuid`;
        return { arn, name: name || arn.split('/').pop(), createdAt: new Date().toISOString() };
      },
    };
    const handler = createStageFactory({ channelStore: store });
    const res = makeRes();
    await handler(makeReq({ body: { name: 'my-hangout-stage' } }), res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.stage.name, 'my-hangout-stage');
  });

  // 3. 401 without any token.
  await test('401 without any token (opsAuth rejects)', async () => {
    const req = makeReq({ headers: {} }); // no Authorization header
    const authResult = await runOpsAuth(req);

    assert.ok(authResult !== null, 'opsAuth should reject and not call next()');
    assert.strictEqual(authResult.status, 401, `expected 401 got ${authResult.status}`);
    assert.ok(authResult.body && authResult.body.error, 'error field must be present');
  });

  // 4. 401 with admin-only token when OPS_TOKEN is set.
  await test('401 with admin-only token when OPS_TOKEN is configured', async () => {
    // OPS_TOKEN=test-ops-secret, ADMIN_TOKEN=test-admin-readonly.
    // Presenting the ADMIN-only token must be rejected because OPS_TOKEN is set.
    const req = makeReq({ headers: ADMIN_ONLY_HDR });
    const authResult = await runOpsAuth(req);

    assert.ok(authResult !== null, 'opsAuth should reject admin-only token when OPS_TOKEN is set');
    assert.strictEqual(authResult.status, 401, `expected 401 got ${authResult.status}`);
  });

  // 5. stage.arn valid format.
  await test('stage.arn is arn:local:ivs:stage/<uuid>', async () => {
    const handler = createStageFactory({ channelStore: makeChannelStore() });
    const res = makeRes();
    await handler(makeReq(), res);

    const { arn } = res.body.stage;
    assert.ok(
      /^arn:local:ivs:stage\/[0-9a-f-]{36}$/i.test(arn),
      `arn "${arn}" does not match arn:local:ivs:stage/<uuid> pattern`
    );
  });

  // 6. endpoints.whip is a valid URL with the right host.
  await test('endpoints.whip is a valid URL containing the configured host', async () => {
    const handler = createStageFactory({ channelStore: makeChannelStore() });
    const res = makeRes();
    await handler(makeReq(), res);

    const { whip } = res.body.stage.endpoints;
    let parsed;
    try {
      parsed = new URL(whip);
    } catch (e) {
      throw new Error(`endpoints.whip "${whip}" is not a valid URL: ${e.message}`);
    }
    assert.strictEqual(parsed.hostname, 'sfu-dev.connorhoehn.com', `expected sfu-dev hostname, got ${parsed.hostname}`);
    assert.ok(parsed.pathname.includes('/whip'), `expected /whip in path, got ${parsed.pathname}`);
  });

  // 7. autoParticipantRecordingConfiguration echoed back.
  await test('autoParticipantRecordingConfiguration is echoed in stage response', async () => {
    const autoConfig = { storageConfigurationArn: 'arn:local:ivs:storage-config/my-bucket' };
    const handler = createStageFactory({ channelStore: makeChannelStore() });
    const res = makeRes();
    await handler(makeReq({ body: { autoParticipantRecordingConfiguration: autoConfig } }), res);

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(
      res.body.stage.autoParticipantRecordingConfiguration,
      autoConfig,
      'autoParticipantRecordingConfiguration must be echoed verbatim'
    );
  });

  // 8. channelArn present and well-formed.
  await test('channelArn present and matches arn:local:ivs:channel/ format', async () => {
    const handler = createStageFactory({ channelStore: makeChannelStore() });
    const res = makeRes();
    await handler(makeReq(), res);

    const { channelArn } = res.body.stage;
    assert.ok(typeof channelArn === 'string', 'channelArn must be a string');
    assert.ok(
      channelArn.startsWith('arn:local:ivs:channel/'),
      `channelArn "${channelArn}" does not start with arn:local:ivs:channel/`
    );
  });

  // ── Summary ──────────────────────────────────────────────────────────────────

  // Restore env
  if (SAVED_OPS_TOKEN === undefined) delete process.env.OPS_TOKEN; else process.env.OPS_TOKEN = SAVED_OPS_TOKEN;
  if (SAVED_ADMIN_TOKEN === undefined) delete process.env.ADMIN_TOKEN; else process.env.ADMIN_TOKEN = SAVED_ADMIN_TOKEN;
  if (SAVED_BROWSER_URL === undefined) delete process.env.LVS_BROWSER_URL; else process.env.LVS_BROWSER_URL = SAVED_BROWSER_URL;

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed`);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
