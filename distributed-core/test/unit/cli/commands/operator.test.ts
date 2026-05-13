import { operatorCommand } from '../../../../src/cli/commands/operator';
import { ResolvedConfig } from '../../../../src/cli/config';
import { CLILogger } from '../../../../src/cli/logger';

// Static mock — intercepted even for `await import('node:http')` calls
jest.mock('node:http', () => {
  const mockServer = { listen: jest.fn(), close: jest.fn() };
  return {
    createServer: jest.fn().mockReturnValue(mockServer),
    _mockServer: mockServer,
  };
});

jest.mock('../../../../src/operator/OperatorMetricsServer', () => ({
  OperatorMetricsServer: jest.fn().mockImplementation(() => ({
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
  })),
}));

const { OperatorMetricsServer } = jest.requireMock(
  '../../../../src/operator/OperatorMetricsServer',
) as any;

const http = jest.requireMock('node:http') as {
  createServer: jest.Mock;
  _mockServer: { listen: jest.Mock; close: jest.Mock };
};

function makeConfig(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    nodeId: 'op-node',
    port: 7000,
    host: '127.0.0.1',
    transport: 'tcp',
    seedNodes: [],
    enableLogging: false,
    logFormat: 'text',
    region: 'us-east-1',
    zone: 'us-east-1a',
    drainTimeout: 30000,
    maxShutdownWait: 10000,
    outputJson: false,
    metricsPort: 9999,
    ...overrides,
  } as ResolvedConfig;
}

// operatorCommand ends with `await new Promise<never>(() => undefined)` so it
// never resolves on its own.  We fire it without awaiting, let a few micro-task
// turns pass so the body executes past the async setup, then run assertions.
async function launch(config: ResolvedConfig, logger?: CLILogger) {
  const signalListeners: Record<string, () => void> = {};
  const onceSpy = jest.spyOn(process, 'once').mockImplementation((evt: any, fn: any) => {
    signalListeners[evt as string] = fn as () => void;
    return process;
  });
  const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);

  // fire-and-forget — resolves never
  void operatorCommand(config, logger);

  // Allow the mocked async operations (start + dynamic import) to settle
  await new Promise(r => setTimeout(r, 20));

  return {
    signalListeners,
    metricsInstance: OperatorMetricsServer.mock.results[0]?.value,
    onceSpy,
    exitSpy,
  };
}

describe('operatorCommand', () => {
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env['DCORE_METRICS_PORT'];
    delete process.env['DCORE_HEALTH_PORT'];
    delete process.env['DCORE_LEADER_ELECT'];
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    jest.restoreAllMocks();
  });

  describe('OperatorMetricsServer construction', () => {
    it('uses metricsPort from config', async () => {
      const { onceSpy, exitSpy } = await launch(makeConfig({ metricsPort: 9999 }));
      expect(OperatorMetricsServer).toHaveBeenCalledWith(expect.objectContaining({ port: 9999 }));
      onceSpy.mockRestore();
      exitSpy.mockRestore();
    });

    it('reads DCORE_METRICS_PORT env when config.metricsPort is unset', async () => {
      process.env['DCORE_METRICS_PORT'] = '7777';
      const { onceSpy, exitSpy } = await launch(makeConfig({ metricsPort: undefined }));
      expect(OperatorMetricsServer).toHaveBeenCalledWith(expect.objectContaining({ port: 7777 }));
      onceSpy.mockRestore();
      exitSpy.mockRestore();
    });
  });

  describe('server startup', () => {
    it('starts the metrics server', async () => {
      const { metricsInstance, onceSpy, exitSpy } = await launch(makeConfig());
      expect(metricsInstance.start).toHaveBeenCalled();
      onceSpy.mockRestore();
      exitSpy.mockRestore();
    });

    it('binds the health server to the configured health port', async () => {
      const { onceSpy, exitSpy } = await launch(makeConfig());
      expect(http._mockServer.listen).toHaveBeenCalledWith(
        expect.any(Number),
      );
      onceSpy.mockRestore();
      exitSpy.mockRestore();
    });
  });

  describe('logging', () => {
    it('logs startup info via console.log when no logger is passed', async () => {
      const { onceSpy, exitSpy } = await launch(makeConfig());
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('metrics port='));
      onceSpy.mockRestore();
      exitSpy.mockRestore();
    });

    it('logs startup info via logger.info when a logger is passed', async () => {
      const logger = {
        info: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
      } as unknown as CLILogger;
      const { onceSpy, exitSpy } = await launch(makeConfig(), logger);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('Starting'),
        expect.objectContaining({ metricsPort: 9999 }),
      );
      onceSpy.mockRestore();
      exitSpy.mockRestore();
    });
  });

  describe('graceful shutdown', () => {
    it('registers SIGTERM and SIGINT handlers', async () => {
      const { signalListeners, onceSpy, exitSpy } = await launch(makeConfig());
      expect(typeof signalListeners['SIGTERM']).toBe('function');
      expect(typeof signalListeners['SIGINT']).toBe('function');
      onceSpy.mockRestore();
      exitSpy.mockRestore();
    });

    it('stops metrics server and exits on SIGTERM', async () => {
      const { signalListeners, metricsInstance, onceSpy, exitSpy } = await launch(makeConfig());

      signalListeners['SIGTERM']!();
      await new Promise(r => setTimeout(r, 10));

      expect(metricsInstance.stop).toHaveBeenCalled();
      expect(http._mockServer.close).toHaveBeenCalled();
      expect(exitSpy).toHaveBeenCalledWith(0);
      onceSpy.mockRestore();
      exitSpy.mockRestore();
    });

    it('stops metrics server and exits on SIGINT', async () => {
      const { signalListeners, metricsInstance, onceSpy, exitSpy } = await launch(makeConfig());

      signalListeners['SIGINT']!();
      await new Promise(r => setTimeout(r, 10));

      expect(metricsInstance.stop).toHaveBeenCalled();
      expect(exitSpy).toHaveBeenCalledWith(0);
      onceSpy.mockRestore();
      exitSpy.mockRestore();
    });

    it('logs shutdown message via console.log when no logger is passed', async () => {
      const { signalListeners, onceSpy, exitSpy } = await launch(makeConfig());

      signalListeners['SIGTERM']!();
      await new Promise(r => setTimeout(r, 10));

      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('shutting down'));
      onceSpy.mockRestore();
      exitSpy.mockRestore();
    });

    it('logs shutdown via logger.info when logger is passed', async () => {
      const logger = {
        info: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
      } as unknown as CLILogger;
      const { signalListeners, onceSpy, exitSpy } = await launch(makeConfig(), logger);

      signalListeners['SIGTERM']!();
      await new Promise(r => setTimeout(r, 10));

      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('shutting down'),
        expect.objectContaining({ signal: 'SIGTERM' }),
      );
      onceSpy.mockRestore();
      exitSpy.mockRestore();
    });
  });
});
