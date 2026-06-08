/**
 * Test: channelStore recording-profile resolution (Wave 3 / ADR-002)
 *
 * Verifies that decodeRecordingConfig + serializeRecordingConfig handle
 * both new profile-bearing rows AND pre-Wave-3 legacy flag-tuple rows,
 * and that the `resolved` view never gets persisted back to Redis.
 */

const assert = require('assert');
const path = require('path');

// channelStore exports both helpers via internal scope — re-require with
// the same cache to access the module-level functions through normal
// node module resolution. The helpers we want to exercise are exported
// indirectly by simulating the public API; we test via the class.

// Import the module under test. The helper functions live at the top
// of the file but are not exported. We exercise them through the
// public ChannelStore API by stubbing Redis.
const channelStorePath = path.resolve(__dirname, '..', 'src', 'services', 'channelStore.js');
delete require.cache[require.resolve(channelStorePath)];
const ChannelStore = require(channelStorePath);
const {
  resolveRecordingProfile,
  RECORDING_PROFILE_REGISTRY,
} = require('@connorhoehn/event-catalog');

// In-memory Redis stub. Records every hSet payload so we can assert
// what got persisted.
function mockRedis() {
  const data = new Map();
  const writes = [];
  return {
    connected: true,
    client: {
      hSet: async (key, fields) => {
        writes.push({ key, fields });
        const row = data.get(key) || {};
        Object.assign(row, fields);
        data.set(key, row);
      },
      hGetAll: async (key) => data.get(key) || null,
      set: async (k, v) => data.set(k, v),
      get: async (k) => data.get(k),
    },
    data,
    writes,
  };
}

async function runTests() {
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  test('create() with new recordingProfile field stores the profile id', async () => {
    const redis = mockRedis();
    const store = new ChannelStore({ redisMesh: redis });
    const ch = await store.create({
      name: 'test',
      recordingConfiguration: { enabled: true, recordingProfile: 'hangout' },
    });
    assert.strictEqual(ch.recordingConfiguration.recordingProfile, 'hangout');
    assert.ok(ch.recordingConfiguration.resolved, 'resolved view present on returned channel');
    assert.strictEqual(ch.recordingConfiguration.resolved.profile, 'hangout');
    assert.strictEqual(ch.recordingConfiguration.resolved.composePerPeer, true);
    assert.strictEqual(ch.recordingConfiguration.resolved.transcribe, true);
  });

  test('create() strips `resolved` view before persisting to Redis', async () => {
    const redis = mockRedis();
    const store = new ChannelStore({ redisMesh: redis });
    await store.create({
      name: 'test',
      recordingConfiguration: { enabled: true, recordingProfile: 'hangout' },
    });
    const stored = JSON.parse(redis.writes[0].fields.recordingConfiguration);
    assert.strictEqual(stored.resolved, undefined, '`resolved` field must not be persisted');
    assert.strictEqual(stored.recordingProfile, 'hangout');
  });

  test('create() with legacy composePerPeer+transcribe synthesizes hangout profile on read', async () => {
    const redis = mockRedis();
    const store = new ChannelStore({ redisMesh: redis });
    const ch = await store.create({
      name: 'test',
      recordingConfiguration: { enabled: true, composePerPeer: true, transcribe: true },
    });
    // resolved.profile is synthesized from the flag tuple
    assert.strictEqual(ch.recordingConfiguration.resolved.profile, 'hangout');
    // raw flags still present in the stored row (for one back-compat window)
    assert.strictEqual(ch.recordingConfiguration.composePerPeer, true);
    assert.strictEqual(ch.recordingConfiguration.transcribe, true);
  });

  test('create() with no recording fields → profile=none and recording effectively off', async () => {
    const redis = mockRedis();
    const store = new ChannelStore({ redisMesh: redis });
    const ch = await store.create({ name: 'test' });
    assert.strictEqual(ch.recordingConfiguration.resolved.profile, 'none');
    assert.strictEqual(ch.recordingConfiguration.resolved.composePerPeer, false);
    assert.strictEqual(ch.recordingConfiguration.resolved.transcribe, false);
  });

  test('create() with unknown recordingProfile string falls through to legacy synthesis', async () => {
    const redis = mockRedis();
    const store = new ChannelStore({ redisMesh: redis });
    const ch = await store.create({
      name: 'test',
      recordingConfiguration: { enabled: true, recordingProfile: 'masterclass', composePerPeer: true, transcribe: true },
    });
    // Unknown profile is stripped, legacy flags drive synthesis
    assert.strictEqual(ch.recordingConfiguration.recordingProfile, 'hangout');
  });

  test('setRecordingConfiguration() updates profile without losing the new resolved view', async () => {
    const redis = mockRedis();
    const store = new ChannelStore({ redisMesh: redis });
    await store.create({
      name: 'test',
      recordingConfiguration: { enabled: true, recordingProfile: 'hangout' },
    });
    const arn = Array.from(redis.data.keys()).find((k) => k.startsWith('channel:')).slice('channel:'.length);
    const updated = await store.setRecordingConfiguration(arn, {
      enabled: true,
      recordingProfile: 'broadcast',
    });
    assert.strictEqual(updated.recordingConfiguration.recordingProfile, 'broadcast');
    assert.strictEqual(updated.recordingConfiguration.resolved.composePerPeer, false);
    assert.strictEqual(updated.recordingConfiguration.resolved.transcribe, false);
    assert.strictEqual(updated.recordingConfiguration.resolved.destination, 's3');
  });

  test('resolveRecordingProfile end-to-end registry match', () => {
    // Sanity: each profile id's resolved view matches the registry entry
    for (const profileId of Object.keys(RECORDING_PROFILE_REGISTRY)) {
      const expanded = resolveRecordingProfile({ recordingProfile: profileId });
      assert.deepStrictEqual(expanded, RECORDING_PROFILE_REGISTRY[profileId], `mismatch for ${profileId}`);
    }
  });

  let pass = 0;
  let fail = 0;
  for (const t of tests) {
    try {
      await t.fn();
      pass++;
      console.log(`  ✓ ${t.name}`);
    } catch (e) {
      fail++;
      console.error(`  ✗ ${t.name}`);
      console.error(`    ${e.message}`);
    }
  }
  console.log(`\n${pass}/${tests.length} passed`);
  if (fail > 0) process.exit(1);
}

runTests().catch((e) => {
  console.error(e);
  process.exit(1);
});
