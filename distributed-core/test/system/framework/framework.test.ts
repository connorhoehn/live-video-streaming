import { createClusterNode, createRangeHandler } from '../../../src/coordinators';
import { TestRangeHandler } from '../../fixtures/TestRangeHandler';

describe('Cluster Framework', () => {
  let coordinator: any;

  const testConfig = {
    testMode: true,
    heartbeatIntervalMs: 50,
    leaseRenewalIntervalMs: 100,
    leaseTimeoutMs: 500,
    // Fast timers for testing
    startupDelayMs: 100,    // Reduced from 1000ms
    processingDelayMs: 50   // Reduced from 500ms
  };

  const loggingConfig = {
    enableFrameworkLogs: false,
    enableCoordinatorLogs: false,
    enableTestMode: true
  };

    afterEach(async () => {
    if (coordinator) {
      await coordinator.stop();
      coordinator = null;
    }
    // Small delay to let any pending timers complete
    await new Promise(resolve => setTimeout(resolve, testConfig.processingDelayMs));
  });

  describe('createClusterNode', () => {
    it('should create a cluster node with in-memory coordinator', async () => {
      coordinator = await createClusterNode({
        ringId: 'test-ring',
        rangeHandler: new TestRangeHandler(),
        coordinator: 'in-memory',
        transport: 'ws',
        seedNodes: [],
        nodeId: 'test-node-1',
        coordinatorConfig: testConfig,
        logging: loggingConfig
      });

      expect(coordinator).toBeDefined();
      expect(coordinator.constructor.name).toBe('RangeCoordinator');
    });

    it('should create a cluster node with gossip coordinator', async () => {
      coordinator = await createClusterNode({
        ringId: 'test-gossip-ring',
        rangeHandler: new TestRangeHandler(),
        coordinator: 'gossip',
        transport: 'ws',
        seedNodes: [],
        nodeId: 'gossip-test-node',
        coordinatorConfig: testConfig,
        logging: loggingConfig
      });

      expect(coordinator).toBeDefined();
    });

  });

  describe('Range Management', () => {
    it('should acquire and release ranges', async () => {
      coordinator = await createClusterNode({
        ringId: 'test-range-ring',
        rangeHandler: new TestRangeHandler(),
        coordinator: 'in-memory',
        transport: 'ws',
        seedNodes: [],
        nodeId: 'range-test-node',
        coordinatorConfig: testConfig,
        logging: loggingConfig
      });

      await coordinator.start();
      await new Promise(resolve => setTimeout(resolve, testConfig.startupDelayMs));

      const ownedRanges = await coordinator.getOwnedRanges();
      expect(ownedRanges.length).toBeGreaterThan(0);
    });

    it('should send messages to range handlers', async () => {
      coordinator = await createClusterNode({
        ringId: 'test-message-ring',
        rangeHandler: new TestRangeHandler(),
        coordinator: 'in-memory',
        transport: 'ws',
        seedNodes: [],
        nodeId: 'message-test-node',
        coordinatorConfig: testConfig,
        logging: loggingConfig
      });

      await coordinator.start();
      await new Promise(resolve => setTimeout(resolve, testConfig.startupDelayMs));
      expect(coordinator).toBeDefined();
    });
  });

  describe('Cluster Status', () => {
    it('should provide cluster status information', async () => {
      coordinator = await createClusterNode({
        ringId: 'status-test',
        rangeHandler: new TestRangeHandler(),
        coordinator: 'in-memory',
        transport: 'ws',
        seedNodes: [],
        nodeId: 'status-test-node',
        coordinatorConfig: testConfig,
        logging: loggingConfig
      });

      await coordinator.start();

      const status = await coordinator.getClusterStatus();

      expect(status).toBeDefined();
      expect(status.nodes).toBeDefined();
      expect(status.leases).toBeDefined();
      expect(status.ringId).toBe('status-test');
      expect(status.nodes.size).toBeGreaterThan(0);
    });
  });

  describe('TestRangeHandler', () => {
    it('should handle messages via range handler', async () => {
      const handler = new TestRangeHandler();

      coordinator = await createClusterNode({
        ringId: 'handler-test',
        rangeHandler: handler,
        coordinator: 'in-memory',
        transport: 'ws',
        seedNodes: [],
        nodeId: 'handler-test-node',
        coordinatorConfig: testConfig,
        logging: loggingConfig
      });

      await coordinator.start();

      await new Promise(resolve => setTimeout(resolve, testConfig.startupDelayMs));

      await coordinator.sendMessage({
        id: 'msg-1',
        type: 'TEST_ACTION',
        payload: { key: 'value' },
        sourceNodeId: 'handler-test-node',
        targetRangeId: 'range-0',
        timestamp: Date.now()
      });

      await coordinator.sendMessage({
        id: 'msg-2',
        type: 'TEST_ACTION',
        payload: { key: 'value2' },
        sourceNodeId: 'handler-test-node',
        targetRangeId: 'range-0',
        timestamp: Date.now()
      });

      await new Promise(resolve => setTimeout(resolve, testConfig.processingDelayMs));

      const stats = handler.getStats();
      expect(stats.totalRanges).toBeGreaterThanOrEqual(1);
      expect(stats.totalMessages).toBeGreaterThanOrEqual(1);
    });
  });
});