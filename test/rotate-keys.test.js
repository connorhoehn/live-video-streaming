'use strict';

/**
 * Unit tests for src/api/admin/rotate-keys.js
 *   - returns 500 when KEY_DIR does not exist
 *   - archives existing private.pem before writing new keypair
 *   - skips archive when private.pem absent
 *   - publicKeyCount = 1 active + N archived rotation keys
 *   - response has kid, timestamp, restart message
 *   - returns 500 when crypto.generateKeyPairSync throws
 */

const assert = require('assert');

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

const fsModule = require('fs');
const cryptoModule = require('crypto');
const rotateKeysPath = require.resolve('../src/api/admin/rotate-keys');

function patchObj(obj, overrides) {
  const saved = {};
  for (const k of Object.keys(overrides)) { saved[k] = obj[k]; obj[k] = overrides[k]; }
  return () => { for (const k of Object.keys(saved)) obj[k] = saved[k]; };
}

function loadHandler(dir) {
  delete require.cache[rotateKeysPath];
  process.env.JWT_KEY_DIR = dir;
  return require(rotateKeysPath)();
}

function mockRes() {
  const res = { _status: 200, _body: null };
  res.status = (c) => { res._status = c; return res; };
  res.json = (b) => { res._body = b; return res; };
  return res;
}

const FAKE_PUB = '-----BEGIN PUBLIC KEY-----\nFAKE\n-----END PUBLIC KEY-----\n';
const FAKE_PRIV = '-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n';
const fakeKeypair = () => ({ privateKey: FAKE_PRIV, publicKey: FAKE_PUB });

async function main() {
  const results = [];
  const DIR = '/fake/jwt-keys';

  results.push(await run('returns 500 when KEY_DIR does not exist', async () => {
    const restoreFs = patchObj(fsModule, { existsSync: () => false });
    const handler = loadHandler(DIR);
    const res = mockRes();
    try {
      await handler({}, res);
    } finally {
      restoreFs();
    }
    assert.strictEqual(res._status, 500);
    assert.ok(res._body.error, 'should have error field');
    assert.ok(res._body.message.includes('does not exist'));
  }));

  results.push(await run('archives existing private.pem before writing new keypair', async () => {
    const renamed = [];
    const written = [];
    let existsIdx = 0;
    const fsMock = {
      existsSync: (p) => ++existsIdx === 1 ? true : p.endsWith('private.pem'),
      renameSync: (f, t) => renamed.push({ f, t }),
      writeFileSync: (p, d, o) => written.push({ p, d, o }),
      readdirSync: () => ['private.pem', 'public.pem'],
    };
    const restoreFs = patchObj(fsModule, fsMock);
    const restoreCrypto = patchObj(cryptoModule, { generateKeyPairSync: fakeKeypair });
    const handler = loadHandler(DIR);
    existsIdx = 0;
    const res = mockRes();
    try {
      await handler({}, res);
    } finally {
      restoreFs();
      restoreCrypto();
    }
    assert.strictEqual(res._status, 200);
    assert.ok(res._body.ok);
    assert.strictEqual(renamed.length, 1, 'should rename existing private.pem');
    assert.ok(renamed[0].f.endsWith('private.pem'));
    assert.ok(/private-\d+\.pem$/.test(renamed[0].t), 'archive name should include timestamp');
    const priv = written.find(w => w.p.endsWith('private.pem'));
    const pub = written.find(w => w.p.endsWith('public.pem'));
    assert.ok(priv, 'should write new private.pem');
    assert.ok(pub, 'should write new public.pem');
    assert.strictEqual(priv.o.mode, 0o600, 'private.pem must be mode 0o600');
    assert.strictEqual(pub.o.mode, 0o644, 'public.pem must be mode 0o644');
  }));

  results.push(await run('skips archive when private.pem absent', async () => {
    const renamed = [];
    let existsIdx = 0;
    const fsMock = {
      existsSync: () => ++existsIdx === 1 ? true : false,
      renameSync: (f, t) => renamed.push({ f, t }),
      writeFileSync: () => {},
      readdirSync: () => [],
    };
    const restoreFs = patchObj(fsModule, fsMock);
    const restoreCrypto = patchObj(cryptoModule, { generateKeyPairSync: fakeKeypair });
    const handler = loadHandler(DIR);
    existsIdx = 0;
    const res = mockRes();
    try {
      await handler({}, res);
    } finally {
      restoreFs();
      restoreCrypto();
    }
    assert.strictEqual(renamed.length, 0, 'should not rename anything when no existing private.pem');
    assert.strictEqual(res._status, 200);
  }));

  results.push(await run('publicKeyCount = 1 active + N archived rotation keys', async () => {
    let existsIdx = 0;
    const fsMock = {
      existsSync: () => ++existsIdx === 1 ? true : false,
      renameSync: () => {},
      writeFileSync: () => {},
      readdirSync: () => ['private-100.pem', 'private-200.pem', 'private-300.pem'],
    };
    const restoreFs = patchObj(fsModule, fsMock);
    const restoreCrypto = patchObj(cryptoModule, { generateKeyPairSync: fakeKeypair });
    const handler = loadHandler(DIR);
    existsIdx = 0;
    const res = mockRes();
    try {
      await handler({}, res);
    } finally {
      restoreFs();
      restoreCrypto();
    }
    assert.strictEqual(res._body.publicKeyCount, 4, 'should be 1 active + 3 archived');
  }));

  results.push(await run('response has kid, timestamp, and restart message', async () => {
    let existsIdx = 0;
    const fsMock = {
      existsSync: () => ++existsIdx === 1 ? true : false,
      renameSync: () => {},
      writeFileSync: () => {},
      readdirSync: () => [],
    };
    const restoreFs = patchObj(fsModule, fsMock);
    const restoreCrypto = patchObj(cryptoModule, { generateKeyPairSync: fakeKeypair });
    const handler = loadHandler(DIR);
    existsIdx = 0;
    const res = mockRes();
    try {
      await handler({}, res);
    } finally {
      restoreFs();
      restoreCrypto();
    }
    assert.ok(typeof res._body.kid === 'string' && res._body.kid.length > 0, 'kid should be non-empty string');
    assert.ok(typeof res._body.timestamp === 'number', 'timestamp should be a number');
    assert.ok(res._body.message.includes('restart'), 'message should mention restart');
  }));

  results.push(await run('returns 500 when crypto.generateKeyPairSync throws', async () => {
    const fsMock = {
      existsSync: () => true,
      renameSync: () => {},
      writeFileSync: () => {},
      readdirSync: () => [],
    };
    const restoreFs = patchObj(fsModule, fsMock);
    const restoreCrypto = patchObj(cryptoModule, {
      generateKeyPairSync: () => { throw new Error('HSM offline'); },
    });
    const handler = loadHandler(DIR);
    const res = mockRes();
    try {
      await handler({}, res);
    } finally {
      restoreFs();
      restoreCrypto();
    }
    assert.strictEqual(res._status, 500);
    assert.ok(res._body.error.includes('HSM offline'));
  }));

  delete process.env.JWT_KEY_DIR;
  delete require.cache[rotateKeysPath];

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
