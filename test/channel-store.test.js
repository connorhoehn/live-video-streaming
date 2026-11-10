/**
 * ChannelStore unit tests (hub#492, self-driven).
 *
 * Covers:
 *   - create() with channel metadata, recordingConfiguration, thumbnailConfig
 *   - get() and normalizeChannel() decoding
 *   - list() omitting streamKey from results
 *   - delete() cleanup (channel + streamkey reverse index)
 *   - rotateKey() generating new streamKey and updating indexes
 *   - resolveByKey() reverse lookup for RTMP/WHIP ingest auth
 *   - setWebhookUrl(), setRecordingConfiguration(), setThumbnailConfig()
 *   - Configuration JSON encoding/decoding edge cases
 */

'use strict';

const assert = require('assert');

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

// Mock Redis client
function mockRedisClient() {
  const store = new Map();
  return {
    async hSet(key, fields) {
      if (!store.has(key)) store.set(key, {});
      const hash = store.get(key);
      Object.assign(hash, fields);
    },
    async hGetAll(key) {
      const hash = store.get(key);
      if (!hash) return {};
      return { ...hash };
    },
    async set(key, value) {
      store.set(key, value);
    },
    async get(key) {
      return store.get(key) || null;
    },
    async del(key) {
      store.delete(key);
    },
    async keys(pattern) {
      const all = [];
      for (const k of store.keys()) {
        if (pattern === 'channel:*' && k.startsWith('channel:')) all.push(k);
        else if (pattern === '*') all.push(k);
      }
      return all;
    },
    _store: store
  };
}

function mockRedisMesh() {
  const client = mockRedisClient();
  return { client, connected: true };
}

async function testCreateChannel() {
  delete require.cache[require.resolve('../src/services/channelStore')];
  const ChannelStore = require('../src/services/channelStore');

  const redisMesh = mockRedisMesh();
  const store = new ChannelStore({
    redisMesh,
    ingestEndpoint: 'http://ingest.example:1935',
    playbackBase: 'http://playback.example'
  });

  const ch = await store.create({
    name: 'test-channel',
    webhookUrl: 'http://webhooks.example/notify',
    recordingConfiguration: { enabled: true, destination: 's3', s3: { bucket: 'recordings' } },
    thumbnailConfig: { enabled: true, intervalSeconds: 15 }
  });

  assert.ok(ch.arn.startsWith('arn:local:ivs:channel/'), 'arn should have correct prefix');
  assert.strictEqual(ch.name, 'test-channel');
  assert.ok(ch.streamKey.startsWith('sk_'), 'streamKey should start with sk_');
  assert.ok(ch.createdAt, 'should have createdAt timestamp');
  assert.strictEqual(ch.webhookUrl, 'http://webhooks.example/notify');

  // Check that URLs are constructed correctly
  assert.ok(ch.ingestEndpoint.includes('/whip'), 'ingestEndpoint should include /whip');
  assert.ok(ch.playbackUrl.includes('/whep'), 'playbackUrl should include /whep');

  // Check configuration objects are decoded
  assert.strictEqual(ch.recordingConfiguration.enabled, true);
  assert.strictEqual(ch.recordingConfiguration.destination, 's3');
  assert.deepStrictEqual(ch.recordingConfiguration.s3, { bucket: 'recordings' });
  assert.strictEqual(ch.thumbnailConfig.enabled, true);
  assert.strictEqual(ch.thumbnailConfig.intervalSeconds, 15);

  // Check Redis persistence
  const redisData = await redisMesh.client.hGetAll(`channel:${ch.arn}`);
  assert.strictEqual(redisData.arn, ch.arn);
  assert.strictEqual(redisData.name, 'test-channel');

  // Check streamKey reverse index
  const resolvedArn = await redisMesh.client.get(`streamkey:${ch.streamKey}`);
  assert.strictEqual(resolvedArn, ch.arn, 'streamKey should resolve to arn');
}

async function testGetChannel() {
  delete require.cache[require.resolve('../src/services/channelStore')];
  const ChannelStore = require('../src/services/channelStore');

  const redisMesh = mockRedisMesh();
  const store = new ChannelStore({ redisMesh, ingestEndpoint: 'http://local', playbackBase: 'http://local' });

  const created = await store.create({ name: 'get-test' });
  const fetched = await store.get(created.arn);

  assert.strictEqual(fetched.arn, created.arn);
  assert.strictEqual(fetched.name, 'get-test');
  assert.strictEqual(fetched.streamKey, created.streamKey);

  // Get non-existent channel should return null
  const missing = await store.get('arn:local:ivs:channel/nonexistent');
  assert.strictEqual(missing, null);
}

