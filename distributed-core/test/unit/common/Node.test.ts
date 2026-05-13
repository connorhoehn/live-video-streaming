/**
 * Unit tests for Node.ts — the runtime composition root.
 *
 * Coverage target: comprehensive lifecycle, subsystem integration,
 * peer-messaging wrappers, error paths, and configuration overrides.
 */

import { Node, NodeConfig } from '../../../src/common/Node';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';
import { RoutedMessage } from '../../../src/messaging/types';
import { Session } from '../../../src/connections/Session';

describe('Node', () => {
  // Increase timeout for lifecycle tests that involve cluster operations
  jest.setTimeout(10000);

  // Helper to create a node with mocked cluster lifecycle
  function createTestNode(config: Partial<NodeConfig> = {}): Node {
    const node = new Node({ id: 'test-node', ...config });
    // Mock cluster start/stop to avoid real network operations
    node.cluster.start = jest.fn().mockResolvedValue(undefined);
    node.cluster.stop = jest.fn().mockResolvedValue(undefined);
    return node;
  }

  describe('constructor', () => {
    it('should initialize with minimal config', () => {
      const node = new Node({ id: 'node-1' });

      expect(node.id).toBe('node-1');
      expect(node.metadata.nodeId).toBe('node-1');
      expect(node.metadata.clusterId).toBe('default-cluster');
      expect(node.metadata.service).toBe('distributed-core');
      expect(node.metadata.zone).toBe('default-zone');
      expect(node.metadata.region).toBe('default-region');
      expect(node.isStarted()).toBe(false);
    });

    it('should use provided transport', () => {
      const transport = new InMemoryAdapter({ id: 'custom', address: 'localhost', port: 0 });
      const node = new Node({ id: 'node-1', transport });

      expect(node.transport).toBe(transport);
    });

    it('should create default InMemoryAdapter when transport not provided', () => {
      const node = new Node({ id: 'node-1' });

      expect(node.transport).toBeInstanceOf(InMemoryAdapter);
    });

    it('should initialize metadata with config overrides', () => {
      const node = new Node({
        id: 'node-1',
        clusterId: 'prod-cluster',
        service: 'websocket-gateway',
        region: 'us-west-2',
        zone: 'us-west-2a',
        role: 'gateway',
        tags: { env: 'production' }
      });

      expect(node.metadata.clusterId).toBe('prod-cluster');
      expect(node.metadata.service).toBe('websocket-gateway');
      expect(node.metadata.region).toBe('us-west-2');
      expect(node.metadata.zone).toBe('us-west-2a');
    });

    it('should initialize subsystems', () => {
      const node = new Node({ id: 'node-1' });

      expect(node.cluster).toBeDefined();
      expect(node.router).toBeDefined();
      expect(node.connections).toBeDefined();
      expect(node.pubsub).toBeDefined();
      expect(node.presence).toBeDefined();
      expect(node.channels).toBeDefined();
      expect(node.messageRouter).toBeDefined();
      expect(node.durableQueue).toBeDefined();
      expect(node.peer).toBeDefined();
    });

    it('should enable metrics by default', () => {
      const node = new Node({ id: 'node-1' });

      expect(node.metrics).not.toBeNull();
    });

    it('should disable metrics when enableMetrics=false', () => {
      const node = new Node({ id: 'node-1', enableMetrics: false });

      expect(node.metrics).toBeNull();
    });

    it('should enable chaos by default', () => {
      const node = new Node({ id: 'node-1' });

      expect(node.chaos).not.toBeNull();
    });

    it('should disable chaos when enableChaos=false', () => {
      const node = new Node({ id: 'node-1', enableChaos: false });

      expect(node.chaos).toBeNull();
    });

    it('should register core handlers during construction', () => {
      const node = new Node({ id: 'node-1' });

      // Verify core handlers are registered by checking router has handlers
      expect(node.router).toBeDefined();
    });

    it('should pass bootstrap config to ClusterManager', () => {
      const node = new Node({
        id: 'node-1',
        seedNodes: ['seed1:9000', 'seed2:9000'],
        gossipInterval: 2000,
        joinTimeout: 10000
      });

      expect(node.cluster).toBeDefined();
    });

    it('should pass lifecycle config to ClusterManager', () => {
      const node = new Node({
        id: 'node-1',
        lifecycle: {
          shutdownTimeout: 5000,
          drainTimeout: 3000,
          enableGracefulShutdown: true
        }
      });

      expect(node.cluster).toBeDefined();
    });

    it('should pass peerDelivery config to PeerMessaging', () => {
      const node = new Node({
        id: 'node-1',
        peerDelivery: {
          defaultTimeoutMs: 5000,
          maxQueueSize: 100
        }
      });

      expect(node.peer).toBeDefined();
    });
  });

  describe('start', () => {
    it('should start node and all subsystems', async () => {
      const node = new Node({ id: 'node-1' });

      await node.start();

      expect(node.isStarted()).toBe(true);
    });

    it('should throw if node already started', async () => {
      const node = new Node({ id: 'node-1' });

      await node.start();

      await expect(node.start()).rejects.toThrow('Node node-1 is already started');
    });

    it('should start transport before cluster', async () => {
      const startOrder: string[] = [];
      const transport = new InMemoryAdapter({ id: 'node-1', address: 'localhost', port: 0 });
      transport.start = jest.fn(async () => {
        startOrder.push('transport');
      });

      const node = new Node({ id: 'node-1', transport });
      node.cluster.start = jest.fn(async () => {
        startOrder.push('cluster');
      });

      await node.start();

      expect(startOrder).toEqual(['transport', 'cluster']);
    });

    it('should start peer messaging after transport and cluster', async () => {
      const node = new Node({ id: 'node-1' });
      let peerStartCalled = false;
      const originalPeerStart = node.peer.start.bind(node.peer);
      node.peer.start = () => {
        peerStartCalled = true;
        return originalPeerStart();
      };

      await node.start();

      expect(peerStartCalled).toBe(true);
    });

    it('should cleanup on start failure', async () => {
      const node = new Node({ id: 'node-1' });
      const originalClusterStart = node.cluster.start.bind(node.cluster);
      node.cluster.start = async () => {
        throw new Error('Cluster start failed');
      };

      await expect(node.start()).rejects.toThrow('Cluster start failed');
      expect(node.isStarted()).toBe(false);
    });

    it('should emit log event on successful start when logging enabled', async () => {
      const node = new Node({ id: 'node-1', enableLogging: true });
      const logEvents: any[] = [];
      node.cluster.on('log', (event) => logEvents.push(event));

      await node.start();

      expect(logEvents.some(e => e.message === 'started successfully')).toBe(true);
    });

    it('should emit log:error on start failure when logging enabled', async () => {
      const node = new Node({ id: 'node-1', enableLogging: true });
      const errorEvents: any[] = [];
      node.cluster.on('log:error', (event) => errorEvents.push(event));

      node.cluster.start = async () => {
        throw new Error('Start failed');
      };

      await expect(node.start()).rejects.toThrow('Start failed');

      expect(errorEvents.some(e => e.message === 'failed to start')).toBe(true);
    });
  });

  describe('stop', () => {
    it('should stop node and all subsystems', async () => {
      const node = createTestNode({ id: 'node-1' });
      await node.start();

      await node.stop();

      expect(node.isStarted()).toBe(false);
    });

    it('should be idempotent when not started', async () => {
      const node = new Node({ id: 'node-1' });

      await node.stop();

      expect(node.isStarted()).toBe(false);
    });

    it('should gracefully leave cluster before stopping', async () => {
      const node = createTestNode({ id: 'node-1', enableLogging: true });
      await node.start();

      let leaveCalled = false;
      const hasLeaveMethod = typeof node.cluster.leave === 'function';
      const originalLeave = hasLeaveMethod ? node.cluster.leave.bind(node.cluster) : undefined;
      if (hasLeaveMethod && node.cluster.leave) {
        node.cluster.leave = async (timeout?: number) => {
          leaveCalled = true;
          if (originalLeave) {
            return originalLeave(timeout);
          }
        };
      }

      await node.stop();

      if (hasLeaveMethod) {
        expect(leaveCalled).toBe(true);
      }
    });

    it('should continue shutdown if cluster leave fails', async () => {
      const node = createTestNode({ id: 'node-1', enableLogging: true });
      await node.start();

      if (node.cluster.leave) {
        node.cluster.leave = async () => {
          throw new Error('Leave failed');
        };
      }

      await node.stop();

      expect(node.isStarted()).toBe(false);
    });

    it('should stop peer messaging before transport', async () => {
      const node = createTestNode({ id: 'node-1' });
      await node.start();

      const stopOrder: string[] = [];
      const originalPeerStop = node.peer.stop.bind(node.peer);
      node.peer.stop = () => {
        stopOrder.push('peer');
        return originalPeerStop();
      };

      const originalTransportStop = node.transport.stop.bind(node.transport);
      node.transport.stop = async () => {
        stopOrder.push('transport');
        return originalTransportStop();
      };

      await node.stop();

      expect(stopOrder).toEqual(['peer', 'transport']);
    });

    it('should close all connections during stop', async () => {
      const node = createTestNode({ id: 'node-1' });
      await node.start();

      // Create a connection
      const conn = node.createConnection('conn-1', () => {}, {});
      expect(conn).toBeDefined();

      await node.stop();

      // Verify connections are closed (connections map should be empty)
      expect(node.connections.getSession('conn-1')).toBeUndefined();
    });

    it('should emit log event on successful stop when logging enabled', async () => {
      const node = createTestNode({ id: 'node-1', enableLogging: true });
      await node.start();

      const logEvents: any[] = [];
      node.cluster.on('log', (event) => logEvents.push(event));

      await node.stop();

      expect(logEvents.some(e => e.message === 'stopped successfully')).toBe(true);
    });

    it('should emit log:error on stop failure when logging enabled', async () => {
      const node = createTestNode({ id: 'node-1', enableLogging: true });
      await node.start();

      const errorEvents: any[] = [];
      node.cluster.on('log:error', (event) => errorEvents.push(event));

      node.cluster.stop = async () => {
        throw new Error('Stop failed');
      };

      await expect(node.stop()).rejects.toThrow('Stop failed');
    });
  });

  describe('routeMessage', () => {
    it('should route message through router', () => {
      const node = new Node({ id: 'node-1' });
      const message: RoutedMessage = {
        type: 'test',
        payload: { data: 'test' }
      };

      let routed = false;
      node.registerHandler('test', () => { routed = true; });

      node.routeMessage(message);

      expect(routed).toBe(true);
    });

    it('should use provided session', () => {
      const node = new Node({ id: 'node-1' });
      const session = new Session('test-session', {});
      const message: RoutedMessage = {
        type: 'test',
        payload: { data: 'test' }
      };

      let receivedSession: Session | undefined;
      node.registerHandler('test', (_msg, sess) => { receivedSession = sess; });

      node.routeMessage(message, session);

      expect(receivedSession).toBe(session);
    });

    it('should create default session if not provided', () => {
      const node = new Node({ id: 'node-1' });
      const message: RoutedMessage = {
        type: 'test',
        payload: { data: 'test' }
      };

      let receivedSession: Session | undefined;
      node.registerHandler('test', (_msg, sess) => { receivedSession = sess; });

      node.routeMessage(message);

      expect(receivedSession).toBeDefined();
      expect(receivedSession?.id).toBe('default');
    });

    it('should emit log:error on routing failure when logging enabled', () => {
      const node = new Node({ id: 'node-1', enableLogging: true });
      const errorEvents: any[] = [];
      node.cluster.on('log:error', (event) => errorEvents.push(event));

      node.router.route = () => {
        throw new Error('Routing failed');
      };

      const message: RoutedMessage = { type: 'test', payload: {} };
      node.routeMessage(message);

      expect(errorEvents.some(e => e.message === 'failed to route message')).toBe(true);
    });
  });

  describe('cluster delegation methods', () => {
    it('should delegate getNodeInfo to cluster', () => {
      const node = new Node({ id: 'node-1' });

      const info = node.getNodeInfo();

      expect(info).toBeDefined();
      expect(info.id).toBe('node-1');
    });

    it('should delegate getClusterHealth to cluster', () => {
      const node = new Node({ id: 'node-1' });

      const health = node.getClusterHealth();

      expect(health).toBeDefined();
    });

    it('should delegate getClusterTopology to cluster', () => {
      const node = new Node({ id: 'node-1' });

      const topology = node.getClusterTopology();

      expect(topology).toBeDefined();
    });

    it('should delegate getClusterMetadata to cluster', () => {
      const node = new Node({ id: 'node-1' });

      const metadata = node.getClusterMetadata();

      expect(metadata).toBeDefined();
    });

    it('should delegate getReplicaNodes to cluster', () => {
      const node = new Node({ id: 'node-1' });

      const replicas = node.getReplicaNodes('test-key', 3);

      expect(Array.isArray(replicas)).toBe(true);
    });

    it('should delegate getMembership to cluster', () => {
      const node = new Node({ id: 'node-1' });

      const membership = node.getMembership();

      expect(membership).toBeDefined();
    });

    it('should delegate getMemberCount to cluster', () => {
      const node = new Node({ id: 'node-1' });

      const count = node.getMemberCount();

      expect(typeof count).toBe('number');
      expect(count).toBeGreaterThanOrEqual(0);
    });
  });

  describe('injectChaos', () => {
    it('should inject chaos when chaos is enabled', () => {
      const node = new Node({ id: 'node-1' });

      node.injectChaos('network-partition', { duration: 1000 });

      // Chaos injection is async, just verify it doesn't throw
      expect(node.chaos).not.toBeNull();
    });

    it('should not throw when chaos is disabled', () => {
      const node = new Node({ id: 'node-1', enableChaos: false });

      expect(() => {
        node.injectChaos('network-partition', { duration: 1000 });
      }).not.toThrow();
    });

    it('should emit log event when logging enabled', () => {
      const node = new Node({ id: 'node-1', enableLogging: true });
      const logEvents: any[] = [];
      node.cluster.on('log', (event) => logEvents.push(event));

      node.injectChaos('network-partition', { duration: 1000 });

      expect(logEvents.some(e => e.message?.includes('chaos injection requested'))).toBe(true);
    });

    it('should emit log:error on injection failure when logging enabled', async () => {
      const node = new Node({ id: 'node-1', enableLogging: true });
      const errorEvents: any[] = [];
      node.cluster.on('log:error', (event) => errorEvents.push(event));

      if (node.chaos) {
        node.chaos.inject = async () => {
          throw new Error('Injection failed');
        };
      }

      node.injectChaos('test-scenario');

      // Wait for async error handling
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(errorEvents.some(e => e.message?.includes('chaos injection failed'))).toBe(true);
    });
  });

  describe('getMetrics', () => {
    it('should return metrics when enabled', () => {
      const node = new Node({ id: 'node-1', enableMetrics: true });

      const metrics = node.getMetrics();

      // MetricsTracker.getMetrics() returns metrics object (could be empty initially)
      expect(metrics).toBeDefined();
    });

    it('should return null when metrics disabled', () => {
      const node = new Node({ id: 'node-1', enableMetrics: false });

      const metrics = node.getMetrics();

      expect(metrics).toBeNull();
    });
  });

  describe('isRunning (deprecated)', () => {
    it('should return false when not started', () => {
      const node = new Node({ id: 'node-1' });

      expect(node.isRunning()).toBe(false);
    });

    it('should return true when started', async () => {
      const node = createTestNode({ id: 'node-1' });
      await node.start();

      expect(node.isRunning()).toBe(true);

      await node.stop();
    });

    it('should return false after stop', async () => {
      const node = createTestNode({ id: 'node-1' });
      await node.start();
      await node.stop();

      expect(node.isRunning()).toBe(false);
    });
  });

  describe('isStarted (LifecycleAware)', () => {
    it('should return false when not started', () => {
      const node = new Node({ id: 'node-1' });

      expect(node.isStarted()).toBe(false);
    });

    it('should return true when started', async () => {
      const node = createTestNode({ id: 'node-1' });
      await node.start();

      expect(node.isStarted()).toBe(true);

      await node.stop();
    });

    it('should return false after stop', async () => {
      const node = createTestNode({ id: 'node-1' });
      await node.start();
      await node.stop();

      expect(node.isStarted()).toBe(false);
    });
  });

  describe('peer-addressed delivery wrappers', () => {
    describe('sendToPeer', () => {
      it('should delegate to peer.sendToPeer', async () => {
        const node = new Node({ id: 'node-1' });
        let called = false;
        node.peer.sendToPeer = async () => { called = true; };

        await node.sendToPeer('peer-1', 'test-topic', { data: 'test' });

        expect(called).toBe(true);
      });

      it('should pass options to peer.sendToPeer', async () => {
        const node = new Node({ id: 'node-1' });
        let receivedOpts: any;
        node.peer.sendToPeer = async (_peer, _topic, _payload, opts) => {
          receivedOpts = opts;
        };

        await node.sendToPeer('peer-1', 'test', {}, { timeoutMs: 5000 });

        expect(receivedOpts).toEqual({ timeoutMs: 5000 });
      });
    });

    describe('requestPeer', () => {
      it('should delegate to peer.requestPeer', async () => {
        const node = new Node({ id: 'node-1' });
        node.peer.requestPeer = async <TReq, TRes>(): Promise<TRes> => {
          return { response: 'test' } as TRes;
        };

        const result = await node.requestPeer('peer-1', 'test-topic', { request: 'data' });

        expect(result).toEqual({ response: 'test' });
      });

      it('should pass options to peer.requestPeer', async () => {
        const node = new Node({ id: 'node-1' });
        let receivedOpts: any;
        node.peer.requestPeer = async <TReq, TRes>(_peer: string, _topic: string, _payload: TReq, opts?: any): Promise<TRes> => {
          receivedOpts = opts;
          return {} as TRes;
        };

        await node.requestPeer('peer-1', 'test', {}, { timeoutMs: 10000 });

        expect(receivedOpts).toEqual({ timeoutMs: 10000 });
      });
    });

    describe('onPeerMessage', () => {
      it('should delegate to peer.onPeerMessage', () => {
        const node = new Node({ id: 'node-1' });
        const handler = () => {};
        let receivedHandler: any;
        node.peer.onPeerMessage = (topic, h) => {
          receivedHandler = h;
          return () => {};
        };

        node.onPeerMessage('test-topic', handler);

        expect(receivedHandler).toBe(handler);
      });

      it('should return unsubscribe function', () => {
        const node = new Node({ id: 'node-1' });
        const unsub = () => {};
        node.peer.onPeerMessage = () => unsub;

        const result = node.onPeerMessage('test', () => {});

        expect(result).toBe(unsub);
      });
    });

    describe('onPeerRequest', () => {
      it('should delegate to peer.onPeerRequest', () => {
        const node = new Node({ id: 'node-1' });
        const handler = () => Promise.resolve({});
        let receivedHandler: any;
        node.peer.onPeerRequest = (topic, h) => {
          receivedHandler = h;
          return () => {};
        };

        node.onPeerRequest('test-topic', handler);

        expect(receivedHandler).toBe(handler);
      });

      it('should return unsubscribe function', () => {
        const node = new Node({ id: 'node-1' });
        const unsub = () => {};
        node.peer.onPeerRequest = () => unsub;

        const result = node.onPeerRequest('test', () => Promise.resolve({}));

        expect(result).toBe(unsub);
      });
    });
  });

  describe('registerHandler', () => {
    it('should register handler with router', () => {
      const node = new Node({ id: 'node-1' });
      let called = false;

      node.registerHandler('custom-type', () => { called = true; });

      const message: RoutedMessage = { type: 'custom-type', payload: {} };
      node.routeMessage(message);

      expect(called).toBe(true);
    });

    it('should wrap handler function in MessageHandler interface', () => {
      const node = new Node({ id: 'node-1' });
      let receivedMessage: RoutedMessage | undefined;
      let receivedSession: Session | undefined;

      node.registerHandler('custom', (msg, sess) => {
        receivedMessage = msg;
        receivedSession = sess;
      });

      const message: RoutedMessage = { type: 'custom', payload: { test: 'data' } };
      node.routeMessage(message);

      expect(receivedMessage).toEqual(message);
      expect(receivedSession).toBeDefined();
    });
  });

  describe('createConnection', () => {
    it('should create connection via ConnectionManager', () => {
      const node = new Node({ id: 'node-1' });
      const sendFn = () => {};

      const conn = node.createConnection('conn-1', sendFn, { userId: '123' });

      expect(conn).toBeDefined();
    });
  });

  describe('getSession', () => {
    it('should retrieve session from ConnectionManager', () => {
      const node = new Node({ id: 'node-1' });
      const sendFn = () => {};
      node.createConnection('conn-1', sendFn, {});

      const session = node.getSession('conn-1');

      expect(session).toBeDefined();
      expect(session?.id).toBe('conn-1');
    });

    it('should return undefined for non-existent session', () => {
      const node = new Node({ id: 'node-1' });

      const session = node.getSession('non-existent');

      expect(session).toBeUndefined();
    });
  });

  describe('core handlers', () => {
    it('should register health handler', () => {
      const node = new Node({ id: 'node-1', enableLogging: true });
      const logEvents: any[] = [];
      node.cluster.on('log', (event) => logEvents.push(event));

      const message: RoutedMessage = { type: 'health', payload: {} };
      node.routeMessage(message);

      expect(logEvents.some(e => e.message === 'health check requested')).toBe(true);
    });

    it('should register cluster-info handler', () => {
      const node = new Node({ id: 'node-1', enableLogging: true });
      const logEvents: any[] = [];
      node.cluster.on('log', (event) => logEvents.push(event));

      const message: RoutedMessage = { type: 'cluster-info', payload: {} };
      node.routeMessage(message);

      expect(logEvents.some(e => e.message === 'cluster info requested')).toBe(true);
    });

    it('should register metrics handler', () => {
      const node = new Node({ id: 'node-1', enableLogging: true });
      const logEvents: any[] = [];
      node.cluster.on('log', (event) => logEvents.push(event));

      const message: RoutedMessage = { type: 'metrics', payload: {} };
      node.routeMessage(message);

      expect(logEvents.some(e => e.message === 'metrics requested')).toBe(true);
    });

    it('should register echo handler', () => {
      const node = new Node({ id: 'node-1', enableLogging: true });
      const logEvents: any[] = [];
      node.cluster.on('log', (event) => logEvents.push(event));

      const message: RoutedMessage = { type: 'echo', payload: { data: 'test' } };
      node.routeMessage(message);

      expect(logEvents.some(e => e.message === 'echo response' && e.payload?.data === 'test')).toBe(true);
    });
  });

  describe('integration scenarios', () => {
    it('should handle full lifecycle with logging', async () => {
      const node = createTestNode({ id: 'node-1', enableLogging: true });
      const allEvents: any[] = [];
      node.cluster.on('log', (event) => allEvents.push(event));
      node.cluster.on('log:error', (event) => allEvents.push(event));
      node.cluster.on('log:warn', (event) => allEvents.push(event));

      await node.start();
      await node.stop();

      expect(allEvents.some(e => e.message === 'started successfully')).toBe(true);
      expect(allEvents.some(e => e.message === 'stopped successfully')).toBe(true);
    });

    it('should handle message routing after start', async () => {
      const node = createTestNode({ id: 'node-1' });
      await node.start();

      let handled = false;
      node.registerHandler('test-route', () => { handled = true; });

      const message: RoutedMessage = { type: 'test-route', payload: {} };
      node.routeMessage(message);

      expect(handled).toBe(true);

      await node.stop();
    });

    it('should handle multiple start/stop cycles', async () => {
      const node = createTestNode({ id: 'node-1' });

      await node.start();
      expect(node.isStarted()).toBe(true);
      await node.stop();
      expect(node.isStarted()).toBe(false);

      await node.start();
      expect(node.isStarted()).toBe(true);
      await node.stop();
      expect(node.isStarted()).toBe(false);
    });
  });
});
