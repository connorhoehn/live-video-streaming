/**
 * Unit tests for `_runNode.ts` validation paths.
 *
 * These tests exercise the early-return branches that run before `createNode`
 * is ever called, so no real cluster or network is needed.
 *
 * Covers:
 *   - Port conflict: healthPort == transport port
 *   - Port conflict: metricsPort == transport port
 *   - Port conflict: metricsPort == healthPort
 *   - requireSeeds guard: join command with empty seedNodes
 *   - writePidFile failure: sets exitCode=1 and returns early
 */

import { runNode } from '../../../src/cli/commands/_runNode';
import type { ResolvedConfig } from '../../../src/cli/config';

// Mock createNode so tests that reach that line don't start a real node.
jest.mock('../../../src/frontdoor', () => ({
  createNode: jest.fn().mockResolvedValue({
    id: 'test-node',
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
  }),
}));

// Mock pidfile so writePidFile is controllable.
jest.mock('../../../src/cli/pidfile', () => ({
  writePidFile: jest.fn().mockResolvedValue(undefined),
  removePidFile: jest.fn().mockResolvedValue(undefined),
  removePidFileSync: jest.fn(),
}));

// Mock HealthServer to avoid real HTTP.
jest.mock('../../../src/cli/health', () => ({
  HealthServer: jest.fn().mockImplementation(() => ({
    setNodeHandle: jest.fn(),
    start: jest.fn().mockResolvedValue(undefined),
    setReady: jest.fn(),
    stop: jest.fn().mockResolvedValue(undefined),
  })),
}));

// Mock metrics to avoid real HTTP/registry overhead.
jest.mock('../../../src/monitoring/metrics', () => ({
  MetricsRegistry: jest.fn().mockImplementation(() => ({})),
  PrometheusHttpExporter: jest.fn().mockImplementation(() => ({
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
  })),
}));

