/**
 * Test: CircuitBreaker (http utils)
 *
 * Verifies circuit breaker state transitions and resilience patterns for
 * outbound HTTP requests. Tests cover CLOSED → OPEN → HALF_OPEN transitions,
 * failure thresholds, and independent circuit management per endpoint.
 */

const assert = require('assert');
const { CircuitBreaker } = require('../src/utils/http');

// Mock Date.now for time-based tests
let mockNow = Date.now();
function setMockTime(timestamp) {
  mockNow = timestamp;
  Date.now = () => mockNow;
}

function restoreTime() {
  Date.now = Date.now.bind(Date);
}

// Test: Initial state is CLOSED
function testInitialState() {
  console.log('🔍 Testing: initial state is CLOSED');

  const cb = new CircuitBreaker({ failureThreshold: 3, resetTimeout: 10000 });

  assert.strictEqual(cb.canRequest('service-a'), true, 'should allow requests when CLOSED');
  assert.strictEqual(cb.getState('service-a'), 'CLOSED', 'initial state should be CLOSED');

  console.log('✅ initial state works');
}

// Test: Circuit opens after threshold failures
function testCircuitOpens() {
  console.log('🔍 Testing: circuit opens after threshold failures');

  const cb = new CircuitBreaker({ failureThreshold: 3, resetTimeout: 10000 });
  const key = 'service-b';

  // Record failures up to threshold
  cb.recordFailure(key);
  assert.strictEqual(cb.getState(key), 'CLOSED', 'should remain CLOSED after 1 failure');

  cb.recordFailure(key);
  assert.strictEqual(cb.getState(key), 'CLOSED', 'should remain CLOSED after 2 failures');

  cb.recordFailure(key);
  assert.strictEqual(cb.getState(key), 'OPEN', 'should OPEN after 3 failures (threshold)');

  // Requests should be blocked
  assert.strictEqual(cb.canRequest(key), false, 'should block requests when OPEN');

  console.log('✅ circuit opens after threshold');
}

// Test: Success resets failure count
function testSuccessReset() {
  console.log('🔍 Testing: success resets failure count');

  const cb = new CircuitBreaker({ failureThreshold: 3, resetTimeout: 10000 });
  const key = 'service-c';

  cb.recordFailure(key);
  cb.recordFailure(key);
  assert.strictEqual(cb.getState(key), 'CLOSED', 'should be CLOSED after 2 failures');

  // Success resets
  cb.recordSuccess(key);
  assert.strictEqual(cb.getState(key), 'CLOSED', 'should remain CLOSED after success');

  const stats = cb.getStats();
  assert.strictEqual(stats[key].failures, 0, 'failure count should be reset to 0');

  console.log('✅ success reset works');
}

// Test: OPEN → HALF_OPEN after resetTimeout
function testHalfOpenTransition() {
  console.log('🔍 Testing: OPEN → HALF_OPEN after resetTimeout');

  setMockTime(1000000);
  const cb = new CircuitBreaker({ failureThreshold: 2, resetTimeout: 5000 });
  const key = 'service-d';

  // Open the circuit
  cb.recordFailure(key);
  cb.recordFailure(key);
  assert.strictEqual(cb.getState(key), 'OPEN', 'circuit should be OPEN');
  assert.strictEqual(cb.canRequest(key), false, 'should block requests when OPEN');

  // Advance time but not enough
  setMockTime(1000000 + 3000);
  assert.strictEqual(cb.canRequest(key), false, 'should still block (only 3s elapsed)');
  assert.strictEqual(cb.getState(key), 'OPEN', 'should still be OPEN');

  // Advance time past resetTimeout
  setMockTime(1000000 + 5000);
  assert.strictEqual(cb.canRequest(key), true, 'should allow probe request after resetTimeout');
  assert.strictEqual(cb.getState(key), 'HALF_OPEN', 'should transition to HALF_OPEN');

  restoreTime();
  console.log('✅ HALF_OPEN transition works');
}

// Test: HALF_OPEN → CLOSED on success
function testHalfOpenSuccess() {
  console.log('🔍 Testing: HALF_OPEN → CLOSED on success');

  setMockTime(2000000);
  const cb = new CircuitBreaker({ failureThreshold: 2, resetTimeout: 5000 });
  const key = 'service-e';

  // Open the circuit
  cb.recordFailure(key);
  cb.recordFailure(key);
  assert.strictEqual(cb.getState(key), 'OPEN');

  // Move to HALF_OPEN
  setMockTime(2000000 + 5000);
  cb.canRequest(key);
  assert.strictEqual(cb.getState(key), 'HALF_OPEN');

  // Success closes the circuit
  cb.recordSuccess(key);
  assert.strictEqual(cb.getState(key), 'CLOSED', 'should be CLOSED after success in HALF_OPEN');
  assert.strictEqual(cb.canRequest(key), true, 'should allow requests when CLOSED');

  restoreTime();
  console.log('✅ HALF_OPEN → CLOSED works');
}

