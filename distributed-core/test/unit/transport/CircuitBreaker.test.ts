import { CircuitBreaker, CircuitState, CircuitBreakerManager } from '../../../src/transport/CircuitBreaker';

describe('Circuit Breaker', () => {
  let circuitBreaker: CircuitBreaker;

  beforeEach(() => {
    circuitBreaker = new CircuitBreaker({
      failureThreshold: 3,
      successThreshold: 2,
      timeout: 1000,
      resetTimeout: 2000,
      halfOpenMaxCalls: 2,
      enableLogging: false
    });
  });

  afterEach(() => {
    circuitBreaker.destroy();
  });

  describe('Basic Circuit Breaker Functionality', () => {
    test('should start in CLOSED state', () => {
      expect(circuitBreaker.getState()).toBe(CircuitState.CLOSED);
      expect(circuitBreaker.isCallAllowed()).toBe(true);
    });

    test('should execute successful functions', async () => {
      const successFn = jest.fn().mockResolvedValue('success');
      
      const result = await circuitBreaker.execute(successFn);
      
      expect(result).toBe('success');
      expect(successFn).toHaveBeenCalledTimes(1);
      expect(circuitBreaker.getState()).toBe(CircuitState.CLOSED);
    });

    test('should handle function failures', async () => {
      const failureFn = jest.fn().mockRejectedValue(new Error('test error'));
      
      await expect(circuitBreaker.execute(failureFn)).rejects.toThrow('test error');
      expect(failureFn).toHaveBeenCalledTimes(1);
      expect(circuitBreaker.getState()).toBe(CircuitState.CLOSED);
    });
  });

  describe('State Transitions', () => {
    test('should transition to OPEN after threshold failures', async () => {
      const failureFn = jest.fn().mockRejectedValue(new Error('failure'));
      
      // Trigger enough failures to open circuit
      for (let i = 0; i < 3; i++) {
        await expect(circuitBreaker.execute(failureFn)).rejects.toThrow();
      }
      
      expect(circuitBreaker.getState()).toBe(CircuitState.OPEN);
      expect(circuitBreaker.isCallAllowed()).toBe(false);
    });

    test('should reject calls when OPEN', async () => {
      // Force circuit to OPEN state
      circuitBreaker.forceOpen();
      
      const fn = jest.fn();
      await expect(circuitBreaker.execute(fn)).rejects.toThrow(/circuit breaker.*is OPEN/i);
      expect(fn).not.toHaveBeenCalled();
    });

    test('should reset to CLOSED state manually', async () => {
      circuitBreaker.forceOpen();
      expect(circuitBreaker.getState()).toBe(CircuitState.OPEN);
      
      circuitBreaker.reset();
      expect(circuitBreaker.getState()).toBe(CircuitState.CLOSED);
      expect(circuitBreaker.isCallAllowed()).toBe(true);
    });
  });

  describe('Statistics', () => {
    test('should track call statistics', async () => {
      const successFn = jest.fn().mockResolvedValue('success');
      const failureFn = jest.fn().mockRejectedValue(new Error('failure'));
      
      await circuitBreaker.execute(successFn);
      await expect(circuitBreaker.execute(failureFn)).rejects.toThrow();
      
      const stats = circuitBreaker.getStats();
      expect(stats.totalCalls).toBe(2);
      expect(stats.successes).toBe(1);
      expect(stats.failures).toBe(1);
    });

    test('should calculate failure rate', async () => {
      const failureFn = jest.fn().mockRejectedValue(new Error('failure'));
      
      await expect(circuitBreaker.execute(failureFn)).rejects.toThrow();
      
      expect(circuitBreaker.getFailureRate()).toBe(1.0);
      expect(circuitBreaker.getSuccessRate()).toBe(0.0);
    });
  });

  describe('Health Check', () => {
    test('should provide health status', () => {
      const health = circuitBreaker.getHealthCheck();
      
      expect(health).toHaveProperty('healthy');
      expect(health).toHaveProperty('state');
      expect(health).toHaveProperty('details');
      expect(health.healthy).toBe(true);
      expect(health.state).toBe(CircuitState.CLOSED);
    });

    test('should report unhealthy when OPEN', () => {
      circuitBreaker.forceOpen();
      
      const health = circuitBreaker.getHealthCheck();
      expect(health.healthy).toBe(false);
      expect(health.state).toBe(CircuitState.OPEN);
    });
  });

  describe('Event Handling', () => {
    test('should emit state change events', (done) => {
      circuitBreaker.on('state-change', (event) => {
        expect(event.previousState).toBe(CircuitState.CLOSED);
        expect(event.newState).toBe(CircuitState.OPEN);
        done();
      });

      circuitBreaker.forceOpen();
    });

    test('should emit call success events', (done) => {
      circuitBreaker.on('call-success', (event) => {
        expect(event.result).toBe('success');
        expect(event.duration).toBeGreaterThan(0);
        done();
      });

      const successFn = jest.fn().mockResolvedValue('success');
      circuitBreaker.execute(successFn);
    });
  });
});