async function testListChannels() {
  delete require.cache[require.resolve('../src/services/channelStore')];
  const ChannelStore = require('../src/services/channelStore');

  const redisMesh = mockRedisMesh();
  const store = new ChannelStore({ redisMesh, ingestEndpoint: 'http://local', playbackBase: 'http://local' });

  const ch1 = await store.create({ name: 'channel-1' });
  const ch2 = await store.create({ name: 'channel-2' });

  const list = await store.list();
  assert.strictEqual(list.length, 2, 'should list 2 channels');

  // streamKey should be omitted from list view
  for (const ch of list) {
    assert.strictEqual(ch.streamKey, undefined, 'streamKey should not appear in list()');
    assert.ok(ch.arn, 'arn should be present');
    assert.ok(ch.name, 'name should be present');
  }

  const names = list.map(c => c.name).sort();
  assert.deepStrictEqual(names, ['channel-1', 'channel-2']);

  const arns = list.map(c => c.arn).sort();
  assert.deepStrictEqual(arns, [ch1.arn, ch2.arn].sort(), 'list() should return the created channels');
}

async function testDeleteChannel() {
  delete require.cache[require.resolve('../src/services/channelStore')];
  const ChannelStore = require('../src/services/channelStore');

  const redisMesh = mockRedisMesh();
  const store = new ChannelStore({ redisMesh, ingestEndpoint: 'http://local', playbackBase: 'http://local' });

  const ch = await store.create({ name: 'to-delete' });
  const streamKey = ch.streamKey;

  // Verify channel and streamKey exist
  const before = await store.get(ch.arn);
  assert.ok(before, 'channel should exist before delete');
  const keyBefore = await redisMesh.client.get(`streamkey:${streamKey}`);
  assert.strictEqual(keyBefore, ch.arn, 'streamKey should resolve before delete');

  const deleted = await store.delete(ch.arn);
  assert.strictEqual(deleted, true, 'delete should return true for existing channel');

  // Verify cleanup
  const after = await store.get(ch.arn);
  assert.strictEqual(after, null, 'channel should not exist after delete');
  const keyAfter = await redisMesh.client.get(`streamkey:${streamKey}`);
  assert.strictEqual(keyAfter, null, 'streamKey should not resolve after delete');

  // Delete non-existent channel should return false
  const deleted2 = await store.delete('arn:local:ivs:channel/nonexistent');
  assert.strictEqual(deleted2, false, 'delete should return false for non-existent channel');
}

async function testRotateKey() {
  delete require.cache[require.resolve('../src/services/channelStore')];
  const ChannelStore = require('../src/services/channelStore');

  const redisMesh = mockRedisMesh();
  const store = new ChannelStore({ redisMesh, ingestEndpoint: 'http://local', playbackBase: 'http://local' });

  const ch = await store.create({ name: 'rotate-test' });
  const oldKey = ch.streamKey;

  // Verify old key resolves
  const oldResolved = await store.resolveByKey(oldKey);
  assert.strictEqual(oldResolved.arn, ch.arn, 'old key should resolve before rotation');

  const rotated = await store.rotateKey(ch.arn);
  assert.ok(rotated, 'rotateKey should return updated channel');
  assert.strictEqual(rotated.arn, ch.arn, 'arn should remain same');
  assert.notStrictEqual(rotated.streamKey, oldKey, 'streamKey should be different after rotation');
  assert.ok(rotated.streamKey.startsWith('sk_'), 'new streamKey should have correct prefix');

  // Old key should no longer resolve
  const oldAfter = await store.resolveByKey(oldKey);
  assert.strictEqual(oldAfter, null, 'old key should not resolve after rotation');

  // New key should resolve
  const newResolved = await store.resolveByKey(rotated.streamKey);
  assert.strictEqual(newResolved.arn, ch.arn, 'new key should resolve to same arn');
}

async function testResolveByKey() {
  delete require.cache[require.resolve('../src/services/channelStore')];
  const ChannelStore = require('../src/services/channelStore');

  const redisMesh = mockRedisMesh();
  const store = new ChannelStore({ redisMesh, ingestEndpoint: 'http://local', playbackBase: 'http://local' });

  const ch = await store.create({ name: 'resolve-test' });

  // Resolve by valid key
  const resolved = await store.resolveByKey(ch.streamKey);
  assert.ok(resolved, 'should resolve valid streamKey');
  assert.strictEqual(resolved.arn, ch.arn);
  assert.strictEqual(resolved.name, 'resolve-test');

  // Resolve by invalid key
  const invalid = await store.resolveByKey('sk_invalid_key_not_in_redis');
  assert.strictEqual(invalid, null, 'should return null for unknown streamKey');
}