// Test: HALF_OPEN → OPEN on failure
function testHalfOpenFailure() {
  console.log('🔍 Testing: HALF_OPEN → OPEN on failure');

  setMockTime(3000000);
  const cb = new CircuitBreaker({ failureThreshold: 2, resetTimeout: 5000 });
  const key = 'service-f';

  // Open the circuit
  cb.recordFailure(key);
  cb.recordFailure(key);
  assert.strictEqual(cb.getState(key), 'OPEN');

  // Move to HALF_OPEN
  setMockTime(3000000 + 5000);
  cb.canRequest(key);
  assert.strictEqual(cb.getState(key), 'HALF_OPEN');

  // Failure reopens the circuit
  cb.recordFailure(key);
  assert.strictEqual(cb.getState(key), 'OPEN', 'should return to OPEN after failure in HALF_OPEN');
  assert.strictEqual(cb.canRequest(key), false, 'should block requests after reopening');

  restoreTime();
  console.log('✅ HALF_OPEN → OPEN works');
}

// Test: Multiple independent circuits
function testMultipleCircuits() {
  console.log('🔍 Testing: multiple independent circuits');

  const cb = new CircuitBreaker({ failureThreshold: 2, resetTimeout: 5000 });

  // Open circuit for service-1
  cb.recordFailure('service-1');
  cb.recordFailure('service-1');
  assert.strictEqual(cb.getState('service-1'), 'OPEN');

  // service-2 should be independent
  assert.strictEqual(cb.getState('service-2'), 'CLOSED', 'service-2 should be CLOSED');
  assert.strictEqual(cb.canRequest('service-2'), true, 'service-2 should allow requests');

  // Fail service-2 once
  cb.recordFailure('service-2');
  assert.strictEqual(cb.getState('service-2'), 'CLOSED', 'service-2 should still be CLOSED');

  // service-1 should still be OPEN
  assert.strictEqual(cb.getState('service-1'), 'OPEN', 'service-1 should still be OPEN');

  console.log('✅ multiple independent circuits work');
}

// Test: getStats returns all circuits
function testGetStats() {
  console.log('🔍 Testing: getStats returns all circuits');

  const cb = new CircuitBreaker({ failureThreshold: 3, resetTimeout: 10000 });

  cb.recordFailure('api-1');
  cb.recordFailure('api-2');
  cb.recordFailure('api-2');

  const stats = cb.getStats();

  assert.ok(stats['api-1'], 'should have api-1 stats');
  assert.strictEqual(stats['api-1'].failures, 1, 'api-1 should have 1 failure');
  assert.strictEqual(stats['api-1'].state, 'CLOSED', 'api-1 should be CLOSED');

  assert.ok(stats['api-2'], 'should have api-2 stats');
  assert.strictEqual(stats['api-2'].failures, 2, 'api-2 should have 2 failures');
  assert.strictEqual(stats['api-2'].state, 'CLOSED', 'api-2 should be CLOSED');

  console.log('✅ getStats works');
}

// Test: Threshold = 1 opens immediately
function testThresholdOne() {
  console.log('🔍 Testing: threshold = 1 opens immediately');

  const cb = new CircuitBreaker({ failureThreshold: 1, resetTimeout: 5000 });
  const key = 'service-g';

  assert.strictEqual(cb.getState(key), 'CLOSED', 'should start CLOSED');

  cb.recordFailure(key);
  assert.strictEqual(cb.getState(key), 'OPEN', 'should OPEN immediately after 1 failure');
  assert.strictEqual(cb.canRequest(key), false, 'should block requests');

  console.log('✅ threshold = 1 works');
}

// Test: High failure threshold
function testHighThreshold() {
  console.log('🔍 Testing: high failure threshold (5 failures)');

  const cb = new CircuitBreaker({ failureThreshold: 5, resetTimeout: 5000 });
  const key = 'service-h';

  // 4 failures should not open
  for (let i = 0; i < 4; i++) {
    cb.recordFailure(key);
  }
  assert.strictEqual(cb.getState(key), 'CLOSED', 'should remain CLOSED after 4 failures');

  // 5th failure opens
  cb.recordFailure(key);
  assert.strictEqual(cb.getState(key), 'OPEN', 'should OPEN after 5 failures');

  console.log('✅ high threshold works');
}

// Test: canRequest is safe to call multiple times in HALF_OPEN
function testHalfOpenIdempotent() {
  console.log('🔍 Testing: canRequest is idempotent in HALF_OPEN');

  setMockTime(4000000);
  const cb = new CircuitBreaker({ failureThreshold: 2, resetTimeout: 5000 });
  const key = 'service-i';

  // Open the circuit
  cb.recordFailure(key);
  cb.recordFailure(key);

  // Move to HALF_OPEN
  setMockTime(4000000 + 5000);
  assert.strictEqual(cb.canRequest(key), true);
  assert.strictEqual(cb.getState(key), 'HALF_OPEN');

  // Multiple canRequest calls should not change state
  assert.strictEqual(cb.canRequest(key), true);
  assert.strictEqual(cb.getState(key), 'HALF_OPEN', 'should remain HALF_OPEN');

  restoreTime();
  console.log('✅ canRequest idempotency works');
}

async function run() {
  console.log('🧪 CircuitBreaker Tests\n');

  try {
    testInitialState();
    testCircuitOpens();
    testSuccessReset();
    testHalfOpenTransition();
    testHalfOpenSuccess();
    testHalfOpenFailure();
    testMultipleCircuits();
    testGetStats();
    testThresholdOne();
    testHighThreshold();
    testHalfOpenIdempotent();

    console.log('\n📊 All tests passed');
    process.exit(0);
  } catch (err) {
    console.error('\n❌ Test failed:', err.message);
    console.error(err.stack);
    process.exit(1);
  }
}

run();