describe('Circuit Breaker Manager', () => {
  let manager: CircuitBreakerManager;

  beforeEach(() => {
    manager = new CircuitBreakerManager();
  });

  afterEach(() => {
    manager.destroy();
  });

  describe('Breaker Creation and Retrieval', () => {
    test('should create new breaker on first access', () => {
      const breaker = manager.getBreaker('test-service');

      expect(breaker).toBeDefined();
      expect(breaker).toBeInstanceOf(CircuitBreaker);
      expect(breaker.getState()).toBe(CircuitState.CLOSED);
    });

    test('should return same breaker instance on subsequent calls', () => {
      const breaker1 = manager.getBreaker('test-service');
      const breaker2 = manager.getBreaker('test-service');

      expect(breaker1).toBe(breaker2);
    });

    test('should create breakers with custom options', () => {
      const breaker = manager.getBreaker('custom-service', {
        failureThreshold: 10,
        enableLogging: false
      });

      expect(breaker).toBeDefined();
      const stats = breaker.getStats();
      expect(stats.state).toBe(CircuitState.CLOSED);
    });

    test('should emit breaker-created event', (done) => {
      manager.on('breaker-created', (event) => {
        expect(event.name).toBe('new-service');
        done();
      });

      manager.getBreaker('new-service');
    });
  });

  describe('Breaker Removal', () => {
    test('should remove existing breaker', () => {
      manager.getBreaker('removable');

      const removed = manager.removeBreaker('removable');

      expect(removed).toBe(true);
      expect(manager.getBreakerNames()).not.toContain('removable');
    });

    test('should return false when removing non-existent breaker', () => {
      const removed = manager.removeBreaker('non-existent');

      expect(removed).toBe(false);
    });

    test('should emit breaker-removed event', (done) => {
      manager.getBreaker('to-remove');

      manager.on('breaker-removed', (event) => {
        expect(event.name).toBe('to-remove');
        done();
      });

      manager.removeBreaker('to-remove');
    });
  });

  describe('Breaker Listing', () => {
    test('should list all breaker names', () => {
      manager.getBreaker('service-1');
      manager.getBreaker('service-2');
      manager.getBreaker('service-3');

      const names = manager.getBreakerNames();

      expect(names).toHaveLength(3);
      expect(names).toContain('service-1');
      expect(names).toContain('service-2');
      expect(names).toContain('service-3');
    });

    test('should return empty array when no breakers exist', () => {
      const names = manager.getBreakerNames();

      expect(names).toEqual([]);
    });
  });

  describe('Statistics', () => {
    test('should get stats for all breakers', async () => {
      const breaker1 = manager.getBreaker('service-1', { enableLogging: false });
      const breaker2 = manager.getBreaker('service-2', { enableLogging: false });

      // Execute some calls
      await breaker1.execute(async () => 'success');
      await breaker2.execute(async () => 'success');

      const stats = manager.getAllStats();

      expect(Object.keys(stats)).toHaveLength(2);
      expect(stats['service-1']).toBeDefined();
      expect(stats['service-2']).toBeDefined();
      expect(stats['service-1'].totalCalls).toBe(1);
      expect(stats['service-2'].totalCalls).toBe(1);
    });

    test('should return empty object when no breakers exist', () => {
      const stats = manager.getAllStats();

      expect(stats).toEqual({});
    });
  });

  describe('Health Checks', () => {
    test('should get health check for all breakers', () => {
      manager.getBreaker('healthy-service');
      manager.getBreaker('unhealthy-service').forceOpen();

      const health = manager.getHealthCheck();

      expect(Object.keys(health)).toHaveLength(2);
      expect(health['healthy-service'].healthy).toBe(true);
      expect(health['unhealthy-service'].healthy).toBe(false);
    });

    test('should return empty object when no breakers exist', () => {
      const health = manager.getHealthCheck();

      expect(health).toEqual({});
    });
  });

  describe('Bulk Operations', () => {
    test('should reset all breakers', () => {
      const breaker1 = manager.getBreaker('service-1');
      const breaker2 = manager.getBreaker('service-2');

      breaker1.forceOpen();
      breaker2.forceOpen();

      expect(breaker1.getState()).toBe(CircuitState.OPEN);
      expect(breaker2.getState()).toBe(CircuitState.OPEN);

      manager.resetAll();

      expect(breaker1.getState()).toBe(CircuitState.CLOSED);
      expect(breaker2.getState()).toBe(CircuitState.CLOSED);
    });

    test('should emit all-breakers-reset event', (done) => {
      manager.getBreaker('service-1');

      manager.on('all-breakers-reset', () => {
        done();
      });

      manager.resetAll();
    });

    test('should destroy all breakers', () => {
      manager.getBreaker('service-1');
      manager.getBreaker('service-2');

      expect(manager.getBreakerNames()).toHaveLength(2);

      manager.destroy();

      expect(manager.getBreakerNames()).toEqual([]);
    });

    test('should clear all breakers and listeners on destroy', () => {
      manager.getBreaker('service-1');
      const listenerCount = manager.listenerCount('breaker-created');

      manager.destroy();

      expect(manager.getBreakerNames()).toEqual([]);
      expect(manager.listenerCount('breaker-created')).toBe(0);
    });
  });

  describe('Event Forwarding', () => {
    test('should forward breaker state-change events', (done) => {
      const breaker = manager.getBreaker('event-test', { enableLogging: false });

      manager.on('breaker-state-change', (event) => {
        expect(event.name).toBe('event-test');
        expect(event.previousState).toBe(CircuitState.CLOSED);
        expect(event.newState).toBe(CircuitState.OPEN);
        done();
      });

      breaker.forceOpen();
    });

    test('should forward breaker call-success events', (done) => {
      const breaker = manager.getBreaker('success-test', { enableLogging: false });

      manager.on('breaker-call-success', (event) => {
        expect(event.name).toBe('success-test');
        expect(event.result).toBe('ok');
        done();
      });

      breaker.execute(async () => 'ok');
    });

    test('should forward breaker call-failure events', (done) => {
      const breaker = manager.getBreaker('failure-test', { enableLogging: false });

      manager.on('breaker-call-failure', (event) => {
        expect(event.name).toBe('failure-test');
        expect(event.error).toBeInstanceOf(Error);
        done();
      });

      breaker.execute(async () => { throw new Error('test failure'); }).catch(() => {});
    });
  });
});
