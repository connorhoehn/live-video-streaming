/**
 * Unit tests for src/config/flags.js.
 *
 * The flags module reads process.env at require-time, so each test must
 * mutate env vars and then bust the require cache before re-requiring.
 *
 * Run with: node test/flags.test.js
 */

const assert = require('assert');
const path = require('path');

const FLAGS_PATH = require.resolve(path.join(__dirname, '..', 'src', 'config', 'flags.js'));

// Snapshot env vars we mutate so we can restore them between cases.
const TOUCHED_VARS = [
  'COORDINATION_PLACEMENT',
  'COORDINATION_WAL',
  'COORDINATION_RECORDINGS_S3',
  'HLS_INBAND_METADATA_ENABLED',
  'RECORDING_GC_ENABLED',
  'WHEP_REQUIRE_AUTH',
  'LVS_JWT_HS256_ALLOWED',
  'LVS_LEGACY_QUERY_TOKEN_ENABLED',
];
const ORIGINAL_ENV = {};
for (const k of TOUCHED_VARS) ORIGINAL_ENV[k] = process.env[k];

function resetEnv() {
  for (const k of TOUCHED_VARS) {
    if (ORIGINAL_ENV[k] === undefined) delete process.env[k];
    else process.env[k] = ORIGINAL_ENV[k];
  }
}

function freshRequire() {
  delete require.cache[FLAGS_PATH];
  return require(FLAGS_PATH);
}

function test(name, fn) {
  try {
    fn();
    console.log(`  ok - ${name}`);
  } catch (err) {
    console.error(`  FAIL - ${name}`);
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  } finally {
    resetEnv();
    delete require.cache[FLAGS_PATH];
  }
}

console.log('flags.js');

test('defaults when env is unset', () => {
  for (const k of TOUCHED_VARS) delete process.env[k];
  const flags = freshRequire();
  assert.strictEqual(flags.COORDINATION_PLACEMENT, 'local');
  assert.strictEqual(flags.COORDINATION_WAL, false);
  assert.strictEqual(flags.COORDINATION_RECORDINGS_S3, false);
  assert.strictEqual(flags.HLS_INBAND_METADATA_ENABLED, false);
  assert.strictEqual(flags.RECORDING_GC_ENABLED, true);
  assert.strictEqual(flags.WHEP_REQUIRE_AUTH, true);
  assert.strictEqual(flags.LVS_JWT_HS256_ALLOWED, false);
  assert.strictEqual(flags.LVS_LEGACY_QUERY_TOKEN_ENABLED, false);
});

test('feature flags parse via the flag() helper', () => {
  for (const k of TOUCHED_VARS) delete process.env[k];
  process.env.HLS_INBAND_METADATA_ENABLED = 'true';
  process.env.RECORDING_GC_ENABLED = 'YES';
  const flags = freshRequire();
  assert.strictEqual(flags.HLS_INBAND_METADATA_ENABLED, true);
  assert.strictEqual(flags.RECORDING_GC_ENABLED, true);
});

test('COORDINATION_WAL=on parses to true', () => {
  for (const k of TOUCHED_VARS) delete process.env[k];
  process.env.COORDINATION_WAL = 'on';
  const flags = freshRequire();
  assert.strictEqual(flags.COORDINATION_WAL, true);
});

test('boolean flag accepts true/1/yes (case-insensitive)', () => {
  for (const k of TOUCHED_VARS) delete process.env[k];
  process.env.COORDINATION_WAL = 'TRUE';
  process.env.COORDINATION_RECORDINGS_S3 = '1';
  const flags = freshRequire();
  assert.strictEqual(flags.COORDINATION_WAL, true);
  assert.strictEqual(flags.COORDINATION_RECORDINGS_S3, true);
});

test('boolean flag treats other values as false', () => {
  for (const k of TOUCHED_VARS) delete process.env[k];
  process.env.COORDINATION_WAL = 'off';
  process.env.COORDINATION_RECORDINGS_S3 = 'no';
  const flags = freshRequire();
  assert.strictEqual(flags.COORDINATION_WAL, false);
  assert.strictEqual(flags.COORDINATION_RECORDINGS_S3, false);
});

test('COORDINATION_PLACEMENT accepts allowed values', () => {
  for (const k of TOUCHED_VARS) delete process.env[k];
  process.env.COORDINATION_PLACEMENT = 'least-loaded';
  const flags = freshRequire();
  assert.strictEqual(flags.COORDINATION_PLACEMENT, 'least-loaded');
});

test('COORDINATION_PLACEMENT=invalid throws on require', () => {
  for (const k of TOUCHED_VARS) delete process.env[k];
  process.env.COORDINATION_PLACEMENT = 'invalid';
  assert.throws(
    () => freshRequire(),
    /COORDINATION_PLACEMENT=invalid not in \[local,hash,least-loaded\]/
  );
});

// Removed flags must NOT be exported
test('removed migration flags are not exported', () => {
  for (const k of TOUCHED_VARS) delete process.env[k];
  const flags = freshRequire();
  assert.strictEqual(flags.COORDINATION_KERNEL, undefined, 'COORDINATION_KERNEL should not exist');
  assert.strictEqual(flags.COORDINATION_MEMBERSHIP, undefined, 'COORDINATION_MEMBERSHIP should not exist');
  assert.strictEqual(flags.COORDINATION_WORKERS, undefined, 'COORDINATION_WORKERS should not exist');
  assert.strictEqual(flags.COORDINATION_OWNERSHIP, undefined, 'COORDINATION_OWNERSHIP should not exist');
  assert.strictEqual(flags.IS_COORDINATOR, undefined, 'IS_COORDINATOR should not exist');
});

console.log(process.exitCode ? 'flags.js: FAILED' : 'flags.js: passed');
