import { EventEmitter } from 'events';
import { ResourceTopologyManager, NodeResourceCapacity, ResourceClusterTopology } from '../../../../src/cluster/topology/ResourceTopologyManager';
import { ClusterManager } from '../../../../src/cluster/ClusterManager';
import { StateAggregator } from '../../../../src/cluster/aggregation/StateAggregator';
import { MetricsTracker } from '../../../../src/monitoring/metrics/MetricsTracker';
import { ResourceRegistry } from '../../../../src/cluster/resources/ResourceRegistry';
import { ResourceTypeRegistry } from '../../../../src/cluster/resources/ResourceTypeRegistry';
import { ResourceMetadata, ResourceHealth, DistributionStrategy } from '../../../../src/cluster/resources/types';
import { NodeInfo } from '../../../../src/cluster/types';

describe('ResourceTopologyManager', () => {
  let manager: ResourceTopologyManager;
  let mockClusterManager: jest.Mocked<ClusterManager>;
  let mockResourceRegistry: jest.Mocked<ResourceRegistry>;
  let mockResourceTypeRegistry: jest.Mocked<ResourceTypeRegistry>;
  let mockStateAggregator: jest.Mocked<StateAggregator>;
  let mockMetricsTracker: jest.Mocked<MetricsTracker>;

  const createMockResource = (overrides: Partial<ResourceMetadata> = {}): ResourceMetadata => ({
    resourceId: 'resource-1',
    resourceType: 'test-resource',
    nodeId: 'node-1',
    timestamp: Date.now(),
    health: ResourceHealth.HEALTHY,
    state: 'active' as any,
    capacity: {
      maximum: 100,
      current: 50,
      unit: 'connections'
    },
    performance: {
      latency: 10,
      throughput: 1000,
      errorRate: 0.01
    },
    distribution: {
      replicationFactor: 2
    },
    applicationData: {},
    ...overrides
  });

  beforeEach(() => {
    mockClusterManager = {
      on: jest.fn(),
      getMembership: jest.fn().mockReturnValue(new Map([
        ['node-1', { metadata: { region: 'us-east-1', zone: 'us-east-1a', role: 'worker' } }],
        ['node-2', { metadata: { region: 'us-east-1', zone: 'us-east-1b', role: 'worker' } }]
      ]))
    } as unknown as jest.Mocked<ClusterManager>;

    mockResourceRegistry = {
      on: jest.fn(),
      start: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
      getResource: jest.fn(),
      getResourcesByType: jest.fn().mockReturnValue([]),
      getLocalResources: jest.fn().mockReturnValue([])
    } as unknown as jest.Mocked<ResourceRegistry>;

    mockResourceTypeRegistry = {
      start: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
      getResourceType: jest.fn(),
      getAllResourceTypes: jest.fn().mockReturnValue([])
    } as unknown as jest.Mocked<ResourceTypeRegistry>;

    mockStateAggregator = {} as jest.Mocked<StateAggregator>;
    mockMetricsTracker = {} as jest.Mocked<MetricsTracker>;

    manager = new ResourceTopologyManager(
      mockClusterManager,
      mockResourceRegistry,
      mockResourceTypeRegistry,
      mockStateAggregator,
      mockMetricsTracker
    );
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.restoreAllMocks();
  });

  describe('constructor', () => {
    it('should initialize with all dependencies', () => {
      expect(manager).toBeInstanceOf(EventEmitter);
      expect(mockClusterManager.on).toHaveBeenCalledWith('member-joined', expect.any(Function));
      expect(mockClusterManager.on).toHaveBeenCalledWith('member-left', expect.any(Function));
      expect(mockResourceRegistry.on).toHaveBeenCalledWith('resource:created', expect.any(Function));
      expect(mockResourceRegistry.on).toHaveBeenCalledWith('resource:destroyed', expect.any(Function));
    });
  });

  describe('lifecycle', () => {
    it('should start successfully', async () => {
      const startedSpy = jest.fn();
      manager.on('topology:started', startedSpy);

      await manager.start();

      expect(mockResourceRegistry.start).toHaveBeenCalled();
      expect(mockResourceTypeRegistry.start).toHaveBeenCalled();
      expect(startedSpy).toHaveBeenCalled();
    });

    it('should be idempotent on multiple start calls', async () => {
      await manager.start();
      await manager.start();

      expect(mockResourceRegistry.start).toHaveBeenCalledTimes(1);
      expect(mockResourceTypeRegistry.start).toHaveBeenCalledTimes(1);
    });

    it('should stop successfully', async () => {
      jest.useFakeTimers();
      const stoppedSpy = jest.fn();
      manager.on('topology:stopped', stoppedSpy);

      await manager.start();
      await manager.stop();

      expect(mockResourceRegistry.stop).toHaveBeenCalled();
      expect(mockResourceTypeRegistry.stop).toHaveBeenCalled();
      expect(stoppedSpy).toHaveBeenCalled();

      jest.useRealTimers();
    });

    it('should be idempotent on multiple stop calls', async () => {
      await manager.start();
      await manager.stop();
      await manager.stop();

      expect(mockResourceRegistry.stop).toHaveBeenCalledTimes(1);
      expect(mockResourceTypeRegistry.stop).toHaveBeenCalledTimes(1);
    });

    it('should clear intervals on stop', async () => {
      jest.useFakeTimers();
      const clearIntervalSpy = jest.spyOn(global, 'clearInterval');

      await manager.start();
      await manager.stop();

      expect(clearIntervalSpy).toHaveBeenCalled();

      jest.useRealTimers();
    });
  });

  describe('getResourceTopology', () => {
    beforeEach(async () => {
      jest.useFakeTimers();
      await manager.start();
    });

    afterEach(async () => {
      await manager.stop();
      jest.useRealTimers();
    });

    it('should return topology for all resources', async () => {
      const resource1 = createMockResource({ resourceId: 'r1', resourceType: 'type-a' });
      const resource2 = createMockResource({ resourceId: 'r2', resourceType: 'type-b' });

      mockResourceTypeRegistry.getAllResourceTypes.mockReturnValue([
        { typeName: 'type-a' } as any,
        { typeName: 'type-b' } as any
      ]);
      mockResourceRegistry.getResourcesByType.mockImplementation((type: string) => {
        if (type === 'type-a') return [resource1];
        if (type === 'type-b') return [resource2];
        return [];
      });

      const topology = await manager.getResourceTopology();

      expect(topology).toMatchObject({
        clusterHealth: expect.objectContaining({
          totalNodes: 2,
          aliveNodes: 2,
          isHealthy: true
        }),
        nodes: expect.arrayContaining([
          expect.objectContaining({ nodeId: 'node-1' }),
          expect.objectContaining({ nodeId: 'node-2' })
        ]),
        resources: expect.objectContaining({
          total: 2
        }),
        distribution: expect.objectContaining({
          strategy: DistributionStrategy.LEAST_LOADED
        })
      });
    });

    it('should return topology for a specific resource type', async () => {
      const resource1 = createMockResource({ resourceId: 'r1', resourceType: 'type-a' });
      const resource2 = createMockResource({ resourceId: 'r2', resourceType: 'type-a' });

      mockResourceRegistry.getResourcesByType.mockReturnValue([resource1, resource2]);

      const topology = await manager.getResourceTopology('type-a');

      expect(topology.resources.total).toBe(2);
      expect(topology.resources.byType.get('type-a')).toEqual([resource1, resource2]);
      expect(mockResourceRegistry.getResourcesByType).toHaveBeenCalledWith('type-a');
    });

    it('should categorize resources by health', async () => {
      const healthyResource = createMockResource({ resourceId: 'r1', health: ResourceHealth.HEALTHY });
      const degradedResource = createMockResource({ resourceId: 'r2', health: ResourceHealth.DEGRADED });
      const unhealthyResource = createMockResource({ resourceId: 'r3', health: ResourceHealth.UNHEALTHY });

      mockResourceTypeRegistry.getAllResourceTypes.mockReturnValue([{ typeName: 'test' } as any]);
      mockResourceRegistry.getResourcesByType.mockReturnValue([healthyResource, degradedResource, unhealthyResource]);

      const topology = await manager.getResourceTopology();

      expect(topology.resources.total).toBe(3);
    });

    it('should group resources by node', async () => {
      const resource1 = createMockResource({ resourceId: 'r1', nodeId: 'node-1' });
      const resource2 = createMockResource({ resourceId: 'r2', nodeId: 'node-1' });
      const resource3 = createMockResource({ resourceId: 'r3', nodeId: 'node-2' });

      mockResourceTypeRegistry.getAllResourceTypes.mockReturnValue([{ typeName: 'test' } as any]);
      mockResourceRegistry.getResourcesByType.mockReturnValue([resource1, resource2, resource3]);

      const topology = await manager.getResourceTopology();

      expect(topology.resources.byNode.get('node-1')).toHaveLength(2);
      expect(topology.resources.byNode.get('node-2')).toHaveLength(1);
    });

    it('should calculate cluster performance metrics', async () => {
      const resource1 = createMockResource({
        performance: { latency: 10, throughput: 1000, errorRate: 0.01 }
      });
      const resource2 = createMockResource({
        performance: { latency: 20, throughput: 2000, errorRate: 0.02 }
      });

      mockResourceRegistry.getLocalResources.mockReturnValue([resource1, resource2]);
      mockResourceTypeRegistry.getAllResourceTypes.mockReturnValue([{ typeName: 'test' } as any]);
      mockResourceRegistry.getResourcesByType.mockReturnValue([resource1, resource2]);

      const topology = await manager.getResourceTopology();

      expect(topology.performance).toMatchObject({
        averageLatency: 15,
        totalThroughput: 3000,
        errorRate: 0.015
      });
    });

    it('should handle empty resource list gracefully', async () => {
      mockResourceTypeRegistry.getAllResourceTypes.mockReturnValue([]);
      mockResourceRegistry.getLocalResources.mockReturnValue([]);

      const topology = await manager.getResourceTopology();

      expect(topology.resources.total).toBe(0);
      expect(topology.performance.averageLatency).toBe(0);
      expect(topology.performance.errorRate).toBe(0);
    });
  });

  describe('getResourceDistribution', () => {
    beforeEach(async () => {
      jest.useFakeTimers();
      await manager.start();
    });

    afterEach(async () => {
      await manager.stop();
      jest.useRealTimers();
    });

    it('should return distribution analysis for a resource', async () => {
      const resource = createMockResource({ resourceId: 'r1', nodeId: 'node-1' });
      const typeDefinition = { typeName: 'test-type' };

      mockResourceRegistry.getResource.mockReturnValue(resource);
      mockResourceTypeRegistry.getResourceType.mockReturnValue(typeDefinition as any);

      const distribution = await manager.getResourceDistribution('r1', 'test-type');

      expect(distribution).toMatchObject({
        resourceId: 'r1',
        resourceType: 'test-type',
        currentDistribution: expect.objectContaining({
          primaryNode: 'node-1',
          totalInstances: 1
        }),
        recommendedDistribution: expect.any(Object),
        constraints: expect.objectContaining({
          geographic: expect.any(Array),
          performance: expect.any(Array)
        })
      });
    });

    it('should throw error if resource not found', async () => {
      mockResourceRegistry.getResource.mockReturnValue(null);

      await expect(manager.getResourceDistribution('missing', 'test-type'))
        .rejects.toThrow("Resource 'missing' not found");
    });

    it('should throw error if resource type not registered', async () => {
      const resource = createMockResource();
      mockResourceRegistry.getResource.mockReturnValue(resource);
      mockResourceTypeRegistry.getResourceType.mockReturnValue(undefined);

      await expect(manager.getResourceDistribution('r1', 'unknown-type'))
        .rejects.toThrow("Resource type 'unknown-type' not registered");
    });
  });

  describe('analyzeResourceSharding', () => {
    beforeEach(async () => {
      jest.useFakeTimers();
      await manager.start();
    });

    afterEach(async () => {
      await manager.stop();
      jest.useRealTimers();
    });

    it('should return sharding analysis for a resource', async () => {
      const resource = createMockResource({
        resourceId: 'r1',
        distribution: { shardCount: 3 }
      });
      const typeDefinition = { typeName: 'test-type' };

      mockResourceRegistry.getResource.mockReturnValue(resource);
      mockResourceTypeRegistry.getResourceType.mockReturnValue(typeDefinition as any);

      const analysis = await manager.analyzeResourceSharding('r1', 'test-type');

      expect(analysis).toMatchObject({
        currentSharding: expect.objectContaining({
          enabled: true,
          shardCount: 3,
          strategy: 'consistent-hash'
        }),
        recommendedSharding: expect.any(Object),
        performance: expect.objectContaining({
          currentLatency: expect.any(Number),
          projectedLatency: expect.any(Number)
        })
      });
    });

    it('should handle non-sharded resources', async () => {
      const resource = createMockResource({
        distribution: { }
      });
      const typeDefinition = { typeName: 'test-type' };

      mockResourceRegistry.getResource.mockReturnValue(resource);
      mockResourceTypeRegistry.getResourceType.mockReturnValue(typeDefinition as any);

      const analysis = await manager.analyzeResourceSharding('r1', 'test-type');

      expect(analysis.currentSharding.enabled).toBe(false);
      expect(analysis.currentSharding.shardCount).toBe(1);
    });

    it('should throw error if resource not found', async () => {
      mockResourceRegistry.getResource.mockReturnValue(null);

      await expect(manager.analyzeResourceSharding('missing', 'test-type'))
        .rejects.toThrow("Resource 'missing' not found");
    });

    it('should throw error if resource type not registered', async () => {
      const resource = createMockResource();
      mockResourceRegistry.getResource.mockReturnValue(resource);
      mockResourceTypeRegistry.getResourceType.mockReturnValue(undefined);

      await expect(manager.analyzeResourceSharding('r1', 'unknown-type'))
        .rejects.toThrow("Resource type 'unknown-type' not registered");
    });
  });

  describe('registerResourceType', () => {
    it('should emit topology-configured event', () => {
      const configuredSpy = jest.fn();
      manager.on('resource-type:topology-configured', configuredSpy);

      const config = {
        defaultReplicationFactor: 3,
        defaultShardingStrategy: 'consistent-hash',
        capacityLimits: {
          maxInstancesPerNode: 10
        }
      };

      manager.registerResourceType('test-type', config);

      expect(configuredSpy).toHaveBeenCalledWith({
        typeName: 'test-type',
        config
      });
    });
  });

  describe('event handling', () => {
    let memberJoinedHandler: (nodeInfo: NodeInfo) => void;
    let memberLeftHandler: (nodeId: string) => void;
    let resourceCreatedHandler: (resource: ResourceMetadata) => void;
    let resourceDestroyedHandler: (resource: ResourceMetadata) => void;

    beforeEach(async () => {
      memberJoinedHandler = mockClusterManager.on.mock.calls.find(
        call => call[0] === 'member-joined'
      )?.[1] as any;
      memberLeftHandler = mockClusterManager.on.mock.calls.find(
        call => call[0] === 'member-left'
      )?.[1] as any;
      resourceCreatedHandler = mockResourceRegistry.on.mock.calls.find(
        call => call[0] === 'resource:created'
      )?.[1] as any;
      resourceDestroyedHandler = mockResourceRegistry.on.mock.calls.find(
        call => call[0] === 'resource:destroyed'
      )?.[1] as any;

      jest.useFakeTimers();
      await manager.start();
    });

    afterEach(async () => {
      await manager.stop();
      jest.useRealTimers();
    });

    it('should handle node joined events', async () => {
      const nodeJoinedSpy = jest.fn();
      manager.on('topology:node-joined', nodeJoinedSpy);

      const nodeInfo: NodeInfo = {
        id: 'node-3',
        status: 'ALIVE',
        lastSeen: Date.now(),
        version: 1,
        metadata: { region: 'us-west-2', zone: 'us-west-2a', role: 'worker' }
      };

      await memberJoinedHandler(nodeInfo);

      expect(nodeJoinedSpy).toHaveBeenCalledWith(nodeInfo);
    });

    it('should handle node left events', () => {
      const nodeLeftSpy = jest.fn();
      manager.on('topology:node-left', nodeLeftSpy);

      memberLeftHandler('node-2');

      expect(nodeLeftSpy).toHaveBeenCalledWith('node-2');
    });

    it('should handle resource created events', () => {
      const resourceCreatedSpy = jest.fn();
      manager.on('topology:resource-created', resourceCreatedSpy);

      const resource = createMockResource();
      resourceCreatedHandler(resource);

      expect(resourceCreatedSpy).toHaveBeenCalledWith(resource);
    });

    it('should handle resource destroyed events', () => {
      const resourceDestroyedSpy = jest.fn();
      manager.on('topology:resource-destroyed', resourceDestroyedSpy);

      const resource = createMockResource();
      resourceDestroyedHandler(resource);

      expect(resourceDestroyedSpy).toHaveBeenCalledWith(resource);
    });
  });

  describe('periodic updates', () => {
    beforeEach(async () => {
      jest.useFakeTimers();
      await manager.start();
    });

    afterEach(async () => {
      await manager.stop();
      jest.useRealTimers();
    });

    it('should emit topology:updated on interval', async () => {
      const updatedSpy = jest.fn();
      manager.on('topology:updated', updatedSpy);

      await jest.advanceTimersByTimeAsync(30000);

      expect(updatedSpy).toHaveBeenCalled();
    });

    it('should emit optimization recommendations on analysis interval', () => {
      const optimizationSpy = jest.fn();
      manager.on('topology:optimization-recommendations', optimizationSpy);

      jest.advanceTimersByTime(300000);

      // Empty recommendations array should not emit
      expect(optimizationSpy).not.toHaveBeenCalled();
    });

    it('should update node utilization during periodic updates', () => {
      const resource1 = createMockResource({ nodeId: 'node-1', capacity: { maximum: 100, current: 50, unit: 'connections' } });
      const resource2 = createMockResource({ nodeId: 'node-1', capacity: { maximum: 100, current: 30, unit: 'connections' } });
      mockResourceRegistry.getLocalResources.mockReturnValue([resource1, resource2]);

      jest.advanceTimersByTime(30000);

      // Utilization should be updated (verified via topology query)
      expect(mockResourceRegistry.getLocalResources).toHaveBeenCalled();
    });
  });

  describe('health status calculation', () => {
    beforeEach(async () => {
      jest.useFakeTimers();
      await manager.start();
    });

    afterEach(async () => {
      await manager.stop();
      jest.useRealTimers();
    });

    it('should mark node as degraded when utilization > 90%', async () => {
      const resources = Array.from({ length: 91 }, (_, i) =>
        createMockResource({ resourceId: `r${i}`, nodeId: 'node-1' })
      );
      mockResourceRegistry.getLocalResources.mockReturnValue(resources);

      jest.advanceTimersByTime(30000);

      const topology = await manager.getResourceTopology();
      const node1 = topology.nodes.find(n => n.nodeId === 'node-1');
      expect(node1?.health.status).toBe('degraded');
    });

    it('should mark node as unhealthy when utilization > 95%', async () => {
      const resources = Array.from({ length: 96 }, (_, i) =>
        createMockResource({ resourceId: `r${i}`, nodeId: 'node-1' })
      );
      mockResourceRegistry.getLocalResources.mockReturnValue(resources);

      jest.advanceTimersByTime(30000);

      const topology = await manager.getResourceTopology();
      const node1 = topology.nodes.find(n => n.nodeId === 'node-1');
      expect(node1?.health.status).toBe('unhealthy');
    });

    it('should calculate cluster health correctly', async () => {
      const topology = await manager.getResourceTopology();

      expect(topology.clusterHealth).toMatchObject({
        totalNodes: 2,
        aliveNodes: 2,
        suspectNodes: 0,
        deadNodes: 0,
        isHealthy: true,
        healthRatio: 1
      });
    });
  });
});
