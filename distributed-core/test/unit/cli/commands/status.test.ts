import { statusCommand } from '../../../../src/cli/commands/status';
import * as output from '../../../../src/cli/output';
import * as frontdoor from '../../../../src/frontdoor';
import { ResolvedConfig } from '../../../../src/cli/config';

jest.mock('../../../../src/frontdoor');
jest.mock('../../../../src/cli/output');

const mockCreateNode = frontdoor.createNode as jest.MockedFunction<typeof frontdoor.createNode>;
const mockPrintError = output.printError as jest.MockedFunction<typeof output.printError>;
const mockPrintJson = output.printJson as jest.MockedFunction<typeof output.printJson>;
const mockPrintInfo = output.printInfo as jest.MockedFunction<typeof output.printInfo>;
const mockPrintTable = output.printTable as jest.MockedFunction<typeof output.printTable>;

function makeConfig(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    nodeId: 'probe-node',
    port: 7001,
    host: '127.0.0.1',
    transport: 'tcp',
    seedNodes: ['127.0.0.1:7000'],
    enableLogging: false,
    logFormat: 'text',
    region: 'us-east-1',
    zone: 'us-east-1a',
    drainTimeout: 30000,
    maxShutdownWait: 10000,
    outputJson: false,
    ...overrides,
  } as ResolvedConfig;
}

const clusterHealth = {
  totalNodes: 3,
  aliveNodes: 2,
  suspectNodes: 1,
  deadNodes: 0,
  healthRatio: 0.667,
  isHealthy: false,
};

function makeHandle(overrides: Record<string, unknown> = {}) {
  const membership = new Map([
    ['node-1', { status: 'alive', lastSeen: 1000 }],
    ['node-2', { status: 'suspect', lastSeen: 900 }],
  ]);
  return {
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    getMembership: jest.fn().mockReturnValue(membership),
    getCluster: jest.fn().mockReturnValue({
      getClusterHealth: jest.fn().mockReturnValue(clusterHealth),
    }),
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  process.exitCode = undefined;
});

afterEach(() => {
  process.exitCode = undefined;
});

describe('statusCommand', () => {
  describe('connection failure', () => {
    it('exits with code 1 when handle.start() rejects, and still stops', async () => {
      const handle = makeHandle({ start: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) });
      mockCreateNode.mockResolvedValue(handle as any);

      await statusCommand(makeConfig());

      expect(mockPrintError).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
      expect(process.exitCode).toBe(1);
    });
  });

  describe('text output', () => {
    it('prints cluster health sections and membership table', async () => {
      const handle = makeHandle();
      mockCreateNode.mockResolvedValue(handle as any);

      await statusCommand(makeConfig({ outputJson: false }));

      expect(mockPrintInfo).toHaveBeenCalledWith(expect.stringContaining('3'));
      expect(mockPrintInfo).toHaveBeenCalledWith(expect.stringContaining('2'));
      expect(mockPrintTable).toHaveBeenCalledWith(
        expect.arrayContaining(['Node ID', 'Status', 'Last Seen']),
        expect.any(Array)
      );
      expect(process.exitCode).toBeUndefined();
      expect(handle.stop).toHaveBeenCalled();
    });
  });

  describe('JSON output', () => {
    it('prints health and members as JSON and does not call printTable', async () => {
      const handle = makeHandle();
      mockCreateNode.mockResolvedValue(handle as any);

      await statusCommand(makeConfig({ outputJson: true }));

      expect(mockPrintJson).toHaveBeenCalledWith(
        expect.objectContaining({
          health: expect.objectContaining({ totalNodes: 3 }),
          members: expect.arrayContaining([
            expect.objectContaining({ id: 'node-1', status: 'alive' }),
          ]),
        })
      );
      expect(mockPrintTable).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    });
  });

  describe('error reading cluster data', () => {
    it('exits with code 1 when getClusterHealth throws, and still calls stop', async () => {
      const cluster = { getClusterHealth: jest.fn().mockImplementation(() => { throw new Error('no data'); }) };
      const handle = makeHandle({ getCluster: jest.fn().mockReturnValue(cluster) });
      mockCreateNode.mockResolvedValue(handle as any);

      await statusCommand(makeConfig());

      expect(mockPrintError).toHaveBeenCalledWith(expect.stringContaining('no data'));
      expect(process.exitCode).toBe(1);
      expect(handle.stop).toHaveBeenCalled();
    });
  });

  describe('uncovered branches', () => {
    it('falls back to status-probe-<timestamp> nodeId when config.nodeId is empty', async () => {
      const handle = makeHandle();
      mockCreateNode.mockResolvedValue(handle as any);

      await statusCommand(makeConfig({ nodeId: '' }));

      const callArg = mockCreateNode.mock.calls[0][0] as { id: string };
      expect(callArg.id).toMatch(/^status-probe-\d+$/);
    });

    it('start() throws non-Error → String(err) used in printError message', async () => {
      const handle = makeHandle({ start: jest.fn().mockRejectedValue('plain string failure') });
      mockCreateNode.mockResolvedValue(handle as any);

      await statusCommand(makeConfig());

      expect(mockPrintError).toHaveBeenCalledWith(expect.stringContaining('plain string failure'));
      expect(process.exitCode).toBe(1);
    });

    it('getClusterHealth() throws non-Error → String(err) used in printError message', async () => {
      const cluster = { getClusterHealth: jest.fn().mockImplementation(() => { throw 'raw string error'; }) };
      const handle = makeHandle({ getCluster: jest.fn().mockReturnValue(cluster) });
      mockCreateNode.mockResolvedValue(handle as any);

      await statusCommand(makeConfig());

      expect(mockPrintError).toHaveBeenCalledWith(expect.stringContaining('raw string error'));
      expect(process.exitCode).toBe(1);
    });

    it('prints "yes" when isHealthy is true', async () => {
      const healthyCluster = {
        getClusterHealth: jest.fn().mockReturnValue({
          ...clusterHealth,
          isHealthy: true,
        }),
      };
      const handle = makeHandle({ getCluster: jest.fn().mockReturnValue(healthyCluster) });
      mockCreateNode.mockResolvedValue(handle as any);

      await statusCommand(makeConfig({ outputJson: false }));

      expect(mockPrintInfo).toHaveBeenCalledWith(expect.stringContaining('yes'));
    });
  });
});
