import { infoCommand } from '../../../../src/cli/commands/info';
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

const health = { totalNodes: 2, aliveNodes: 2, suspectNodes: 0, deadNodes: 0, isHealthy: true, healthRatio: 1 };
const topology = { totalAliveNodes: 2, replicationFactor: 2, averageLoadBalance: 0.5, zones: {}, regions: {} };
const metadata = { clusterId: 'cluster-abc', version: '1', nodeCount: 2, roles: ['worker'] };

function makeHandle(overrides: Record<string, unknown> = {}) {
  const membership = new Map([
    ['node-1', { status: 'alive', lastSeen: 1000, metadata: { region: 'us-east-1', zone: 'a', role: 'worker' } }],
  ]);
  return {
    id: 'probe-node',
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    isRunning: jest.fn().mockReturnValue(true),
    getMembership: jest.fn().mockReturnValue(membership),
    getCluster: jest.fn().mockReturnValue({
      getClusterHealth: jest.fn().mockReturnValue(health),
      getTopology: jest.fn().mockReturnValue(topology),
      getClusterMetadata: jest.fn().mockReturnValue(metadata),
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

describe('infoCommand', () => {
  describe('connection failure', () => {
    it('exits with code 1 when handle.start() rejects and still calls stop', async () => {
      const handle = makeHandle({ start: jest.fn().mockRejectedValue(new Error('connect EREFUSED')) });
      mockCreateNode.mockResolvedValue(handle as any);

      await infoCommand(makeConfig());

      expect(mockPrintError).toHaveBeenCalledWith(expect.stringContaining('connect EREFUSED'));
      expect(process.exitCode).toBe(1);
    });
  });

  describe('JSON output', () => {
    it('prints topology, health, metadata and members as a single JSON object', async () => {
      const handle = makeHandle();
      mockCreateNode.mockResolvedValue(handle as any);

      await infoCommand(makeConfig({ outputJson: true }));

      expect(mockPrintJson).toHaveBeenCalledWith(
        expect.objectContaining({
          nodeId: 'probe-node',
          health: expect.objectContaining({ totalNodes: 2, isHealthy: true }),
          topology: expect.objectContaining({ totalAliveNodes: 2 }),
          metadata: expect.objectContaining({ clusterId: 'cluster-abc' }),
          members: expect.arrayContaining([
            expect.objectContaining({ id: 'node-1', status: 'alive' }),
          ]),
        })
      );
      expect(mockPrintTable).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
      expect(handle.stop).toHaveBeenCalled();
    });
  });

  describe('text output', () => {
    it('prints health, topology, metadata sections and membership table', async () => {
      const handle = makeHandle();
      mockCreateNode.mockResolvedValue(handle as any);

      await infoCommand(makeConfig({ outputJson: false }));

      expect(mockPrintInfo).toHaveBeenCalledWith('Cluster Health');
      expect(mockPrintInfo).toHaveBeenCalledWith('Topology');
      expect(mockPrintInfo).toHaveBeenCalledWith('Cluster Metadata');
      expect(mockPrintTable).toHaveBeenCalledWith(
        expect.arrayContaining(['Node ID', 'Status', 'Last Seen', 'Region', 'Zone', 'Role']),
        expect.any(Array)
      );
      expect(process.exitCode).toBeUndefined();
    });

    it('prints zone and region JSON when topology has them', async () => {
      const topoWithZones = { ...topology, zones: { 'us-east-1a': 1 }, regions: { 'us-east-1': 2 } };
      const cluster = {
        getClusterHealth: jest.fn().mockReturnValue(health),
        getTopology: jest.fn().mockReturnValue(topoWithZones),
        getClusterMetadata: jest.fn().mockReturnValue(metadata),
      };
      const handle = makeHandle({ getCluster: jest.fn().mockReturnValue(cluster) });
      mockCreateNode.mockResolvedValue(handle as any);

      await infoCommand(makeConfig({ outputJson: false }));

      const infoCalls = mockPrintInfo.mock.calls.map(c => c[0]);
      expect(infoCalls.some(s => s.includes('us-east-1a'))).toBe(true);
      expect(infoCalls.some(s => s.includes('us-east-1'))).toBe(true);
    });
  });

  describe('error reading cluster data', () => {
    it('exits with code 1 and still calls stop when getTopology throws', async () => {
      const cluster = {
        getClusterHealth: jest.fn().mockReturnValue(health),
        getTopology: jest.fn().mockImplementation(() => { throw new Error('topology unavailable'); }),
        getClusterMetadata: jest.fn().mockReturnValue(metadata),
      };
      const handle = makeHandle({ getCluster: jest.fn().mockReturnValue(cluster) });
      mockCreateNode.mockResolvedValue(handle as any);

      await infoCommand(makeConfig());

      expect(mockPrintError).toHaveBeenCalledWith(expect.stringContaining('topology unavailable'));
      expect(process.exitCode).toBe(1);
      expect(handle.stop).toHaveBeenCalled();
    });
  });

  describe('uncovered branches', () => {
    it('uses info-probe-<timestamp> nodeId when config.nodeId is empty', async () => {
      const handle = makeHandle();
      mockCreateNode.mockResolvedValue(handle as any);
      await infoCommand(makeConfig({ nodeId: '' }));
      const callArg = mockCreateNode.mock.calls[0][0] as { id: string };
      expect(callArg.id).toMatch(/^info-probe-\d+$/);
    });

    it('start() throws non-Error → String(err) used in error message', async () => {
      const handle = makeHandle({ start: jest.fn().mockRejectedValue('plain string failure') });
      mockCreateNode.mockResolvedValue(handle as any);
      await infoCommand(makeConfig());
      expect(mockPrintError).toHaveBeenCalledWith(expect.stringContaining('plain string failure'));
      expect(process.exitCode).toBe(1);
    });

    it('text output: isRunning=false prints "no", isHealthy=false prints "no"', async () => {
      const unhealthyHealth = { ...health, isHealthy: false };
      const cluster = {
        getClusterHealth: jest.fn().mockReturnValue(unhealthyHealth),
        getTopology: jest.fn().mockReturnValue(topology),
        getClusterMetadata: jest.fn().mockReturnValue(metadata),
      };
      const handle = makeHandle({
        isRunning: jest.fn().mockReturnValue(false),
        getCluster: jest.fn().mockReturnValue(cluster),
      });
      mockCreateNode.mockResolvedValue(handle as any);
      await infoCommand(makeConfig({ outputJson: false }));
      const infoCalls = mockPrintInfo.mock.calls.map(c => c[0]);
      expect(infoCalls.some(s => s.includes('Running:') && s.includes('no'))).toBe(true);
      expect(infoCalls.some(s => s.includes('Healthy:') && s.includes('no'))).toBe(true);
    });

    it('text output: roles=[] skips roles line; membership entry without metadata shows dashes', async () => {
      const noRoleMeta = { ...metadata, roles: [] };
      const membershipNometa = new Map([['node-x', { status: 'alive', lastSeen: 1000 }]]);
      const cluster = {
        getClusterHealth: jest.fn().mockReturnValue(health),
        getTopology: jest.fn().mockReturnValue(topology),
        getClusterMetadata: jest.fn().mockReturnValue(noRoleMeta),
      };
      const handle = makeHandle({
        getMembership: jest.fn().mockReturnValue(membershipNometa),
        getCluster: jest.fn().mockReturnValue(cluster),
      });
      mockCreateNode.mockResolvedValue(handle as any);
      await infoCommand(makeConfig({ outputJson: false }));
      const tableCall = mockPrintTable.mock.calls[0];
      const rows = tableCall[1] as string[][];
      // region, zone, role should all be '-'
      expect(rows[0]).toEqual(['node-x', 'alive', expect.any(String), '-', '-', '-']);
    });

    it('inner catch: non-Error thrown by getTopology uses String(err)', async () => {
      const cluster = {
        getClusterHealth: jest.fn().mockReturnValue(health),
        getTopology: jest.fn().mockImplementation(() => { throw 'raw error'; }),
        getClusterMetadata: jest.fn().mockReturnValue(metadata),
      };
      const handle = makeHandle({ getCluster: jest.fn().mockReturnValue(cluster) });
      mockCreateNode.mockResolvedValue(handle as any);
      await infoCommand(makeConfig());
      expect(mockPrintError).toHaveBeenCalledWith(expect.stringContaining('raw error'));
      expect(process.exitCode).toBe(1);
    });
  });
});