async function testSetWebhookUrl() {
  delete require.cache[require.resolve('../src/services/channelStore')];
  const ChannelStore = require('../src/services/channelStore');

  const redisMesh = mockRedisMesh();
  const store = new ChannelStore({ redisMesh, ingestEndpoint: 'http://local', playbackBase: 'http://local' });

  const ch = await store.create({ name: 'webhook-test', webhookUrl: 'http://old.example/hook' });
  assert.strictEqual(ch.webhookUrl, 'http://old.example/hook');

  const updated = await store.setWebhookUrl(ch.arn, 'http://new.example/webhook');
  assert.strictEqual(updated.webhookUrl, 'http://new.example/webhook');

  // Verify persisted
  const fetched = await store.get(ch.arn);
  assert.strictEqual(fetched.webhookUrl, 'http://new.example/webhook');

  // Set to null clears it
  const cleared = await store.setWebhookUrl(ch.arn, null);
  assert.strictEqual(cleared.webhookUrl, '');
}

async function testSetRecordingConfiguration() {
  delete require.cache[require.resolve('../src/services/channelStore')];
  const ChannelStore = require('../src/services/channelStore');

  const redisMesh = mockRedisMesh();
  const store = new ChannelStore({ redisMesh, ingestEndpoint: 'http://local', playbackBase: 'http://local' });

  const ch = await store.create({ name: 'rec-test' });
  // Default recording config (enabled:true per DEFAULT_RECORDING_CONFIG)
  assert.strictEqual(ch.recordingConfiguration.enabled, true);
  assert.strictEqual(ch.recordingConfiguration.destination, 'local');

  const updated = await store.setRecordingConfiguration(ch.arn, {
    enabled: true,
    destination: 's3',
    s3: { bucket: 'my-recordings', region: 'us-west-2' }
  });

  assert.strictEqual(updated.recordingConfiguration.enabled, true);
  assert.strictEqual(updated.recordingConfiguration.destination, 's3');
  assert.deepStrictEqual(updated.recordingConfiguration.s3, { bucket: 'my-recordings', region: 'us-west-2' });

  // Verify persisted and decoded correctly
  const fetched = await store.get(ch.arn);
  assert.strictEqual(fetched.recordingConfiguration.enabled, true);
  assert.strictEqual(fetched.recordingConfiguration.s3.bucket, 'my-recordings');
}

async function testSetThumbnailConfig() {
  delete require.cache[require.resolve('../src/services/channelStore')];
  const ChannelStore = require('../src/services/channelStore');

  const redisMesh = mockRedisMesh();
  const store = new ChannelStore({ redisMesh, ingestEndpoint: 'http://local', playbackBase: 'http://local' });

  const ch = await store.create({ name: 'thumb-test' });
  // Default thumbnail config
  assert.strictEqual(ch.thumbnailConfig.enabled, true);
  assert.strictEqual(ch.thumbnailConfig.intervalSeconds, 10);

  const updated = await store.setThumbnailConfig(ch.arn, { enabled: false, intervalSeconds: 30 });
  assert.strictEqual(updated.thumbnailConfig.enabled, false);
  assert.strictEqual(updated.thumbnailConfig.intervalSeconds, 30);

  const fetched = await store.get(ch.arn);
  assert.strictEqual(fetched.thumbnailConfig.enabled, false);
  assert.strictEqual(fetched.thumbnailConfig.intervalSeconds, 30);
}

async function testConfigurationEncodingEdgeCases() {
  delete require.cache[require.resolve('../src/services/channelStore')];
  const ChannelStore = require('../src/services/channelStore');

  const redisMesh = mockRedisMesh();
  const store = new ChannelStore({ redisMesh, ingestEndpoint: 'http://local', playbackBase: 'http://local' });

  // Create with invalid JSON in recordingConfiguration (should fall back to defaults)
  const arn = 'arn:local:ivs:channel/test-edge-case';
  await redisMesh.client.hSet(`channel:${arn}`, {
    arn,
    name: 'edge-case',
    streamKey: 'sk_test',
    createdAt: new Date().toISOString(),
    ingestEndpoint: 'http://local/ingest',
    playbackUrl: 'http://local/playback',
    webhookUrl: '',
    recordingConfiguration: '{invalid json',
    thumbnailConfig: 'also invalid'
  });

  const ch = await store.get(arn);
  assert.ok(ch, 'should decode despite invalid JSON');
  // Should fall back to defaults (enabled:true per DEFAULT_RECORDING_CONFIG)
  assert.strictEqual(ch.recordingConfiguration.enabled, true);
  assert.strictEqual(ch.recordingConfiguration.destination, 'local');
  assert.strictEqual(ch.thumbnailConfig.enabled, true);
  assert.strictEqual(ch.thumbnailConfig.intervalSeconds, 10);

  // Create channel with no configuration fields — should get defaults
  const ch2 = await store.create({ name: 'no-config' });
  assert.strictEqual(ch2.recordingConfiguration.enabled, true);
  assert.strictEqual(ch2.thumbnailConfig.enabled, true);
  assert.strictEqual(ch2.thumbnailConfig.intervalSeconds, 10);
}

