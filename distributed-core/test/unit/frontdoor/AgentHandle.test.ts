import { AgentHandle } from '../../../src/frontdoor/AgentHandle';
import { NodeHandle } from '../../../src/frontdoor/NodeHandle';
import { RangeCoordinator } from '../../../src/coordinators/RangeCoordinator';
import { ClusterView, RangeId } from '../../../src/coordinators/types';

function makeNodeHandle(): jest.Mocked<NodeHandle> {
  return {
    id: 'agent-node-1',
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    isRunning: jest.fn().mockReturnValue(true),
  } as unknown as jest.Mocked<NodeHandle>;
}

function makeCoordinator(): jest.Mocked<RangeCoordinator> {
  const clusterView: ClusterView = { ranges: [], nodes: [] } as unknown as ClusterView;
  const ownedRanges: RangeId[] = ['range-0', 'range-1'] as unknown as RangeId[];
  return {
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    getClusterStatus: jest.fn().mockResolvedValue(clusterView),
    getOwnedRanges: jest.fn().mockResolvedValue(ownedRanges),
    rebalanceRanges: jest.fn().mockResolvedValue(undefined),
  } as unknown as jest.Mocked<RangeCoordinator>;
}

describe('AgentHandle', () => {
  let nodeHandle: jest.Mocked<NodeHandle>;
  let coordinator: jest.Mocked<RangeCoordinator>;
  let agent: AgentHandle;

  beforeEach(() => {
    nodeHandle = makeNodeHandle();
    coordinator = makeCoordinator();
    agent = new AgentHandle(nodeHandle, coordinator);
  });

  it('exposes nodeHandle and coordinator', () => {
    expect(agent.nodeHandle).toBe(nodeHandle);
    expect(agent.coordinator).toBe(coordinator);
  });

  it('id getter returns nodeHandle.id', () => {
    expect(agent.id).toBe('agent-node-1');
  });

  it('isRunning() delegates to nodeHandle.isRunning()', () => {
    expect(agent.isRunning()).toBe(true);
    expect(nodeHandle.isRunning).toHaveBeenCalled();
  });

  describe('start()', () => {
    it('starts nodeHandle first, then coordinator', async () => {
      const order: string[] = [];
      nodeHandle.start.mockImplementation(async () => { order.push('node'); });
      coordinator.start.mockImplementation(async () => { order.push('coord'); });

      await agent.start();

      expect(order).toEqual(['node', 'coord']);
    });
  });

  describe('stop()', () => {
    it('stops coordinator first, then nodeHandle', async () => {
      const order: string[] = [];
      coordinator.stop.mockImplementation(async () => { order.push('coord'); });
      nodeHandle.stop.mockImplementation(async () => { order.push('node'); });

      await agent.stop();

      expect(order).toEqual(['coord', 'node']);
    });
  });

  describe('coordinator delegation', () => {
    it('getClusterStatus() delegates to coordinator', async () => {
      const view = await agent.getClusterStatus();
      expect(coordinator.getClusterStatus).toHaveBeenCalled();
      expect(view).toBeDefined();
    });

    it('getOwnedRanges() delegates to coordinator', async () => {
      const ranges = await agent.getOwnedRanges();
      expect(coordinator.getOwnedRanges).toHaveBeenCalled();
      expect(ranges).toHaveLength(2);
    });

    it('rebalanceRanges() delegates to coordinator', async () => {
      await agent.rebalanceRanges();
      expect(coordinator.rebalanceRanges).toHaveBeenCalled();
    });
  });
});
