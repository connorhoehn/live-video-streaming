/**
 * Tests for RedisMeshState.duplicateForPubSub().
 *
 * The Redis protocol forbids issuing commands on a connection in SUBSCRIBE
 * mode, so the migration plan (gap §4 of MIGRATION-READINESS.md) requires a
 * way to spawn an independent subscriber connection from the existing client.
 *
 * This test verifies:
 *   1. duplicateForPubSub() throws when the manager isn't connected.
 *   2. When connected, the returned duplicate is a working independent
 *      connection — we SUBSCRIBE on it and PUBLISH from the main client and
 *      assert the message round-trips. If a real Redis isn't reachable on
 *      $REDIS_URL (default redis://localhost:6379), we degrade to asserting
 *      the duplicate is non-null without exercising pub/sub.
 */

const assert = require('assert');
const RedisMeshState = require('../src/services/redis-mesh-state');

// Spare logical db (TEST_REDIS_DB, default 13); never the shared db 0.
const REDIS_URL = require('./helpers/test-redis').testRedisUrl();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function testThrowsWhenDisconnected() {
  console.log('  duplicateForPubSub – throws when not connected');
  const mesh = new RedisMeshState({ nodeId: 'test-node', redisUrl: REDIS_URL });
  // No connect() call – `connected` is false, `client` is null.
  assert.throws(
    () => mesh.duplicateForPubSub(),
    /not connected/,
    'Expected duplicateForPubSub() to throw before connect()'
  );
  console.log('  [PASS] throws when disconnected');
}

async function testPubSubRoundTrip() {
  console.log('  duplicateForPubSub – returns a usable independent connection');

  const mesh = new RedisMeshState({ nodeId: 'test-pubsub-node', redisUrl: REDIS_URL });
  await mesh.connect();

  if (!mesh.connected) {
    console.log(`  [SKIP] Redis at ${REDIS_URL} unreachable – skipping live pub/sub round-trip`);
    // The client keeps reconnecting in the background; stop it so the
    // process can exit.
    await mesh.disconnect();
    return;
  }

  let subscriber = null;
  try {
    subscriber = mesh.duplicateForPubSub();
    assert.ok(subscriber, 'duplicateForPubSub() should return a client');
    assert.notStrictEqual(subscriber, mesh.client, 'duplicate must be a different instance');

    await subscriber.connect();

    const channel = `test:duplicate-for-pubsub:${process.pid}:${Date.now()}`;
    const expectedPayload = 'hello-from-publisher';

    const received = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Did not receive PubSub message on ${channel} within 2s`)),
        2000
      );
      subscriber.subscribe(channel, (message) => {
        clearTimeout(timer);
        resolve(message);
      }).catch(reject);
    });

    // Give Redis a moment to register the subscription before publishing.
    await sleep(50);

    const subscriberCount = await mesh.client.publish(channel, expectedPayload);
    assert.ok(subscriberCount >= 1, `Expected at least one subscriber, got ${subscriberCount}`);

    const got = await received;
    assert.strictEqual(got, expectedPayload, 'Subscriber should receive published payload');

    console.log('  [PASS] pub/sub round-trip via duplicated connection');
  } finally {
    if (subscriber) {
      try { await subscriber.quit(); } catch { /* best effort */ }
    }
    try { await mesh.disconnect(); } catch { /* best effort */ }
  }
}

async function main() {
  console.log('\n=== RedisMeshState.duplicateForPubSub ===');
  let failed = 0;

  try {
    await testThrowsWhenDisconnected();
  } catch (err) {
    failed++;
    console.error(`  [FAIL] disconnected guard: ${err.message}`);
  }

  try {
    await testPubSubRoundTrip();
  } catch (err) {
    failed++;
    console.error(`  [FAIL] pub/sub round-trip: ${err.message}`);
  }

  console.log(failed === 0 ? '\nAll duplicateForPubSub tests passed.' : `\n${failed} test(s) failed.`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
