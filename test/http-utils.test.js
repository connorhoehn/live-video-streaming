const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { CircuitBreaker, circuitBreaker, retryOperation } = require('../src/utils/http');

describe('CircuitBreaker', () => {
  let breaker;

  beforeEach(() => {
    breaker = new CircuitBreaker({ failureThreshold: 3, resetTimeout: 1000 });
  });

  describe('initial state', () => {
    it('should start in CLOSED state', () => {
      assert.strictEqual(breaker.getState('test-key'), 'CLOSED');
    });

    it('should allow requests when CLOSED', () => {
      assert.strictEqual(breaker.canRequest('test-key'), true);
    });
  });

  describe('state transitions', () => {
    it('should transition CLOSED → OPEN after threshold failures', () => {
      const key = 'failing-host';

      breaker.recordFailure(key);
      assert.strictEqual(breaker.getState(key), 'CLOSED');

      breaker.recordFailure(key);
      assert.strictEqual(breaker.getState(key), 'CLOSED');

      breaker.recordFailure(key); // 3rd failure → OPEN
      assert.strictEqual(breaker.getState(key), 'OPEN');
    });

    it('should block requests when OPEN', () => {
      const key = 'failing-host';

      breaker.recordFailure(key);
      breaker.recordFailure(key);
      breaker.recordFailure(key);

      assert.strictEqual(breaker.canRequest(key), false);
    });

    it('should transition OPEN → HALF_OPEN after resetTimeout', async () => {
      const key = 'recovering-host';

      breaker.recordFailure(key);
      breaker.recordFailure(key);
      breaker.recordFailure(key);

      assert.strictEqual(breaker.getState(key), 'OPEN');

      // Wait for resetTimeout
      await new Promise(resolve => setTimeout(resolve, 1100));

      // First canRequest call should transition to HALF_OPEN
      assert.strictEqual(breaker.canRequest(key), true);
      assert.strictEqual(breaker.getState(key), 'HALF_OPEN');
    });

    it('should transition HALF_OPEN → CLOSED on success', async () => {
      const key = 'recovered-host';

      breaker.recordFailure(key);
      breaker.recordFailure(key);
      breaker.recordFailure(key);

      await new Promise(resolve => setTimeout(resolve, 1100));

      breaker.canRequest(key); // → HALF_OPEN
      breaker.recordSuccess(key);

      assert.strictEqual(breaker.getState(key), 'CLOSED');
      assert.strictEqual(breaker.canRequest(key), true);
    });

    it('should transition HALF_OPEN → OPEN on failure', async () => {
      const key = 'still-failing-host';

      breaker.recordFailure(key);
      breaker.recordFailure(key);
      breaker.recordFailure(key);

      await new Promise(resolve => setTimeout(resolve, 1100));

      breaker.canRequest(key); // → HALF_OPEN
      breaker.recordFailure(key);

      assert.strictEqual(breaker.getState(key), 'OPEN');
      assert.strictEqual(breaker.canRequest(key), false);
    });

    it('should reset failure count on success', () => {
      const key = 'intermittent-host';

      breaker.recordFailure(key);
      breaker.recordFailure(key);

      const stats1 = breaker.getStats();
      assert.strictEqual(stats1[key].failures, 2);

      breaker.recordSuccess(key);

      const stats2 = breaker.getStats();
      assert.strictEqual(stats2[key].failures, 0);
      assert.strictEqual(breaker.getState(key), 'CLOSED');
    });
  });

  describe('per-key isolation', () => {
    it('should isolate failures between different keys', () => {
      const key1 = 'host1';
      const key2 = 'host2';

      breaker.recordFailure(key1);
      breaker.recordFailure(key1);
      breaker.recordFailure(key1);

      assert.strictEqual(breaker.getState(key1), 'OPEN');
      assert.strictEqual(breaker.getState(key2), 'CLOSED');
      assert.strictEqual(breaker.canRequest(key2), true);
    });

    it('should track failures independently for each key', () => {
      const key1 = 'host1';
      const key2 = 'host2';

      breaker.recordFailure(key1);
      breaker.recordFailure(key2);
      breaker.recordFailure(key2);

      const stats = breaker.getStats();
      assert.strictEqual(stats[key1].failures, 1);
      assert.strictEqual(stats[key2].failures, 2);
    });
  });

  describe('getStats', () => {
    it('should return stats for all circuits', () => {
      breaker.recordFailure('host1');
      breaker.recordFailure('host2');
      breaker.recordFailure('host2');

      const stats = breaker.getStats();

      assert.ok(stats['host1']);
      assert.strictEqual(stats['host1'].failures, 1);
      assert.strictEqual(stats['host1'].state, 'CLOSED');

      assert.ok(stats['host2']);
      assert.strictEqual(stats['host2'].failures, 2);
      assert.strictEqual(stats['host2'].state, 'CLOSED');
    });

    it('should return empty object when no circuits exist', () => {
      const stats = breaker.getStats();
      assert.deepStrictEqual(stats, {});
    });
  });

  describe('configuration', () => {
    it('should use custom failureThreshold', () => {
      const customBreaker = new CircuitBreaker({ failureThreshold: 2 });
      const key = 'custom-host';

      customBreaker.recordFailure(key);
      assert.strictEqual(customBreaker.getState(key), 'CLOSED');

      customBreaker.recordFailure(key);
      assert.strictEqual(customBreaker.getState(key), 'OPEN');
    });

    it('should use default values when no config provided', () => {
      const defaultBreaker = new CircuitBreaker();
      const key = 'default-host';

      // Default failureThreshold = 5
      for (let i = 0; i < 4; i++) {
        defaultBreaker.recordFailure(key);
      }
      assert.strictEqual(defaultBreaker.getState(key), 'CLOSED');

      defaultBreaker.recordFailure(key);
      assert.strictEqual(defaultBreaker.getState(key), 'OPEN');
    });
  });
});

