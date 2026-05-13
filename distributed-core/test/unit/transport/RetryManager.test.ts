import { RetryManager, RetryPolicy, RetryOptions } from '../../../src/transport/RetryManager';

describe('Retry Manager', () => {
  let retryManager: RetryManager;

  beforeEach(() => {
    retryManager = new RetryManager({
      enableLogging: false // Disable logging for cleaner test output
    });
  });

  afterEach(() => {
    retryManager.destroy();
  });

  describe('Basic Retry Logic', () => {
    test('should succeed on first try', async () => {
      let callCount = 0;
      const operation = async () => {
        callCount++;
        return 'success';
      };

      const result = await retryManager.execute(operation);
      expect(result).toBe('success');
      expect(callCount).toBe(1);
    });

    test('should retry on failure', async () => {
      let callCount = 0;
      const operation = async () => {
        callCount++;
        if (callCount < 3) {
          throw new Error('temporary failure');
        }
        return 'success';
      };

      const result = await retryManager.execute(operation, undefined, {
        maxRetries: 3,
        baseDelay: 1 // Reduce delay for faster tests
      });
      expect(result).toBe('success');
      expect(callCount).toBe(3);
    });
  });

  describe('Statistics', () => {
    test('should provide stats', async () => {
      const operation = async () => 'success';
      await retryManager.execute(operation);

      const stats = retryManager.getStats();
      expect(typeof stats.activeRetries).toBe('number');
      expect(typeof stats.deadLetterCount).toBe('number');
    });
  });

  describe('Idempotency', () => {
    test('should cache successful operations with operationId', async () => {
      let callCount = 0;
      const operation = async () => {
        callCount++;
        return 'cached-result';
      };

      // First call
      const result1 = await retryManager.execute(operation, 'op-123');
      expect(result1).toBe('cached-result');
      expect(callCount).toBe(1);

      // Second call with same ID should use cache
      const result2 = await retryManager.execute(operation, 'op-123');
      expect(result2).toBe('cached-result');
      expect(callCount).toBe(1); // Not called again
    });

    test('should emit cache-hit event on cached operations', (done) => {
      const operation = async () => 'result';

      retryManager.execute(operation, 'cached-op').then(() => {
        retryManager.on('cache-hit', (event) => {
          expect(event.operationId).toBe('cached-op');
          done();
        });

        retryManager.execute(operation, 'cached-op');
      });
    });
  });

  describe('Dead Letter Queue', () => {
    test('should add failed operations to DLQ after max retries', async () => {
      const operation = async () => {
        throw new Error('persistent failure');
      };

      await expect(
        retryManager.execute(operation, 'failed-op', { maxRetries: 2, baseDelay: 1 })
      ).rejects.toThrow('persistent failure');

      const stats = retryManager.getStats();
      expect(stats.deadLetterCount).toBe(1);
    });

    test('should retrieve dead letter messages', async () => {
      const operation = async () => {
        throw new Error('dlq test');
      };

      await expect(
        retryManager.execute(operation, 'dlq-op', { maxRetries: 1, baseDelay: 1 })
      ).rejects.toThrow();

      const dlqMessages = retryManager.getDeadLetterQueue();
      expect(dlqMessages.length).toBeGreaterThan(0);
      expect(dlqMessages[0].operation).toBe('operation');
      expect(dlqMessages[0].finalError.message).toBe('dlq test');
    });

    test('should clear dead letter queue', async () => {
      const operation = async () => {
        throw new Error('failure');
      };

      await expect(
        retryManager.execute(operation, 'clear-test', { maxRetries: 1, baseDelay: 1 })
      ).rejects.toThrow();

      expect(retryManager.getStats().deadLetterCount).toBe(1);

      retryManager.clearDeadLetterQueue();

      expect(retryManager.getStats().deadLetterCount).toBe(0);
    });
  });

  describe('Custom Retry Conditions', () => {
    test('should respect custom retry condition', async () => {
      let callCount = 0;
      const operation = async () => {
        callCount++;
        const error: any = new Error('custom error');
        error.code = 'RETRY_ME';
        throw error;
      };

      const retryCondition = (error: any) => error.code === 'RETRY_ME';

      await expect(
        retryManager.execute(operation, undefined, {
          maxRetries: 3,
          baseDelay: 1,
          retryCondition
        })
      ).rejects.toThrow('custom error');

      expect(callCount).toBe(4); // 1 initial + 3 retries
    });

    test('should not retry when custom condition returns false', async () => {
      let callCount = 0;
      const operation = async () => {
        callCount++;
        throw new Error('do not retry');
      };

      const retryCondition = () => false;

      await expect(
        retryManager.execute(operation, undefined, {
          maxRetries: 3,
          retryCondition
        })
      ).rejects.toThrow('do not retry');

      expect(callCount).toBe(1); // No retries
    });
  });

  describe('Backoff Strategies', () => {
    test('should apply exponential backoff', async () => {
      let callCount = 0;
      const delays: number[] = [];
      let lastTime = Date.now();

      const operation = async () => {
        const now = Date.now();
        if (callCount > 0) {
          delays.push(now - lastTime);
        }
        lastTime = now;
        callCount++;
        if (callCount < 3) throw new Error('retry');
        return 'success';
      };

      await retryManager.execute(operation, undefined, {
        maxRetries: 3,
        baseDelay: 10,
        backoffFactor: 2,
        jitter: false
      });

      expect(delays[0]).toBeGreaterThanOrEqual(8); // ~10ms
      expect(delays[1]).toBeGreaterThanOrEqual(18); // ~20ms (2x)
    });

    test('should respect maxDelay cap', async () => {
      let callCount = 0;
      const operation = async () => {
        callCount++;
        if (callCount < 3) throw new Error('retry');
        return 'success';
      };

      await retryManager.execute(operation, undefined, {
        maxRetries: 3,
        baseDelay: 50,
        maxDelay: 60,
        backoffFactor: 10,
        jitter: false
      });

      expect(callCount).toBe(3);
    });
  });

  describe('Events', () => {
    test('should emit operation-success event', (done) => {
      retryManager.on('operation-success', (event) => {
        expect(event.result).toBe('success');
        expect(event.attempts).toBe(1);
        done();
      });

      retryManager.execute(async () => 'success');
    });

    test('should emit operation-failed event', (done) => {
      retryManager.on('operation-failed', (event) => {
        expect(event.error).toBeDefined();
        expect(event.attempts).toBeGreaterThan(0);
        done();
      });

      retryManager.execute(async () => {
        throw new Error('fail');
      }, undefined, { maxRetries: 1, baseDelay: 1 }).catch(() => {});
    });

    test('should emit retry-scheduled event on each retry', async () => {
      const retryEvents: any[] = [];

      retryManager.on('retry-scheduled', (event) => {
        retryEvents.push(event);
      });

      let callCount = 0;
      await retryManager.execute(async () => {
        callCount++;
        if (callCount < 3) throw new Error('retry');
        return 'success';
      }, undefined, { maxRetries: 3, baseDelay: 1 });

      expect(retryEvents.length).toBe(2); // 2 retries before success
    });
  });

  describe('Cleanup', () => {
    test('should clear all state on destroy', async () => {
      await retryManager.execute(async () => 'result', 'cleanup-test');

      const statsBefore = retryManager.getStats();
      expect(statsBefore).toBeDefined();

      retryManager.destroy();

      const statsAfter = retryManager.getStats();
      expect(statsAfter.deadLetterCount).toBe(0);
    });
  });

  describe('calculateDelayByPolicy', () => {
    test('EXPONENTIAL doubles delay per attempt', () => {
      const d1 = retryManager.calculateDelayByPolicy(1, RetryPolicy.EXPONENTIAL, 100);
      const d2 = retryManager.calculateDelayByPolicy(2, RetryPolicy.EXPONENTIAL, 100);
      const d3 = retryManager.calculateDelayByPolicy(3, RetryPolicy.EXPONENTIAL, 100);
      expect(d1).toBe(100);
      expect(d2).toBe(200);
      expect(d3).toBe(400);
    });

    test('LINEAR multiplies delay linearly per attempt', () => {
      expect(retryManager.calculateDelayByPolicy(1, RetryPolicy.LINEAR, 100)).toBe(100);
      expect(retryManager.calculateDelayByPolicy(3, RetryPolicy.LINEAR, 100)).toBe(300);
    });

    test('FIXED returns the same delay every attempt', () => {
      expect(retryManager.calculateDelayByPolicy(1, RetryPolicy.FIXED, 50)).toBe(50);
      expect(retryManager.calculateDelayByPolicy(5, RetryPolicy.FIXED, 50)).toBe(50);
    });

    test('FIBONACCI uses the Fibonacci sequence as multiplier', () => {
      // fibonacci(1)=1, fibonacci(2)=1, fibonacci(3)=2, fibonacci(4)=3, fibonacci(5)=5
      expect(retryManager.calculateDelayByPolicy(1, RetryPolicy.FIBONACCI, 100)).toBe(100);
      expect(retryManager.calculateDelayByPolicy(2, RetryPolicy.FIBONACCI, 100)).toBe(100);
      expect(retryManager.calculateDelayByPolicy(3, RetryPolicy.FIBONACCI, 100)).toBe(200);
      expect(retryManager.calculateDelayByPolicy(4, RetryPolicy.FIBONACCI, 100)).toBe(300);
      expect(retryManager.calculateDelayByPolicy(5, RetryPolicy.FIBONACCI, 100)).toBe(500);
    });
  });

  describe('executeWithPolicy', () => {
    test('succeeds using FIXED policy', async () => {
      let calls = 0;
      const result = await retryManager.executeWithPolicy(
        async () => { calls++; return 'done'; },
        RetryPolicy.FIXED,
        2,
        1
      );
      expect(result).toBe('done');
      expect(calls).toBe(1);
    });

    test('retries up to maxRetries with LINEAR policy', async () => {
      let calls = 0;
      const op = async () => {
        calls++;
        if (calls < 3) throw new Error('retry me');
        return 'ok';
      };
      const result = await retryManager.executeWithPolicy(op, RetryPolicy.LINEAR, 3, 1);
      expect(result).toBe('ok');
      expect(calls).toBe(3);
    });
  });

  describe('executeBatch', () => {
    test('returns results for all operations', async () => {
      const ops = [
        async () => 1,
        async () => 2,
        async () => 3,
      ];
      const results = await retryManager.executeBatch(ops);
      expect(results).toHaveLength(3);
      expect(results.every(r => r.success)).toBe(true);
      expect(results.map(r => r.result)).toEqual([1, 2, 3]);
    });

    test('marks failed operations as success=false', async () => {
      const fastManager = new RetryManager({ maxRetries: 0, baseDelay: 1, enableLogging: false });
      const ops = [
        async () => 'ok',
        async () => { throw new Error('fail'); },
      ];
      const results = await fastManager.executeBatch(ops, undefined, 5);
      fastManager.destroy();
      expect(results[0].success).toBe(true);
      expect(results[1].success).toBe(false);
      expect(results[1].error?.message).toBe('fail');
    });

    test('emits batch-start and batch-complete events', async () => {
      const starts: any[] = [];
      const completes: any[] = [];
      retryManager.on('batch-start', e => starts.push(e));
      retryManager.on('batch-complete', e => completes.push(e));

      await retryManager.executeBatch([async () => 'x'], 'my-batch');

      expect(starts[0].batchId).toBe('my-batch');
      expect(completes[0].successCount).toBe(1);
    });

    test('respects concurrency limit by chunking', async () => {
      const order: number[] = [];
      const ops = Array.from({ length: 6 }, (_, i) => async () => {
        order.push(i);
        return i;
      });
      const results = await retryManager.executeBatch(ops, undefined, 3);
      expect(results).toHaveLength(6);
    });
  });

  describe('reprocessDeadLetter', () => {
    test('reprocesses a dead letter message successfully', async () => {
      // First, create a dead letter
      await expect(
        retryManager.execute(async () => { throw new Error('dlq'); }, 'dlq-msg', { maxRetries: 0, baseDelay: 1 })
      ).rejects.toThrow();

      const dlqBefore = retryManager.getDeadLetterQueue();
      expect(dlqBefore).toHaveLength(1);

      const msgId = dlqBefore[0].id;
      const result = await retryManager.reprocessDeadLetter(msgId, async () => 'recovered');

      expect(result).toBe('recovered');
      expect(retryManager.getDeadLetterQueue()).toHaveLength(0);
    });

    test('throws when messageId not found in DLQ', async () => {
      await expect(
        retryManager.reprocessDeadLetter('nonexistent', async () => 'x')
      ).rejects.toThrow('not found');
    });

    test('puts message back in DLQ when reprocess fails', async () => {
      const fastManager = new RetryManager({ maxRetries: 0, baseDelay: 1, enableLogging: false });
      await expect(
        fastManager.execute(async () => { throw new Error('orig'); }, 'dlq-fail')
      ).rejects.toThrow();

      const msgId = fastManager.getDeadLetterQueue()[0].id;

      await expect(
        fastManager.reprocessDeadLetter(msgId, async () => { throw new Error('still fails'); })
      ).rejects.toThrow();

      // Message should be back in DLQ
      expect(fastManager.getDeadLetterQueue().length).toBeGreaterThan(0);
      fastManager.destroy();
    });
  });

  describe('updateOptions', () => {
    test('merges new options into existing options', () => {
      const events: any[] = [];
      retryManager.on('options-updated', e => events.push(e));

      retryManager.updateOptions({ maxRetries: 10, baseDelay: 500 });

      expect(events).toHaveLength(1);
    });

    test('updated maxRetries is used on next execute', async () => {
      retryManager.updateOptions({ maxRetries: 0 });
      let calls = 0;
      await expect(
        retryManager.execute(async () => { calls++; throw new Error('oops'); })
      ).rejects.toThrow();
      expect(calls).toBe(1);
    });
  });

  describe('getActiveRetries', () => {
    test('returns empty array when no retries are in flight', () => {
      expect(retryManager.getActiveRetries()).toHaveLength(0);
    });
  });

  describe('defaultRetryCondition', () => {
    test('does not retry SyntaxError', async () => {
      let calls = 0;
      const err = new SyntaxError('bad json');
      await expect(
        retryManager.execute(async () => { calls++; throw err; }, undefined, { maxRetries: 3, baseDelay: 1 })
      ).rejects.toThrow();
      expect(calls).toBe(1);
    });

    test('does not retry TypeError', async () => {
      let calls = 0;
      await expect(
        retryManager.execute(async () => { calls++; throw new TypeError('bad type'); }, undefined, { maxRetries: 3, baseDelay: 1 })
      ).rejects.toThrow();
      expect(calls).toBe(1);
    });

    test('does not retry HTTP 4xx errors', async () => {
      let calls = 0;
      await expect(
        retryManager.execute(async () => { calls++; throw new Error('404 not found'); }, undefined, { maxRetries: 3, baseDelay: 1 })
      ).rejects.toThrow();
      expect(calls).toBe(1);
    });

    test('retries generic errors', async () => {
      let calls = 0;
      await expect(
        retryManager.execute(async () => { calls++; throw new Error('network timeout'); }, undefined, { maxRetries: 2, baseDelay: 1 })
      ).rejects.toThrow();
      expect(calls).toBe(3);
    });
  });

  describe('clear()', () => {
    test('clears DLQ, active retries, and idempotency cache', async () => {
      await retryManager.execute(async () => 'cached', 'idem-key');
      await expect(
        retryManager.execute(async () => { throw new Error('err'); }, 'fail-key', { maxRetries: 0, baseDelay: 1 })
      ).rejects.toThrow();

      const events: string[] = [];
      retryManager.on('cleared', () => events.push('cleared'));
      retryManager.clear();

      const stats = retryManager.getStats();
      expect(stats.deadLetterCount).toBe(0);
      expect(stats.idempotencyCacheSize).toBe(0);
      expect(events).toContain('cleared');
    });
  });

  describe('logging', () => {
    test('emits log event when enableLogging is true', () => {
      const logs: any[] = [];
      const mgr = new RetryManager({ enableLogging: true, name: 'test-log' });
      mgr.on('log', e => logs.push(e));
      mgr.updateOptions({ maxRetries: 1 });
      mgr.destroy();
      expect(logs.some(l => l.component.includes('test-log'))).toBe(true);
    });
  });
});
