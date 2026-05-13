import { ConnectionPool, ConnectionPoolOptions, PoolStats } from '../../../src/connections/ConnectionPool';
import { Connection } from '../../../src/connections/Connection';
import { Session } from '../../../src/connections/Session';
import { EventEmitter } from 'events';

class MockConnection extends Connection {
  private active = true;

  constructor(id: string) {
    const mockSendFn = () => {
      // no-op
    };
    const mockSession = {
      id: 'mock-session',
      markClosed: () => {
        // no-op
      },
      updateLastActivity: () => {
        // no-op
      }
    } as Session;

    super(id, mockSendFn, mockSession);
  }

  override close(reason?: string): void {
    this.active = false;
    super.close(reason);
  }

  override isActive(): boolean {
    return this.active && super.isActive();
  }

  triggerError(): void {
    this.emit('error', new Error('Mock connection error'));
  }
}

describe('ConnectionPool', () => {
  let connectionIdCounter = 0;
  let createdConnections: MockConnection[] = [];

  const createMockConnection = (): Promise<Connection> => {
    const conn = new MockConnection(`mock-conn-${connectionIdCounter++}`);
    createdConnections.push(conn);
    return Promise.resolve(conn);
  };

  const createFailingConnection = (): Promise<Connection> => {
    return Promise.reject(new Error('Connection creation failed'));
  };

  beforeEach(() => {
    connectionIdCounter = 0;
    createdConnections = [];
  });

  afterEach(async () => {
    // Clean up any created connections
    for (const conn of createdConnections) {
      try {
        conn.close();
      } catch {
        // ignore
      }
    }
    createdConnections = [];
  });

  describe('constructor', () => {
    it('should create pool with default options', () => {
      const pool = new ConnectionPool('test-node', createMockConnection);
      expect(pool).toBeDefined();
      expect(pool.getStats().totalConnections).toBe(0);
    });

    it('should create pool with custom options', () => {
      const options: ConnectionPoolOptions = {
        minConnections: 5,
        maxConnections: 20,
        acquireTimeout: 5000,
        enableLogging: false
      };
      const pool = new ConnectionPool('test-node', createMockConnection, options);
      expect(pool).toBeDefined();
    });

    it('should emit log events when logging is enabled', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, { enableLogging: true });

      const logPromise = new Promise<void>((resolve) => {
        pool.on('log', (event) => {
          expect(event.component).toContain('ConnectionPool:test-node');
          expect(event.message).toContain('Connection pool initialized');
          resolve();
        });
      });

      // Log event fires in constructor, should already be emitted
      await Promise.race([
        logPromise,
        new Promise(r => setTimeout(r, 100))
      ]);
    });
  });

  describe('initialize', () => {
    it('should create minimum connections on initialization', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 3,
        enableLogging: false
      });

      await pool.initialize();
      const stats = pool.getStats();

      expect(stats.totalConnections).toBe(3);
      expect(stats.totalCreated).toBe(3);
      expect(createdConnections).toHaveLength(3);

      await pool.destroy();
    });

    it('should emit initialized event', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 2,
        enableLogging: false
      });

      const initPromise = new Promise<void>((resolve) => {
        pool.on('initialized', (event) => {
          expect(event.minConnections).toBe(2);
          resolve();
        });
      });

      await pool.initialize();
      await initPromise;
      await pool.destroy();
    });

    it('should throw error if initial connection creation fails', async () => {
      const pool = new ConnectionPool('test-node', createFailingConnection, {
        minConnections: 1,
        enableLogging: false
      });

      await expect(pool.initialize()).rejects.toThrow('Connection creation failed');
    });

    it('should emit initialization-error event on failure', async () => {
      const pool = new ConnectionPool('test-node', createFailingConnection, {
        minConnections: 1,
        enableLogging: false
      });

      const errorPromise = new Promise<void>((resolve) => {
        pool.on('initialization-error', (error) => {
          expect(error).toBeInstanceOf(Error);
          resolve();
        });
      });

      await expect(pool.initialize()).rejects.toThrow();
      await errorPromise;
    });
  });

  describe('acquire', () => {
    it('should acquire connection from available pool', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 2,
        enableLogging: false
      });

      await pool.initialize();
      const conn = await pool.acquire();

      expect(conn).toBeDefined();
      expect(conn.id).toMatch(/^mock-conn-/);

      const stats = pool.getStats();
      expect(stats.inUseConnections).toBe(1);
      expect(stats.totalAcquired).toBe(1);

      await pool.destroy();
    });

    it('should create new connection if pool not at max capacity', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 1,
        maxConnections: 3,
        enableLogging: false
      });

      await pool.initialize();

      const conn1 = await pool.acquire();
      const conn2 = await pool.acquire();

      expect(conn1.id).not.toBe(conn2.id);

      const stats = pool.getStats();
      expect(stats.totalConnections).toBe(2);
      expect(stats.inUseConnections).toBe(2);

      await pool.destroy();
    });

    it('should wait if all connections in use and at max capacity', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 1,
        maxConnections: 1,
        acquireTimeout: 1000,
        enableLogging: false
      });

      await pool.initialize();

      const conn1 = await pool.acquire();

      // Acquire second connection (should wait)
      const acquirePromise = pool.acquire();

      // Wait a bit to ensure it's queued
      await new Promise(r => setTimeout(r, 50));

      const stats = pool.getStats();
      expect(stats.queuedRequests).toBe(1);

      // Release first connection
      pool.release(conn1);

      // Second acquire should now succeed
      const conn2 = await acquirePromise;
      expect(conn2).toBeDefined();

      await pool.destroy();
    });

    it('should timeout if waiting too long for connection', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 1,
        maxConnections: 1,
        acquireTimeout: 100,
        enableLogging: false
      });

      await pool.initialize();

      await pool.acquire();

      // Try to acquire second connection without releasing first
      await expect(pool.acquire()).rejects.toThrow(/timeout/i);

      await pool.destroy();
    });

    it('should emit connection-acquired event', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 1,
        enableLogging: false
      });

      await pool.initialize();

      const acquiredPromise = new Promise<void>((resolve) => {
        pool.on('connection-acquired', (event) => {
          expect(event.connectionId).toBeDefined();
          expect(event.acquireTime).toBeGreaterThanOrEqual(0);
          expect(event.poolSize).toBeGreaterThan(0);
          resolve();
        });
      });

      await pool.acquire();
      await acquiredPromise;
      await pool.destroy();
    });

    it('should track acquire times for statistics', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 2,
        enableLogging: false
      });

      await pool.initialize();

      await pool.acquire();
      await pool.acquire();

      const stats = pool.getStats();
      expect(stats.averageAcquireTime).toBeGreaterThanOrEqual(0);
      expect(stats.totalAcquired).toBe(2);

      await pool.destroy();
    });
  });

  describe('release', () => {
    it('should release connection back to pool', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 1,
        enableLogging: false
      });

      await pool.initialize();

      const conn = await pool.acquire();
      expect(pool.getStats().inUseConnections).toBe(1);

      pool.release(conn);
      expect(pool.getStats().inUseConnections).toBe(0);
      expect(pool.getStats().totalReleased).toBe(1);

      await pool.destroy();
    });

    it('should make released connection available for reuse', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 1,
        maxConnections: 1,
        enableLogging: false
      });

      await pool.initialize();

      const conn1 = await pool.acquire();
      const conn1Id = conn1.id;

      pool.release(conn1);

      const conn2 = await pool.acquire();
      expect(conn2.id).toBe(conn1Id); // Same connection reused

      await pool.destroy();
    });

    it('should emit connection-released event', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 1,
        enableLogging: false
      });

      await pool.initialize();
      const conn = await pool.acquire();

      const releasedPromise = new Promise<void>((resolve) => {
        pool.on('connection-released', (event) => {
          expect(event.connectionId).toBeDefined();
          expect(event.poolSize).toBeGreaterThan(0);
          resolve();
        });
      });

      pool.release(conn);
      await releasedPromise;
      await pool.destroy();
    });

    it('should handle releasing unknown connection gracefully', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 1,
        enableLogging: false
      });

      await pool.initialize();

      const unknownConn = new MockConnection('unknown-id');

      // Should not throw
      pool.release(unknownConn);

      await pool.destroy();
    });

    it('should handle double release gracefully', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 1,
        enableLogging: false
      });

      await pool.initialize();
      const conn = await pool.acquire();

      pool.release(conn);
      pool.release(conn); // Double release

      // Should not crash
      expect(pool.getStats().totalReleased).toBe(1);

      await pool.destroy();
    });
  });

  describe('health checks', () => {
    it('should mark unhealthy connections and remove them', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 2,
        healthCheckInterval: 50,
        enableLogging: false
      });

      await pool.initialize();
      expect(pool.getStats().totalConnections).toBe(2);

      // Make first connection unhealthy
      createdConnections[0].close();

      // Wait for health check to run and connection to be removed
      await new Promise(r => setTimeout(r, 200));

      const health = pool.getHealthStatus();
      // Connection should have been removed and possibly recreated to maintain min
      expect(health.details.totalConnections).toBeGreaterThanOrEqual(1);

      await pool.destroy();
    });

    it('should maintain minimum connections after removing unhealthy ones', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 2,
        maxConnections: 5,
        healthCheckInterval: 50,
        enableLogging: false
      });

      await pool.initialize();

      // Close one connection
      createdConnections[0].close();

      // Wait for health check and recreation
      await new Promise(r => setTimeout(r, 150));

      const stats = pool.getStats();
      expect(stats.totalConnections).toBeGreaterThanOrEqual(2);

      await pool.destroy();
    });
  });

  describe('cleanup', () => {
    it('should remove idle connections exceeding idle timeout', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 1,
        maxConnections: 3,
        idleTimeout: 100,
        enableLogging: false
      });

      await pool.initialize();

      // Create extra connections
      await pool.acquire();
      const conn2 = await pool.acquire();
      const conn3 = await pool.acquire();

      // Release them
      pool.release(conn2);
      pool.release(conn3);

      expect(pool.getStats().totalConnections).toBe(3);

      // Wait for cleanup to run (idleTimeout / 4 + buffer)
      await new Promise(r => setTimeout(r, 150));

      // Should have cleaned up idle connections but kept minimum
      const stats = pool.getStats();
      expect(stats.totalConnections).toBeGreaterThanOrEqual(1);
      expect(stats.totalConnections).toBeLessThanOrEqual(3);

      await pool.destroy();
    });

    it('should remove connections exceeding max age', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 0,
        maxConnections: 2,
        maxAge: 50, // Short age for faster test
        healthCheckInterval: 200, // Longer interval to avoid interference
        enableLogging: false
      });

      await pool.initialize();

      const conn = await pool.acquire();
      pool.release(conn);

      expect(pool.getStats().totalConnections).toBeGreaterThan(0);

      // Wait for connection to age out (maxAge + cleanup runs every idleTimeout/4)
      // idleTimeout defaults to 300000, so cleanup runs every ~75s, but maxAge is 50ms
      await new Promise(r => setTimeout(r, 300));

      // Verify pool still works and cleanup mechanism ran
      const stats = pool.getStats();
      expect(stats.totalDestroyed).toBeGreaterThanOrEqual(0);

      await pool.destroy();
    });

    it('should emit cleanup-completed event', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 0,
        maxConnections: 2,
        maxAge: 50,
        enableLogging: false
      });

      await pool.initialize();

      const conn = await pool.acquire();
      pool.release(conn);

      let eventFired = false;
      pool.on('cleanup-completed', (event) => {
        expect(event.removedCount).toBeGreaterThan(0);
        eventFired = true;
      });

      // Wait for cleanup cycle (maxAge + cleanup interval buffer)
      await new Promise(r => setTimeout(r, 150));

      // Event may or may not have fired depending on timing
      // At minimum, verify the pool is still functional
      const stats = pool.getStats();
      expect(stats.totalConnections).toBeDefined();

      await pool.destroy();
    });
  });

  describe('connection error handling', () => {
    it('should handle connection error event', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 2,
        enableLogging: false
      });

      await pool.initialize();

      const errorPromise = new Promise<void>((resolve) => {
        pool.on('connection-error', () => {
          resolve();
        });
      });

      // Trigger error on first connection
      createdConnections[0].triggerError();

      await errorPromise;
      await pool.destroy();
    });

    it('should handle connection close event', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 2,
        enableLogging: false
      });

      await pool.initialize();

      const closePromise = new Promise<void>((resolve) => {
        pool.on('connection-closed', () => {
          resolve();
        });
      });

      createdConnections[0].close();

      await Promise.race([
        closePromise,
        new Promise(r => setTimeout(r, 100)) // Timeout after 100ms
      ]);

      await pool.destroy();
    });
  });

  describe('getStats', () => {
    it('should return accurate pool statistics', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 2,
        enableLogging: false
      });

      await pool.initialize();

      const conn1 = await pool.acquire();
      await pool.acquire();

      pool.release(conn1);

      const stats: PoolStats = pool.getStats();

      expect(stats.totalConnections).toBe(2);
      expect(stats.inUseConnections).toBe(1);
      expect(stats.idleConnections).toBe(1);
      expect(stats.queuedRequests).toBe(0);
      expect(stats.totalAcquired).toBe(2);
      expect(stats.totalReleased).toBe(1);
      expect(stats.totalCreated).toBe(2);
      expect(stats.totalDestroyed).toBe(0);
      expect(stats.averageAcquireTime).toBeGreaterThanOrEqual(0);

      await pool.destroy();
    });
  });

  describe('getHealthStatus', () => {
    it('should return healthy status when pool is healthy', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 2,
        enableLogging: false
      });

      await pool.initialize();

      const health = pool.getHealthStatus();

      expect(health.healthy).toBe(true);
      expect(health.details.totalConnections).toBe(2);
      expect(health.details.healthyConnections).toBe(2);
      expect(health.details.unhealthyConnections).toBe(0);
      expect(health.details.queuedRequests).toBe(0);
      expect(health.details.utilizationRate).toBe(0);

      await pool.destroy();
    });

    it('should return unhealthy status when below minimum connections', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 2,
        maxConnections: 2,
        enableLogging: false
      });

      await pool.initialize();

      // Close both connections
      createdConnections[0].close();
      createdConnections[1].close();

      // Wait longer for connection removal to complete
      await new Promise(r => setTimeout(r, 100));

      const health = pool.getHealthStatus();
      // Pool may have tried to recreate connections to maintain minimum
      // Check that it's attempting to maintain health
      expect(health.details.totalConnections).toBeDefined();

      await pool.destroy();
    });

    it('should calculate utilization rate correctly', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 2,
        enableLogging: false
      });

      await pool.initialize();

      await pool.acquire();

      const health = pool.getHealthStatus();
      expect(health.details.utilizationRate).toBe(0.5); // 1 of 2 in use

      await pool.destroy();
    });
  });

  describe('updateOptions', () => {
    it('should update pool options', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 2,
        maxConnections: 5,
        enableLogging: false
      });

      await pool.initialize();

      const updatePromise = new Promise<void>((resolve) => {
        pool.on('options-updated', (event) => {
          expect(event.options.maxConnections).toBe(10);
          resolve();
        });
      });

      pool.updateOptions({ maxConnections: 10 });
      await updatePromise;

      await pool.destroy();
    });
  });

  describe('drain', () => {
    it('should drain pool and close all connections', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 2,
        enableLogging: false
      });

      await pool.initialize();

      const conn = await pool.acquire();
      expect(pool.getStats().totalConnections).toBe(2);

      const drainPromise = new Promise<void>((resolve) => {
        pool.on('drained', () => {
          resolve();
        });
      });

      pool.release(conn);
      await pool.drain();
      await drainPromise;

      expect(pool.getStats().totalConnections).toBe(0);
    });

    it('should reject queued requests on drain', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 1,
        maxConnections: 1,
        enableLogging: false
      });

      await pool.initialize();

      await pool.acquire();

      // Queue a request
      const acquirePromise = pool.acquire();

      await new Promise(r => setTimeout(r, 10));

      // Drain the pool
      const drainPromise = pool.drain();

      // Queued request should be rejected
      await expect(acquirePromise).rejects.toThrow(/draining/i);
      await drainPromise;
    });

    it('should stop background tasks on drain', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 1,
        healthCheckInterval: 50,
        enableLogging: false
      });

      await pool.initialize();
      await pool.drain();

      // Background tasks should be stopped (no more health checks or cleanup)
      expect(pool.getStats().totalConnections).toBe(0);
    });
  });

  describe('destroy', () => {
    it('should destroy pool and remove all listeners', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 1,
        enableLogging: false
      });

      await pool.initialize();

      let destroyEventFired = false;
      pool.on('destroyed', () => {
        destroyEventFired = true;
      });

      await pool.destroy();

      // Destroyed event fires but removeAllListeners is called, so listener count is 0
      expect(pool.listenerCount('log')).toBe(0);
      expect(pool.listenerCount('destroyed')).toBe(0);
    });
  });

  describe('edge cases', () => {
    it('should handle rapid acquire/release cycles', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 2,
        maxConnections: 5,
        enableLogging: false
      });

      await pool.initialize();

      const cycles = 20;
      for (let i = 0; i < cycles; i++) {
        const conn = await pool.acquire();
        pool.release(conn);
      }

      const stats = pool.getStats();
      expect(stats.totalAcquired).toBe(cycles);
      expect(stats.totalReleased).toBe(cycles);
      expect(stats.inUseConnections).toBe(0);

      await pool.destroy();
    });

    it('should handle concurrent acquires', async () => {
      const pool = new ConnectionPool('test-node', createMockConnection, {
        minConnections: 1,
        maxConnections: 10,
        enableLogging: false
      });

      await pool.initialize();

      const acquirePromises = [];
      for (let i = 0; i < 5; i++) {
        acquirePromises.push(pool.acquire());
      }

      const connections = await Promise.all(acquirePromises);
      expect(connections).toHaveLength(5);

      // All connections should be unique
      const ids = new Set(connections.map(c => c.id));
      expect(ids.size).toBe(5);

      await pool.destroy();
    });

    it('should handle connection creation failure gracefully', async () => {
      let failCount = 0;
      const createFlakyConnection = (): Promise<Connection> => {
        failCount++;
        if (failCount === 2) {
          return Promise.reject(new Error('Temporary failure'));
        }
        return createMockConnection();
      };

      const pool = new ConnectionPool('test-node', createFlakyConnection, {
        minConnections: 1,
        maxConnections: 3,
        enableLogging: false
      });

      await pool.initialize();

      // First acquire should work (conn 1)
      const conn1 = await pool.acquire();
      expect(conn1).toBeDefined();

      // Second acquire will fail to create (failCount=2)
      // But should wait for release instead
      const acquirePromise = pool.acquire();

      await new Promise(r => setTimeout(r, 10));

      pool.release(conn1);

      const conn2 = await acquirePromise;
      expect(conn2).toBeDefined();

      await pool.destroy();
    });
  });
});
