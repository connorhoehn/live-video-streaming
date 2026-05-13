import * as http from 'http';
import { HealthServer } from '../../../src/cli/health';

/** Minimal mock that satisfies the NodeHandle surface used by HealthServer. */
function createMockHandle(overrides: Record<string, any> = {}) {
  return {
    id: 'test-node',
    isRunning: () => true,
    getMemberCount: () => 3,
    getCluster: () => ({
      getClusterHealth: () => ({
        totalNodes: 3,
        aliveNodes: 3,
        suspectNodes: 0,
        deadNodes: 0,
        healthRatio: 1.0,
        isHealthy: true,
      }),
    }),
    ...overrides,
  } as any;
}

/** Promise-based HTTP request helper using Node built-ins. */
function request(
  port: number,
  path: string,
  method = 'GET',
): Promise<{ statusCode: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path, method },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            resolve({ statusCode: res.statusCode!, body: JSON.parse(data) });
          } catch {
            resolve({ statusCode: res.statusCode!, body: data });
          }
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('HealthServer', () => {
  let server: HealthServer;

  afterEach(async () => {
    if (server?.isStarted()) {
      await server.stop();
    }
  });

  // ---- Lifecycle ---------------------------------------------------------

  describe('lifecycle', () => {
    it('starts and stops cleanly', async () => {
      server = new HealthServer({ port: 0 });
      await server.start();
      expect(server.isStarted()).toBe(true);
      await server.stop();
      expect(server.isStarted()).toBe(false);
    });

    it('isStarted() returns false before start', () => {
      server = new HealthServer({ port: 0 });
      expect(server.isStarted()).toBe(false);
    });

    it('isStarted() returns true after start and false after stop', async () => {
      server = new HealthServer({ port: 0 });
      expect(server.isStarted()).toBe(false);

      await server.start();
      expect(server.isStarted()).toBe(true);

      await server.stop();
      expect(server.isStarted()).toBe(false);
    });

    it('getAddress() returns null before start', () => {
      server = new HealthServer({ port: 0 });
      expect(server.getAddress()).toBeNull();
    });

    it('getAddress() returns bound host and port after start', async () => {
      server = new HealthServer({ port: 0 });
      await server.start();

      const addr = server.getAddress();
      expect(addr).not.toBeNull();
      expect(addr!.host).toBe('127.0.0.1');
      expect(typeof addr!.port).toBe('number');
      expect(addr!.port).toBeGreaterThan(0);
    });
  });

  // ---- GET /health -------------------------------------------------------

  describe('GET /health', () => {
    it('returns 200 with status, pid, and uptime', async () => {
      server = new HealthServer({ port: 0 });
      await server.start();
      const { port } = server.getAddress()!;

      const { statusCode, body } = await request(port, '/health');

      expect(statusCode).toBe(200);
      expect(body.status).toBe('ok');
      expect(body.pid).toBe(process.pid);
      expect(typeof body.uptime).toBe('number');
    });
  });

  // ---- GET /ready --------------------------------------------------------

  describe('GET /ready', () => {
    it('returns 503 before setReady(true)', async () => {
      server = new HealthServer({ port: 0 });
      await server.start();
      const { port } = server.getAddress()!;

      const { statusCode, body } = await request(port, '/ready');

      expect(statusCode).toBe(503);
      expect(body.status).toBe('not_ready');
      expect(body.reason).toBeDefined();
    });

    it('returns 200 after setReady(true) with a running node handle', async () => {
      server = new HealthServer({ port: 0 });
      const mockHandle = createMockHandle();
      server.setNodeHandle(mockHandle);
      server.setReady(true);
      await server.start();
      const { port } = server.getAddress()!;

      const { statusCode, body } = await request(port, '/ready');

      expect(statusCode).toBe(200);
      expect(body.status).toBe('ready');
      expect(body.nodeId).toBe('test-node');
      expect(body.members).toBe(3);
    });

    it('returns 503 after setReady(false) (shutdown)', async () => {
      server = new HealthServer({ port: 0 });
      const mockHandle = createMockHandle();
      server.setNodeHandle(mockHandle);
      server.setReady(true);
      await server.start();
      const { port } = server.getAddress()!;

      // Verify ready first
      const ready = await request(port, '/ready');
      expect(ready.statusCode).toBe(200);

      // Simulate shutdown
      server.setReady(false);

      const { statusCode, body } = await request(port, '/ready');
      expect(statusCode).toBe(503);
      expect(body.status).toBe('not_ready');
    });
  });

  // ---- GET /health/detailed ----------------------------------------------

  describe('GET /health/detailed', () => {
    it('returns cluster health data when node handle is set', async () => {
      server = new HealthServer({ port: 0 });
      const mockHandle = createMockHandle();
      server.setNodeHandle(mockHandle);
      server.setReady(true);
      await server.start();
      const { port } = server.getAddress()!;

      const { statusCode, body } = await request(port, '/health/detailed');

      expect(statusCode).toBe(200);
      expect(body.status).toBe('healthy');
      expect(body.pid).toBe(process.pid);
      expect(typeof body.uptime).toBe('number');
      expect(body.ready).toBe(true);
      expect(body.nodeId).toBe('test-node');
      expect(body.cluster).toEqual({
        totalNodes: 3,
        aliveNodes: 3,
        suspectNodes: 0,
        deadNodes: 0,
        healthRatio: 1.0,
        isHealthy: true,
      });
    });

    it('returns 503 when no node handle is set', async () => {
      server = new HealthServer({ port: 0 });
      await server.start();
      const { port } = server.getAddress()!;

      const { statusCode, body } = await request(port, '/health/detailed');

      expect(statusCode).toBe(503);
      expect(body.status).toBe('unavailable');
      expect(body.reason).toContain('no node handle');
    });

    it('returns 503 when cluster is unhealthy', async () => {
      server = new HealthServer({ port: 0 });
      const mockHandle = createMockHandle({
        getCluster: () => ({
          getClusterHealth: () => ({
            totalNodes: 3,
            aliveNodes: 1,
            suspectNodes: 1,
            deadNodes: 1,
            healthRatio: 0.33,
            isHealthy: false,
          }),
        }),
      });
      server.setNodeHandle(mockHandle);
      await server.start();
      const { port } = server.getAddress()!;

      const { statusCode, body } = await request(port, '/health/detailed');

      expect(statusCode).toBe(503);
      expect(body.status).toBe('unhealthy');
      expect(body.cluster.isHealthy).toBe(false);
    });
  });

  // ---- Error routes ------------------------------------------------------

  describe('error routes', () => {
    it('returns 404 for unknown paths', async () => {
      server = new HealthServer({ port: 0 });
      await server.start();
      const { port } = server.getAddress()!;

      const { statusCode, body } = await request(port, '/nonexistent');

      expect(statusCode).toBe(404);
      expect(body.error).toBe('Not found');
    });

    it('returns 405 for non-GET methods', async () => {
      server = new HealthServer({ port: 0 });
      await server.start();
      const { port } = server.getAddress()!;

      const { statusCode, body } = await request(port, '/health', 'POST');

      expect(statusCode).toBe(405);
      expect(body.error).toBe('Method not allowed');
    });
  });
});