import { createNode } from '../../../src/frontdoor';
import { writePidFile, removePidFile } from '../../../src/cli/pidfile';
import { HealthServer } from '../../../src/cli/health';
import { PrometheusHttpExporter } from '../../../src/monitoring/metrics';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeConfig(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    port: 8080,
    host: '0.0.0.0',
    transport: 'websocket',
    coordinator: 'gossip',
    seedNodes: [],
    enableLogging: false,
    outputJson: false,
    logFormat: 'text',
    drainTimeout: 30_000,
    maxShutdownWait: 10_000,
    ...overrides,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('runNode validation paths', () => {
  let consoleErrors: string[] = [];
  const originalError = console.error;
  // Track SIGINT/SIGTERM listeners added during each test so we can remove them.
  const addedListeners: Array<[string, (...args: any[]) => void]> = [];
  let processOnSpy: jest.SpyInstance;

  beforeEach(() => {
    consoleErrors = [];
    console.error = (...args: any[]) => {
      consoleErrors.push(args.join(' '));
    };
    process.exitCode = undefined;
    jest.clearAllMocks();

    processOnSpy = jest.spyOn(process, 'on').mockImplementation(
      (event: string | symbol, listener: (...args: any[]) => void) => {
        if (event === 'SIGINT' || event === 'SIGTERM' || event === 'SIGHUP' || event === 'exit') {
          addedListeners.push([event as string, listener]);
        }
        return process;
      }
    );
  });

  afterEach(() => {
    console.error = originalError;
    process.exitCode = undefined;
    processOnSpy.mockRestore();
    for (const [event, listener] of addedListeners) {
      process.off(event, listener);
    }
    addedListeners.length = 0;
  });

  // ─── port conflict: healthPort == transport port ─────────────────────────

  describe('port conflicts', () => {
    it('sets exitCode=1 when healthPort equals transport port', async () => {
      await runNode(makeConfig({ port: 8080, healthPort: 8080 }), {
        requireSeeds: false,
        eventName: 'started',
        errorPrefix: 'start node',
      });

      expect(process.exitCode).toBe(1);
      expect(consoleErrors.some(e => e.includes('Port conflict') && e.includes('health-port'))).toBe(true);
    });

    it('sets exitCode=1 when metricsPort equals transport port', async () => {
      await runNode(makeConfig({ port: 8080, metricsPort: 8080 }), {
        requireSeeds: false,
        eventName: 'started',
        errorPrefix: 'start node',
      });

      expect(process.exitCode).toBe(1);
      expect(consoleErrors.some(e => e.includes('Port conflict') && e.includes('metrics-port'))).toBe(true);
    });

    it('sets exitCode=1 when metricsPort equals healthPort', async () => {
      await runNode(makeConfig({ port: 8080, healthPort: 9000, metricsPort: 9000 }), {
        requireSeeds: false,
        eventName: 'started',
        errorPrefix: 'start node',
      });

      expect(process.exitCode).toBe(1);
      expect(consoleErrors.some(e => e.includes('Port conflict') && e.includes('metrics-port'))).toBe(true);
    });

    it('does not set exitCode when all ports are distinct', async () => {
      // All ports distinct — will proceed past port checks, then call createNode
      // (which is mocked; start() is also mocked so it won't hang)
      // We just verify no port-conflict error was logged
      await runNode(makeConfig({ port: 8080, healthPort: 9000, metricsPort: 9090 }), {
        requireSeeds: false,
        eventName: 'started',
        errorPrefix: 'start node',
      });

      expect(consoleErrors.some(e => e.includes('Port conflict'))).toBe(false);
    });
  });

  // ─── requireSeeds guard ──────────────────────────────────────────────────

  describe('requireSeeds guard', () => {
    it('sets exitCode=1 when requireSeeds is true and seedNodes is empty', async () => {
      await runNode(makeConfig({ seedNodes: [] }), {
        requireSeeds: true,
        eventName: 'joined',
        errorPrefix: 'join cluster',
      });

      expect(process.exitCode).toBe(1);
      expect(consoleErrors.some(e => e.includes('seed node'))).toBe(true);
    });

    it('does not set exitCode when seedNodes are provided', async () => {
      await runNode(makeConfig({ seedNodes: ['localhost:8081'] }), {
        requireSeeds: true,
        eventName: 'joined',
        errorPrefix: 'join cluster',
      });

      expect(consoleErrors.some(e => e.includes('seed node'))).toBe(false);
    });
  });

  // ─── writePidFile failure ────────────────────────────────────────────────

  describe('writePidFile failure', () => {
    it('sets exitCode=1 and returns early when writePidFile throws', async () => {
      (writePidFile as jest.Mock).mockRejectedValueOnce(new Error('permission denied'));

      await runNode(makeConfig({ pidFile: '/run/dcore.pid' }), {
        requireSeeds: false,
        eventName: 'started',
        errorPrefix: 'start node',
      });

      expect(process.exitCode).toBe(1);
      expect(consoleErrors.some(e => e.includes('PID file'))).toBe(true);
    });
  });

  // ─── handle.start() failure ───────────────────────────────────────────────

  describe('handle.start() failure', () => {
    let logSpy: jest.SpyInstance;
    beforeEach(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(() => {}); });
    afterEach(() => { logSpy.mockRestore(); });

    it('sets exitCode=1 and prints error on generic start failure', async () => {
      (createNode as jest.Mock).mockResolvedValueOnce({
        id: 'test-node',
        start: jest.fn().mockRejectedValueOnce(new Error('network error')),
        stop: jest.fn().mockResolvedValue(undefined),
      });
      await runNode(makeConfig(), { requireSeeds: false, eventName: 'started', errorPrefix: 'start node' });
      expect(process.exitCode).toBe(1);
      expect(consoleErrors.some(e => e.includes('start node'))).toBe(true);
    });

    it('formats EADDRINUSE errors with port info', async () => {
      const err = Object.assign(new Error('EADDRINUSE'), { code: 'EADDRINUSE', port: 8080 });
      (createNode as jest.Mock).mockResolvedValueOnce({
        id: 'test-node',
        start: jest.fn().mockRejectedValueOnce(err),
        stop: jest.fn().mockResolvedValue(undefined),
      });
      await runNode(makeConfig(), { requireSeeds: false, eventName: 'started', errorPrefix: 'start node' });
      expect(process.exitCode).toBe(1);
      expect(consoleErrors.some(e => e.includes('already in use'))).toBe(true);
    });

    it('removes pidFile when start fails and pidFile is configured', async () => {
      (createNode as jest.Mock).mockResolvedValueOnce({
        id: 'test-node',
        start: jest.fn().mockRejectedValueOnce(new Error('fail')),
        stop: jest.fn().mockResolvedValue(undefined),
      });
      await runNode(makeConfig({ pidFile: '/run/dcore.pid' }), {
        requireSeeds: false, eventName: 'started', errorPrefix: 'start node',
      });
      expect(removePidFile as jest.Mock).toHaveBeenCalledWith('/run/dcore.pid');
    });
  });

  // ─── happy path output ────────────────────────────────────────────────────

  describe('happy path output', () => {
    let logSpy: jest.SpyInstance;
    beforeEach(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(() => {}); });
    afterEach(() => { logSpy.mockRestore(); });

    it('logs "dcore: ready" after successful node start', async () => {
      await runNode(makeConfig(), { requireSeeds: false, eventName: 'started', errorPrefix: 'start node' });
      expect(logSpy).toHaveBeenCalledWith('dcore: ready');
    });

    it('outputs JSON when outputJson is true', async () => {
      await runNode(makeConfig({ outputJson: true }), {
        requireSeeds: false, eventName: 'started', errorPrefix: 'start node',
      });
      const jsonCall = logSpy.mock.calls.find(c => {
        try { const p = JSON.parse(c[0]); return p.event === 'started'; } catch { return false; }
      });
      expect(jsonCall).toBeDefined();
    });

    it('registers SIGINT and SIGTERM handlers', async () => {
      await runNode(makeConfig(), { requireSeeds: false, eventName: 'started', errorPrefix: 'start node' });
      const events = addedListeners.map(([e]) => e);
      expect(events).toContain('SIGINT');
      expect(events).toContain('SIGTERM');
    });

    it('registers SIGHUP handler when originalFlags is provided', async () => {
      await runNode(makeConfig(), {
        requireSeeds: false, eventName: 'started', errorPrefix: 'start node',
        originalFlags: { port: 8080 } as any,
      });
      expect(addedListeners.map(([e]) => e)).toContain('SIGHUP');
    });

    it('registers exit handler when pidFile is configured', async () => {
      await runNode(makeConfig({ pidFile: '/run/dcore.pid' }), {
        requireSeeds: false, eventName: 'started', errorPrefix: 'start node',
      });
      expect(addedListeners.map(([e]) => e)).toContain('exit');
    });

    it('prints region/zone/role info when provided', async () => {
      await runNode(makeConfig({ region: 'us-east-1', zone: 'zone-a', role: 'leader' }), {
        requireSeeds: false, eventName: 'started', errorPrefix: 'start node',
      });
      const printed = logSpy.mock.calls.map(c => c[0]).join('\n');
      expect(printed).toContain('us-east-1');
      expect(printed).toContain('zone-a');
      expect(printed).toContain('leader');
    });

    it('prints seed nodes when provided', async () => {
      await runNode(makeConfig({ seedNodes: ['localhost:9000'] }), {
        requireSeeds: false, eventName: 'joined', errorPrefix: 'join cluster',
      });
      const printed = logSpy.mock.calls.map(c => c[0]).join('\n');
      expect(printed).toContain('localhost:9000');
    });
  });

  // ─── health server path ───────────────────────────────────────────────────

  describe('health server', () => {
    let logSpy: jest.SpyInstance;
    beforeEach(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(() => {}); });
    afterEach(() => { logSpy.mockRestore(); });

    it('creates and starts HealthServer when healthPort is configured', async () => {
      await runNode(makeConfig({ healthPort: 9000 }), {
        requireSeeds: false, eventName: 'started', errorPrefix: 'start node',
      });
      const instance = (HealthServer as jest.Mock).mock.results[0].value;
      expect(instance.start).toHaveBeenCalledTimes(1);
      expect(instance.setReady).toHaveBeenCalledWith(true);
    });

    it('continues (non-fatal) when health server start fails', async () => {
      (HealthServer as jest.Mock).mockImplementationOnce(() => ({
        setNodeHandle: jest.fn(),
        start: jest.fn().mockRejectedValueOnce(new Error('bind error')),
        setReady: jest.fn(),
        stop: jest.fn().mockResolvedValue(undefined),
      }));
      await runNode(makeConfig({ healthPort: 9000 }), {
        requireSeeds: false, eventName: 'started', errorPrefix: 'start node',
      });
      // Node still starts despite health server failure (non-fatal)
      expect(process.exitCode).toBeUndefined();
      expect(consoleErrors.some(e => e.includes('health server'))).toBe(true);
    });
  });

  // ─── metrics exporter path ────────────────────────────────────────────────

  describe('metrics exporter', () => {
    let logSpy: jest.SpyInstance;
    beforeEach(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(() => {}); });
    afterEach(() => { logSpy.mockRestore(); });

    it('creates and starts PrometheusHttpExporter when metricsPort is configured', async () => {
      await runNode(makeConfig({ metricsPort: 9090 }), {
        requireSeeds: false, eventName: 'started', errorPrefix: 'start node',
      });
      const instance = (PrometheusHttpExporter as jest.Mock).mock.results[0].value;
      expect(instance.start).toHaveBeenCalledTimes(1);
    });

    it('continues (non-fatal) when metrics exporter start fails', async () => {
      (PrometheusHttpExporter as jest.Mock).mockImplementationOnce(() => ({
        start: jest.fn().mockRejectedValueOnce(new Error('metrics bind error')),
        stop: jest.fn().mockResolvedValue(undefined),
      }));
      await runNode(makeConfig({ metricsPort: 9090 }), {
        requireSeeds: false, eventName: 'started', errorPrefix: 'start node',
      });
      expect(process.exitCode).toBeUndefined();
      expect(consoleErrors.some(e => e.includes('metrics exporter'))).toBe(true);
    });
  });

  // ─── shutdown via SIGINT ──────────────────────────────────────────────────

  describe('shutdown signal handler', () => {
    let logSpy: jest.SpyInstance;
    let mockHandle: { id: string; start: jest.Mock; stop: jest.Mock };

    beforeEach(() => {
      logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      mockHandle = {
        id: 'test-node',
        start: jest.fn().mockResolvedValue(undefined),
        stop: jest.fn().mockResolvedValue(undefined),
      };
      (createNode as jest.Mock).mockResolvedValue(mockHandle);
    });
    afterEach(() => { logSpy.mockRestore(); });

    it('calls handle.stop() when SIGINT fires', async () => {
      await runNode(makeConfig(), { requireSeeds: false, eventName: 'started', errorPrefix: 'start node' });
      const sigintHandler = addedListeners.find(([e]) => e === 'SIGINT')?.[1];
      await sigintHandler?.();
      expect(mockHandle.stop).toHaveBeenCalledTimes(1);
    });

    it('calls handle.stop() when SIGTERM fires', async () => {
      await runNode(makeConfig(), { requireSeeds: false, eventName: 'started', errorPrefix: 'start node' });
      const sigtermHandler = addedListeners.find(([e]) => e === 'SIGTERM')?.[1];
      await sigtermHandler?.();
      expect(mockHandle.stop).toHaveBeenCalledTimes(1);
    });

    it('outputs JSON stopped event when outputJson is true', async () => {
      await runNode(makeConfig({ outputJson: true }), {
        requireSeeds: false, eventName: 'started', errorPrefix: 'start node',
      });
      const sigintHandler = addedListeners.find(([e]) => e === 'SIGINT')?.[1];
      await sigintHandler?.();
      const stoppedCall = logSpy.mock.calls.find(c => {
        try { const p = JSON.parse(c[0]); return p.event === 'stopped'; } catch { return false; }
      });
      expect(stoppedCall).toBeDefined();
    });

    it('forces process.exit(1) on second signal', async () => {
      const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => { throw new Error('process.exit'); });
      await runNode(makeConfig(), { requireSeeds: false, eventName: 'started', errorPrefix: 'start node' });
      const sigintHandler = addedListeners.find(([e]) => e === 'SIGINT')?.[1];
      // First call — starts shutdown (mockHandle.stop resolves, so this completes)
      await sigintHandler?.();
      // Second call — forced exit
      await expect(sigintHandler?.()).rejects.toThrow('process.exit');
      expect(exitSpy).toHaveBeenCalledWith(1);
      exitSpy.mockRestore();
    });
  });
});