async function testDisconnectedRedis() {
  delete require.cache[require.resolve('../src/services/channelStore')];
  const ChannelStore = require('../src/services/channelStore');

  const redisMesh = { client: mockRedisClient(), connected: false };
  const store = new ChannelStore({ redisMesh, ingestEndpoint: 'http://local', playbackBase: 'http://local' });

  // All operations should handle disconnected Redis gracefully
  let threw = false;
  try {
    await store.create({ name: 'will-fail' });
  } catch (err) {
    threw = true;
    assert.strictEqual(err.message, 'Redis not connected');
  }
  assert.ok(threw, 'create should throw when Redis disconnected');

  const ch = await store.get('arn:any');
  assert.strictEqual(ch, null, 'get should return null when disconnected');

  const list = await store.list();
  assert.deepStrictEqual(list, [], 'list should return empty array when disconnected');

  const deleted = await store.delete('arn:any');
  assert.strictEqual(deleted, false, 'delete should return false when disconnected');

  const resolved = await store.resolveByKey('sk_any');
  assert.strictEqual(resolved, null, 'resolveByKey should return null when disconnected');
}

/**
 * decodeRecordingConfig copies only ALLOWED_RECORDING_KEYS, so a config field
 * that is not listed is dropped on write WITHOUT ERROR. That is how a policy
 * can look wired end to end — set by the caller, unit-tested in the consumer —
 * and still never arrive.
 *
 * `startWhenParticipants` is what makes a 1:1 call wait for the callee instead
 * of recording the ringing, so losing it silently is the whole bug coming back.
 */
async function testStartWhenParticipantsPersists() {
  const ChannelStore = require('../src/services/channelStore');
  const store = new ChannelStore({
    redisMesh: mockRedisMesh(),
    ingestEndpoint: 'http://ingest.example:1935',
    playbackBase: 'http://playback.example',
  });

  const ch = await store.create({
    name: 'dm-channel',
    recordingConfiguration: { enabled: true, destination: 'local', startWhenParticipants: 2 },
  });
  assert.strictEqual(ch.recordingConfiguration.startWhenParticipants, 2,
    'startWhenParticipants must survive create()');

  const read = await store.get(ch.arn);
  assert.strictEqual(read.recordingConfiguration.startWhenParticipants, 2,
    'startWhenParticipants must survive a round-trip through Redis');

  // Absent stays absent — a broadcast must not inherit a threshold.
  const plain = await store.create({
    name: 'broadcast-channel',
    recordingConfiguration: { enabled: true, destination: 'local' },
  });
  assert.strictEqual(plain.recordingConfiguration.startWhenParticipants, undefined,
    'channels that did not ask for a threshold must not get one');
}

async function main() {
  console.log('\n=== ChannelStore tests (hub#492, self-driven) ===');
  const results = [];
  results.push(await runTest('create channel with full configuration', testCreateChannel));
  results.push(await runTest('get channel by arn', testGetChannel));
  results.push(await runTest('list channels (omits streamKey)', testListChannels));
  results.push(await runTest('delete channel and streamKey index', testDeleteChannel));
  results.push(await runTest('rotateKey generates new streamKey', testRotateKey));
  results.push(await runTest('resolveByKey reverse lookup', testResolveByKey));
  results.push(await runTest('setWebhookUrl updates webhook', testSetWebhookUrl));
  results.push(await runTest('startWhenParticipants survives the recording-config allow-list', testStartWhenParticipantsPersists));
  results.push(await runTest('setRecordingConfiguration updates recording config', testSetRecordingConfiguration));
  results.push(await runTest('setThumbnailConfig updates thumbnail config', testSetThumbnailConfig));
  results.push(await runTest('configuration encoding edge cases (invalid JSON)', testConfigurationEncodingEdgeCases));
  results.push(await runTest('disconnected Redis graceful failures', testDisconnectedRedis));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
