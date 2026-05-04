/**
 * Unit tests for src/utils/http.js — CircuitBreaker + retryOperation.
 *
 * Validates:
 *   1. CircuitBreaker state transitions (CLOSED → OPEN → HALF_OPEN → CLOSED)
 *   2. Failure threshold enforcement
 *   3. Reset timeout behavior
 *   4. canRequest() logic across states
 *   5. recordSuccess() / recordFailure() state updates
 *   6. getState() and getStats() output
 *   7. retryOperation success after retries
 *   8. retryOperation exhaustion (maxRetries)
 *   9. retryOperation exponential backoff delays
 *
 * hub#936
 */

const assert = require('assert');

// ── Tests ────────────────────────────────────────────────────────────────────

async function run() {
  // Import a fresh copy each time to avoid cross-test state pollution
  const getHttpUtils = () => {
    delete require.cache[require.resolve('../src/utils/http.js')];
    return require('../src/utils/http.js');
  };

  console.log('  ✓ CircuitBreaker starts in CLOSED state');
  {
    const { CircuitBreaker } = getHttpUtils();
    const cb = new CircuitBreaker();
    assert.strictEqual(cb.getState('service-a'), 'CLOSED');
    assert.strictEqual(cb.canRequest('service-a'), true);
  }

  console.log('  ✓ CircuitBreaker transitions CLOSED → OPEN after failure threshold');
  {
    const { CircuitBreaker } = getHttpUtils();
    const cb = new CircuitBreaker({ failureThreshold: 3, resetTimeout: 5000 });
    cb.recordFailure('service-b');
    assert.strictEqual(cb.getState('service-b'), 'CLOSED');
    cb.recordFailure('service-b');
    assert.strictEqual(cb.getState('service-b'), 'CLOSED');
    cb.recordFailure('service-b'); // 3rd failure → OPEN
    assert.strictEqual(cb.getState('service-b'), 'OPEN');
    assert.strictEqual(cb.canRequest('service-b'), false);
  }

  console.log('  ✓ CircuitBreaker OPEN blocks requests within resetTimeout');
  {
    const { CircuitBreaker } = getHttpUtils();
    const cb = new CircuitBreaker({ failureThreshold: 2, resetTimeout: 1000 });
    cb.recordFailure('service-c');
    cb.recordFailure('service-c'); // → OPEN
    assert.strictEqual(cb.getState('service-c'), 'OPEN');
    assert.strictEqual(cb.canRequest('service-c'), false);
    // Immediately retry → still blocked
    assert.strictEqual(cb.canRequest('service-c'), false);
  }

  console.log('  ✓ CircuitBreaker OPEN → HALF_OPEN after resetTimeout');
  {
    const { CircuitBreaker } = getHttpUtils();
    const cb = new CircuitBreaker({ failureThreshold: 2, resetTimeout: 50 });
    cb.recordFailure('service-d');
    cb.recordFailure('service-d'); // → OPEN
    assert.strictEqual(cb.getState('service-d'), 'OPEN');
    assert.strictEqual(cb.canRequest('service-d'), false);
    // Wait for resetTimeout to elapse
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.strictEqual(cb.canRequest('service-d'), true); // Transitions to HALF_OPEN
    assert.strictEqual(cb.getState('service-d'), 'HALF_OPEN');
  }

  console.log('  ✓ CircuitBreaker HALF_OPEN → CLOSED on success');
  {
    const { CircuitBreaker } = getHttpUtils();
    const cb = new CircuitBreaker({ failureThreshold: 2, resetTimeout: 50 });
    cb.recordFailure('service-e');
    cb.recordFailure('service-e'); // → OPEN
    await new Promise(resolve => setTimeout(resolve, 60));
    cb.canRequest('service-e'); // → HALF_OPEN
    assert.strictEqual(cb.getState('service-e'), 'HALF_OPEN');
    cb.recordSuccess('service-e'); // → CLOSED
    assert.strictEqual(cb.getState('service-e'), 'CLOSED');
    const stats = cb.getStats();
    assert.strictEqual(stats['service-e'].failures, 0);
  }

  console.log('  ✓ CircuitBreaker HALF_OPEN → OPEN on failure');
  {
    const { CircuitBreaker } = getHttpUtils();
    const cb = new CircuitBreaker({ failureThreshold: 2, resetTimeout: 50 });
    cb.recordFailure('service-f');
    cb.recordFailure('service-f'); // → OPEN
    await new Promise(resolve => setTimeout(resolve, 60));
    cb.canRequest('service-f'); // → HALF_OPEN
    assert.strictEqual(cb.getState('service-f'), 'HALF_OPEN');
    cb.recordFailure('service-f'); // → OPEN again
    assert.strictEqual(cb.getState('service-f'), 'OPEN');
    assert.strictEqual(cb.canRequest('service-f'), false);
  }

  console.log('  ✓ CircuitBreaker recordSuccess resets failures counter');
  {
    const { CircuitBreaker } = getHttpUtils();
    const cb = new CircuitBreaker({ failureThreshold: 3 });
    cb.recordFailure('service-g');
    cb.recordFailure('service-g');
    const stats1 = cb.getStats();
    assert.strictEqual(stats1['service-g'].failures, 2);
    cb.recordSuccess('service-g');
    const stats2 = cb.getStats();
    assert.strictEqual(stats2['service-g'].failures, 0);
    assert.strictEqual(cb.getState('service-g'), 'CLOSED');
  }

  console.log('  ✓ CircuitBreaker getStats returns all circuits');
  {
    const { CircuitBreaker } = getHttpUtils();
    const cb = new CircuitBreaker();
    cb.recordFailure('svc-1');
    cb.recordFailure('svc-2');
    cb.recordFailure('svc-2');
    const stats = cb.getStats();
    assert.strictEqual(stats['svc-1'].failures, 1);
    assert.strictEqual(stats['svc-2'].failures, 2);
    assert.strictEqual(stats['svc-1'].state, 'CLOSED');
    assert.ok(stats['svc-1'].lastFailureTime > 0);
  }

  console.log('  ✓ CircuitBreaker isolates circuits by key');
  {
    const { CircuitBreaker } = getHttpUtils();
    const cb = new CircuitBreaker({ failureThreshold: 2 });
    cb.recordFailure('svc-x');
    cb.recordFailure('svc-x'); // → OPEN
    assert.strictEqual(cb.getState('svc-x'), 'OPEN');
    assert.strictEqual(cb.getState('svc-y'), 'CLOSED'); // Different key, unaffected
    assert.strictEqual(cb.canRequest('svc-y'), true);
  }

  console.log('  ✓ retryOperation succeeds on first attempt');
  {
    const { retryOperation } = getHttpUtils();
    let callCount = 0;
    const op = async () => {
      callCount++;
      return 'success';
    };
    const result = await retryOperation(op, 3, 10);
    assert.strictEqual(result, 'success');
    assert.strictEqual(callCount, 1);
  }

  console.log('  ✓ retryOperation succeeds after retries');
  {
    const { retryOperation } = getHttpUtils();
    let callCount = 0;
    const op = async () => {
      callCount++;
      if (callCount < 3) throw new Error('fail');
      return 'success';
    };
    const result = await retryOperation(op, 5, 10);
    assert.strictEqual(result, 'success');
    assert.strictEqual(callCount, 3);
  }

  console.log('  ✓ retryOperation exhausts maxRetries and throws');
  {
    const { retryOperation } = getHttpUtils();
    let callCount = 0;
    const op = async () => {
      callCount++;
      throw new Error('always fail');
    };
    let caughtError = null;
    try {
      await retryOperation(op, 3, 10);
    } catch (err) {
      caughtError = err;
    }
    assert.ok(caughtError);
    assert.strictEqual(caughtError.message, 'always fail');
    assert.strictEqual(callCount, 3);
  }

  console.log('  ✓ retryOperation applies exponential backoff delays');
  {
    const { retryOperation } = getHttpUtils();
    const delays = [];
    let callCount = 0;
    const op = async () => {
      const now = Date.now();
      if (callCount > 0) delays.push(now - lastCallTime);
      lastCallTime = now;
      callCount++;
      if (callCount < 4) throw new Error('fail');
      return 'done';
    };
    let lastCallTime = Date.now();
    await retryOperation(op, 5, 50); // 50ms base delay
    // Expect delays roughly: 50ms (attempt 1), 100ms (attempt 2), 150ms (attempt 3)
    assert.strictEqual(delays.length, 3);
    assert.ok(delays[0] >= 45 && delays[0] < 70, `First delay ${delays[0]}ms should be ~50ms`);
    assert.ok(delays[1] >= 95 && delays[1] < 120, `Second delay ${delays[1]}ms should be ~100ms`);
    assert.ok(delays[2] >= 145 && delays[2] < 170, `Third delay ${delays[2]}ms should be ~150ms`);
  }

  console.log('  ✓ retryOperation default maxRetries is 3');
  {
    const { retryOperation } = getHttpUtils();
    let callCount = 0;
    const op = async () => {
      callCount++;
      throw new Error('fail');
    };
    try {
      await retryOperation(op); // No maxRetries param → default 3
    } catch (err) {
      // Expected
    }
    assert.strictEqual(callCount, 3);
  }

  console.log('  ✓ retryOperation default delay is 1000ms');
  {
    const { retryOperation } = getHttpUtils();
    const delays = [];
    let callCount = 0;
    const op = async () => {
      const now = Date.now();
      if (callCount > 0) delays.push(now - lastCallTime);
      lastCallTime = now;
      callCount++;
      if (callCount < 3) throw new Error('fail');
      return 'done';
    };
    let lastCallTime = Date.now();
    await retryOperation(op, 3); // No delay param → default 1000ms
    // Expect delays roughly: 1000ms (attempt 1), 2000ms (attempt 2)
    assert.strictEqual(delays.length, 2);
    assert.ok(delays[0] >= 950 && delays[0] < 1100, `First delay ${delays[0]}ms should be ~1000ms`);
    assert.ok(delays[1] >= 1950 && delays[1] < 2100, `Second delay ${delays[1]}ms should be ~2000ms`);
  }

  console.log('utils-http.js: passed');
}

run().then(() => {
  console.log('\n========================================');
  console.log('Results: 1/1 passed');
  console.log('========================================');
  process.exit(0);
}).catch(err => {
  console.error('utils-http.js test failed:', err);
  process.exit(1);
});
