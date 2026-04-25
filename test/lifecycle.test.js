/**
 * Unit tests for src/cluster/lifecycle.js — graceful drain on SIGTERM.
 *
 * Runs without external services (no Redis, no mediasoup). Mocks
 * channelOwnership.list()/release() and recordingManager.activeCount() to
 * cover the contract documented in MIGRATION-READINESS.md §3:
 *   - draining flag flips before any release work
 *   - every owned ARN gets release()d
 *   - drain returns when activeCount() reaches 0, or on timeout
 *
 * Run: node test/lifecycle.test.js
 */

const assert = require('assert');
const lifecycle = require('../src/cluster/lifecycle');

function makeOwnership(arns) {
  const released = [];
  return {
    arns,
    released,
    list: () => arns.slice(),
    release: async (arn) => {
      released.push(arn);
      return true;
    },
  };
}

async function testReleasesEveryOwnedArn() {
  lifecycle._resetForTests();
  assert.strictEqual(lifecycle.isDraining(), false, 'precondition: not draining');

  const channelOwnership = makeOwnership(['arn:1', 'arn:2']);
  const result = await lifecycle.gracefulShutdown(
    { channelOwnership },
    { drainTimeoutMs: 100, pollIntervalMs: 10 }
  );

  assert.strictEqual(lifecycle.isDraining(), true, 'draining flag should be set');
  assert.deepStrictEqual(
    channelOwnership.released.sort(),
    ['arn:1', 'arn:2'],
    'release() should have been called once per owned ARN'
  );
  assert.strictEqual(result.released, 2);
  assert.strictEqual(result.timedOut, false);
  console.log('  ✓ releases every owned ARN and sets draining flag');
}

async function testFlagSetBeforeReleases() {
  lifecycle._resetForTests();

  let observedDuringRelease = null;
  const channelOwnership = {
    list: () => ['arn:flag-check'],
    release: async () => {
      observedDuringRelease = lifecycle.isDraining();
      return true;
    },
  };

  await lifecycle.gracefulShutdown(
    { channelOwnership },
    { drainTimeoutMs: 50, pollIntervalMs: 10 }
  );

  assert.strictEqual(
    observedDuringRelease,
    true,
    'isDraining() must already be true when release() is called'
  );
  console.log('  ✓ draining flag is set before release() runs');
}

async function testWaitsForRecordingsToFinish() {
  lifecycle._resetForTests();

  const channelOwnership = makeOwnership([]);
  let count = 2;
  const recordingManager = {
    activeCount: () => count,
  };

  // Knock the count to 0 after ~30ms — drain should observe this on its
  // next poll and return without timing out.
  setTimeout(() => { count = 0; }, 30);

  const start = Date.now();
  const result = await lifecycle.gracefulShutdown(
    { channelOwnership, recordingManager },
    { drainTimeoutMs: 1000, pollIntervalMs: 10 }
  );
  const elapsed = Date.now() - start;

  assert.strictEqual(result.timedOut, false, 'should not have timed out');
  assert.strictEqual(result.recordingsRemaining, 0);
  assert.ok(elapsed < 500, `drain should return promptly once count hits 0 (took ${elapsed}ms)`);
  console.log('  ✓ waits for activeCount() to reach 0 then returns');
}

async function testTimesOutWhenRecordingsHang() {
  lifecycle._resetForTests();

  const channelOwnership = makeOwnership([]);
  const recordingManager = {
    activeCount: () => 5, // never drops
  };

  const start = Date.now();
  const result = await lifecycle.gracefulShutdown(
    { channelOwnership, recordingManager },
    { drainTimeoutMs: 60, pollIntervalMs: 10 }
  );
  const elapsed = Date.now() - start;

  assert.strictEqual(result.timedOut, true, 'should have timed out');
  assert.strictEqual(result.recordingsRemaining, 5);
  assert.ok(elapsed >= 60, `should respect drainTimeoutMs (took ${elapsed}ms)`);
  assert.ok(elapsed < 200, `should not block much beyond drainTimeoutMs (took ${elapsed}ms)`);
  console.log('  ✓ times out cleanly when recordings never finish');
}

async function testWorksWithoutRecordingManager() {
  // Coordinator pods don't run RecordingManager. The drain path must still
  // complete — no crash on missing dep.
  lifecycle._resetForTests();
  const channelOwnership = makeOwnership(['arn:only']);
  const result = await lifecycle.gracefulShutdown(
    { channelOwnership },
    { drainTimeoutMs: 50, pollIntervalMs: 10 }
  );
  assert.strictEqual(result.released, 1);
  assert.strictEqual(result.timedOut, false);
  console.log('  ✓ tolerates missing recordingManager');
}

async function testReleaseFailureDoesNotAbort() {
  // One bad release() shouldn't take the rest of the drain down with it.
  lifecycle._resetForTests();
  const released = [];
  const channelOwnership = {
    list: () => ['arn:good', 'arn:bad', 'arn:also-good'],
    release: async (arn) => {
      if (arn === 'arn:bad') throw new Error('redis blew up');
      released.push(arn);
      return true;
    },
  };

  const result = await lifecycle.gracefulShutdown(
    { channelOwnership },
    { drainTimeoutMs: 50, pollIntervalMs: 10 }
  );
  assert.deepStrictEqual(released.sort(), ['arn:also-good', 'arn:good']);
  assert.strictEqual(result.released, 2);
  console.log('  ✓ continues releasing other ARNs when one release() throws');
}

(async () => {
  console.log('lifecycle.gracefulShutdown:');
  try {
    await testReleasesEveryOwnedArn();
    await testFlagSetBeforeReleases();
    await testWaitsForRecordingsToFinish();
    await testTimesOutWhenRecordingsHang();
    await testWorksWithoutRecordingManager();
    await testReleaseFailureDoesNotAbort();
    console.log('\nAll lifecycle tests passed.');
    process.exit(0);
  } catch (err) {
    console.error('\nTest failure:', err);
    process.exit(1);
  }
})();