describe('retryOperation', () => {
  it('should return result on first success', async () => {
    let callCount = 0;
    const operation = async () => {
      callCount++;
      return 'success';
    };

    const result = await retryOperation(operation, 3, 10);

    assert.strictEqual(result, 'success');
    assert.strictEqual(callCount, 1);
  });

  it('should retry on failure and succeed', async () => {
    let callCount = 0;
    const operation = async () => {
      callCount++;
      if (callCount < 3) {
        throw new Error('temporary failure');
      }
      return 'success';
    };

    const result = await retryOperation(operation, 3, 10);

    assert.strictEqual(result, 'success');
    assert.strictEqual(callCount, 3);
  });

  it('should throw after max retries exhausted', async () => {
    let callCount = 0;
    const operation = async () => {
      callCount++;
      throw new Error('permanent failure');
    };

    await assert.rejects(
      async () => await retryOperation(operation, 3, 10),
      { message: 'permanent failure' }
    );

    assert.strictEqual(callCount, 3);
  });

  it('should apply exponential backoff between retries', async () => {
    let callCount = 0;
    const timestamps = [];

    const operation = async () => {
      timestamps.push(Date.now());
      callCount++;
      if (callCount < 3) {
        throw new Error('retry me');
      }
      return 'success';
    };

    await retryOperation(operation, 3, 50);

    // Check that delays increase (50ms, 100ms)
    const delay1 = timestamps[1] - timestamps[0];
    const delay2 = timestamps[2] - timestamps[1];

    assert.ok(delay1 >= 45, `First delay should be ~50ms, got ${delay1}ms`);
    assert.ok(delay2 >= 95, `Second delay should be ~100ms, got ${delay2}ms`);
  });

  it('should use default retry parameters', async () => {
    let callCount = 0;
    const operation = async () => {
      callCount++;
      if (callCount < 2) {
        throw new Error('retry');
      }
      return 'success';
    };

    const result = await retryOperation(operation);

    assert.strictEqual(result, 'success');
    assert.strictEqual(callCount, 2);
  });
});

describe('singleton circuitBreaker', () => {
  it('should export a singleton instance', () => {
    assert.ok(circuitBreaker);
    assert.ok(circuitBreaker instanceof CircuitBreaker);
  });

  it('should allow multiple consumers to share state', () => {
    const key = 'shared-host';

    circuitBreaker.recordFailure(key);
    circuitBreaker.recordFailure(key);

    const stats = circuitBreaker.getStats();
    assert.strictEqual(stats[key].failures, 2);

    // Different part of the code can access same state
    circuitBreaker.recordFailure(key);
    assert.strictEqual(stats[key].failures, 2); // Old reference
    assert.strictEqual(circuitBreaker.getStats()[key].failures, 3);
  });
});

describe('makeHttpRequest transport selection', () => {
  const http = require('node:http');
  const https = require('node:https');
  const { EventEmitter } = require('node:events');
  const { makeHttpRequest } = require('../src/utils/http');

  // Replace http.request / https.request with a stub that records which
  // module was used and answers with an empty 200 body.
  async function whichModule(...args) {
    const origHttp = http.request;
    const origHttps = https.request;
    let used = null;
    const stub = (name) => (opts, onResponse) => {
      used = name;
      const req = new EventEmitter();
      req.setTimeout = () => req;
      req.write = () => true;
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 200;
        onResponse(res);
        process.nextTick(() => { res.emit('data', 'ok'); res.emit('end'); });
      };
      req.destroy = () => {};
      return req;
    };
    http.request = stub('http');
    https.request = stub('https');
    try {
      await makeHttpRequest(...args);
    } finally {
      http.request = origHttp;
      https.request = origHttps;
    }
    return used;
  }

  it('uses https for an https:// URL on the default port', async () => {
    assert.strictEqual(await whichModule('https://hooks.example.test/scale'), 'https');
  });

  it('uses https for an https:// URL on a non-443 port', async () => {
    assert.strictEqual(await whichModule('https://hooks.example.test:8443/scale'), 'https');
  });

  it('uses http for an http:// URL', async () => {
    assert.strictEqual(await whichModule('http://10.0.0.5:3010/api/diag'), 'http');
  });

  it('honours protocol on the options-object form', async () => {
    assert.strictEqual(
      await whichModule({ protocol: 'https:', hostname: 'h.example.test', port: 9443, path: '/' }),
      'https'
    );
  });

  it('keeps treating port 443 as https on the options-object form', async () => {
    assert.strictEqual(await whichModule({ hostname: 'h.example.test', port: 443, path: '/' }), 'https');
  });
});
