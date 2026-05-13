import { leaveCommand } from '../../../../src/cli/commands/leave';
import * as output from '../../../../src/cli/output';
import * as frontdoor from '../../../../src/frontdoor';
import { ResolvedConfig } from '../../../../src/cli/config';

jest.mock('../../../../src/frontdoor');
jest.mock('../../../../src/cli/output');

const mockCreateNode = frontdoor.createNode as jest.MockedFunction<typeof frontdoor.createNode>;
const mockPrintError = output.printError as jest.MockedFunction<typeof output.printError>;
const mockPrintSuccess = output.printSuccess as jest.MockedFunction<typeof output.printSuccess>;
const mockPrintJson = output.printJson as jest.MockedFunction<typeof output.printJson>;
const mockPrintInfo = output.printInfo as jest.MockedFunction<typeof output.printInfo>;

function makeConfig(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    nodeId: 'target-node',
    seedNodes: ['127.0.0.1:7000'],
    port: 7001,
    host: '127.0.0.1',
    transport: 'tcp',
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

function makeHandle(overrides: Record<string, unknown> = {}) {
  const membership = new Map([['target-node', { status: 'alive', lastSeen: Date.now() }]]);
  return {
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    getMembership: jest.fn().mockReturnValue(membership),
    getCluster: jest.fn().mockReturnValue({
      drainNode: jest.fn().mockResolvedValue(true),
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

describe('leaveCommand', () => {
  describe('validation guards', () => {
    it('exits with code 1 and prints error when nodeId is missing', async () => {
      await leaveCommand(makeConfig({ nodeId: undefined }));

      expect(mockCreateNode).not.toHaveBeenCalled();
      expect(mockPrintError).toHaveBeenCalledWith(expect.stringContaining('--node-id'));
      expect(process.exitCode).toBe(1);
    });

    it('exits with code 1 and prints error when seedNodes is empty', async () => {
      await leaveCommand(makeConfig({ seedNodes: [] }));

      expect(mockCreateNode).not.toHaveBeenCalled();
      expect(mockPrintError).toHaveBeenCalledWith(expect.stringContaining('seed'));
      expect(process.exitCode).toBe(1);
    });
  });

  describe('connection failure', () => {
    it('exits with code 1 when handle.start() rejects, and still stops', async () => {
      const handle = makeHandle({ start: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) });
      mockCreateNode.mockResolvedValue(handle as any);

      await leaveCommand(makeConfig());

      expect(mockPrintError).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
      expect(process.exitCode).toBe(1);
    });
  });

  describe('node not in membership', () => {
    it('exits with code 1 when target node is not a known member', async () => {
      const emptyMembership = new Map();
      const handle = makeHandle({ getMembership: jest.fn().mockReturnValue(emptyMembership) });
      mockCreateNode.mockResolvedValue(handle as any);

      await leaveCommand(makeConfig());

      expect(mockPrintError).toHaveBeenCalledWith(expect.stringContaining('target-node'));
      expect(process.exitCode).toBe(1);
      expect(handle.stop).toHaveBeenCalled();
    });
  });

  describe('drain success', () => {
    it('prints success message in text mode', async () => {
      const handle = makeHandle();
      mockCreateNode.mockResolvedValue(handle as any);

      await leaveCommand(makeConfig({ outputJson: false }));

      expect(mockPrintSuccess).toHaveBeenCalledWith(expect.stringContaining('target-node'));
      expect(process.exitCode).toBeUndefined();
      expect(handle.stop).toHaveBeenCalled();
    });

    it('prints JSON result in json mode', async () => {
      const handle = makeHandle();
      mockCreateNode.mockResolvedValue(handle as any);

      await leaveCommand(makeConfig({ outputJson: true }));

      expect(mockPrintJson).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'left', nodeId: 'target-node', success: true })
      );
      expect(process.exitCode).toBeUndefined();
    });
  });

  describe('drain timeout', () => {
    it('exits with code 1 and prints error in text mode when drain times out', async () => {
      const cluster = { drainNode: jest.fn().mockResolvedValue(false) };
      const handle = makeHandle({ getCluster: jest.fn().mockReturnValue(cluster) });
      mockCreateNode.mockResolvedValue(handle as any);

      await leaveCommand(makeConfig({ outputJson: false }));

      expect(mockPrintError).toHaveBeenCalledWith(expect.stringContaining('Timed out'));
      expect(process.exitCode).toBe(1);
    });

    it('prints JSON timeout result in json mode', async () => {
      const cluster = { drainNode: jest.fn().mockResolvedValue(false) };
      const handle = makeHandle({ getCluster: jest.fn().mockReturnValue(cluster) });
      mockCreateNode.mockResolvedValue(handle as any);

      await leaveCommand(makeConfig({ outputJson: true }));

      expect(mockPrintJson).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'leave-timeout', success: false })
      );
      expect(process.exitCode).toBe(1);
    });
  });

  describe('error during drain', () => {
    it('exits with code 1 and still calls stop when drainNode throws', async () => {
      const cluster = { drainNode: jest.fn().mockRejectedValue(new Error('RPC failed')) };
      const handle = makeHandle({ getCluster: jest.fn().mockReturnValue(cluster) });
      mockCreateNode.mockResolvedValue(handle as any);

      await leaveCommand(makeConfig());

      expect(mockPrintError).toHaveBeenCalledWith(expect.stringContaining('RPC failed'));
      expect(process.exitCode).toBe(1);
      expect(handle.stop).toHaveBeenCalled();
    });
  });
});
