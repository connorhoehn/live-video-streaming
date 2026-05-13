/**
 * Node.ts
 *
 * v0.3.6 changes (audit M1):
 *   - `class Node` now declares `implements LifecycleAware`.
 *   - Added a public `isStarted(): boolean` method to satisfy the contract.
 *     The legacy `isRunning()` is retained as a deprecated alias.
 *
 * PRINCIPLES AND IDEALS
 * 
 * 1. Composability:
 *    - The Node class acts as a composition root for the distributed system runtime.
 *    - It integrates independent subsystems (cluster, router, messaging, sessions, connections, diagnostics).
 * 
 * 2. Encapsulation:
 *    - Node owns the full lifecycle and coordination of its internal components.
 *    - External systems interact with Node, not its internals, unless explicitly exposed.
 * 
 * 3. Observability:
 *    - Node provides a central place for diagnostics, chaos injection, metrics, and visibility into node state.
 * 
 * 4. Portability:
 *    - Designed to work in any environment (test harness, CLI launcher, embedded runtime, gateway process).
 * 
 * 5. Extendability:
 *    - The Node class is designed to evolve: adding RPC handlers, coordination protocols, or runtime plugins should not require rewriting core logic.
 * 
 * OBJECTIVES (CURRENT AND FUTURE)
 * 
 * ✅ Phase 1 - Core Runtime
 *    - Instantiate and manage ClusterManager, Router, and core handler registries.
 *    - Handle start() and stop() lifecycle hooks.
 *    - Provide a routeMessage() entry point for inbound messages.
 * 
 * 🛠️ Phase 2 - Runtime Identity and Discovery
 *    - Expose node metadata (id, region, labels).
 *    - Hook into membership protocols (gossip, failure detection).
 *    - Participate in consistent hashing ring.
 * 
 * 🔌 Phase 3 - Transport Integration
 *    - Allow external adapters (WebSocket, gRPC, in-memory) to call routeMessage().
 *    - Integrate session-level connection tracking and stream management.
 * 
 * 📡 Cluster Coordination and Orchestration
 *    - Participate in leader election, cluster health reporting, and sharded task assignment.
 *    - React to changes in membership or partitions.
 * 
 * 🔍 Phase 5 - Observability & Fault Injection
 *    - Integrate metrics and diagnostics tracking for local + remote events.
 *    - Inject synthetic faults and latency with ChaosInjector.
 * 
 * 🎯 Final Vision
 *    - Node represents a self-managing, runtime container that can participate
 *      in distributed coordination, handle routing, and provide observability.
 */

import { ClusterManager } from '../cluster/ClusterManager';
import { BootstrapConfig, BOOTSTRAP_DEFAULTS } from '../config/BootstrapConfig';
import { Router } from '../messaging/Router';
import { RoutedMessage, MessageHandler } from '../messaging/types';
import { ConnectionManager } from '../connections/ConnectionManager';
import { Session } from '../connections/Session';
import { NodeMetadata } from '../identity/NodeMetadata';
import { MetricsTracker } from '../monitoring/metrics/MetricsTracker';
import { ChaosInjector } from '../diagnostics/ChaosInjector';
import { Transport } from '../transport/Transport';
import { InMemoryAdapter } from '../transport/adapters/InMemoryAdapter';
import { NodeInfo, ClusterHealth, ClusterTopology, ClusterMetadata } from '../cluster/types';
import { PubSubManager } from '../gateway/pubsub/PubSubManager';
import { PresenceManager } from '../gateway/presence/PresenceManager';
import { ChannelManager } from '../gateway/channel/ChannelManager';
import { MessageRouter } from '../gateway/routing/MessageRouter';
import { DurableQueueManager } from '../gateway/queue/DurableQueueManager';
import { LifecycleAware } from './LifecycleAware';
import { PeerMessaging } from '../messaging/peer/PeerMessaging';
import {
  PeerMessageHandler,
  PeerRequestHandler,
  PeerMessagingConfig,
  RequestOptions,
  SendOptions,
  Unsubscribe,
} from '../messaging/peer/types';
import { AlreadyStartedError } from './errors';

export interface NodeConfig {
  id: string;
  clusterId?: string;        // For NodeMetadata
  service?: string;          // For NodeMetadata
  region?: string;
  zone?: string;
  role?: string;
  tags?: Record<string, string>;
  seedNodes?: string[];
  transport?: Transport;
  enableMetrics?: boolean;
  enableChaos?: boolean;
  enableLogging?: boolean;
  
  /** Gossip protocol interval in ms. Default: 1000 */
  gossipInterval?: number;
  /** Timeout for joining the cluster in ms. Default: 5000 */
  joinTimeout?: number;
  /** Failure detector tuning (heartbeat, dead-timeout, etc.). */
  failureDetector?: import('../config/BootstrapConfig').FailureDetectorOptions;
  // Lifecycle configuration for shutdown behavior
  lifecycle?: {
    shutdownTimeout?: number;
    drainTimeout?: number;
    enableAutoRebalance?: boolean;
    rebalanceThreshold?: number;
    enableGracefulShutdown?: boolean;
    maxShutdownWait?: number;
  };

  /**
   * Peer-addressed delivery (v0.4.3) configuration. See
   * `docs/specs/v0.4-peer-addressed-delivery.md`.
   */
  peerDelivery?: PeerMessagingConfig;
}

export class Node implements LifecycleAware {
  readonly id: string;
  readonly metadata: NodeMetadata;

  // Core subsystems
  readonly cluster: ClusterManager;
  readonly router: Router;
  readonly connections: ConnectionManager;
  readonly metrics: MetricsTracker | null;
  readonly chaos: ChaosInjector | null;

  // Gateway subsystems
  readonly pubsub: PubSubManager;
  readonly presence: PresenceManager;
  readonly channels: ChannelManager;
  readonly messageRouter: MessageRouter;
  readonly durableQueue: DurableQueueManager;

  /**
   * Peer-addressed delivery API (v0.4.3). Lifecycle is managed by Node:
   * `start()` wires the transport + cluster listeners; `stop()` flushes
   * pending requests and detaches.
   */
  readonly peer: PeerMessaging;

  readonly transport: Transport;
  private _isStarted = false;
  private enableLogging: boolean;

  constructor(config: NodeConfig) {
    this.id = config.id;
    this.enableLogging = config.enableLogging ?? false;

    // Initialize transport (default to InMemoryAdapter if not provided)
    this.transport = config.transport || new InMemoryAdapter({
      id: config.id,
      address: 'localhost',
      port: 0
    });

    // Initialize cluster management
    const bootstrapConfig = new BootstrapConfig(
      config.seedNodes || [],
      config.joinTimeout ?? BOOTSTRAP_DEFAULTS.joinTimeout,
      config.gossipInterval ?? BOOTSTRAP_DEFAULTS.gossipInterval,
      this.enableLogging,
      config.failureDetector,
      undefined, // keyManager
      config.lifecycle,
    );
    const nodeMetadata = {
      region: config.region,
      zone: config.zone,
      role: config.role,
      tags: config.tags
    };
    this.cluster = new ClusterManager(config.id, this.transport, bootstrapConfig, 100, nodeMetadata, config.lifecycle);

    // Initialize proper NodeMetadata with all required fields
    const pubKey = this.cluster.keyManager ? this.cluster.keyManager.getPublicKey() : 'temp-key';
    
    this.metadata = new NodeMetadata(
      config.id,
      config.clusterId || 'default-cluster',
      config.service || 'distributed-core',
      config.zone || 'default-zone',
      config.region || 'default-region',
      pubKey
    );

    // Initialize other subsystems
    this.router = new Router();
    this.connections = new ConnectionManager();
    this.metrics = config.enableMetrics !== false ? new MetricsTracker() : null;
    this.chaos = config.enableChaos !== false ? new ChaosInjector() : null;

    // Initialize gateway subsystems
    this.pubsub = new PubSubManager(config.id, this.transport, this.cluster);
    this.presence = new PresenceManager(config.id, this.transport, this.cluster);
    this.channels = new ChannelManager(config.id, this.transport, this.cluster);
    this.messageRouter = new MessageRouter(config.id, this.transport, this.presence, this.channels, this.pubsub);
    this.durableQueue = new DurableQueueManager(config.id);

    // Initialize peer-addressed delivery (v0.4.3). The dispatcher is
    // started lazily during Node.start() so the transport is already
    // listening when we hook in.
    this.peer = new PeerMessaging(config.id, this.transport, this.cluster, config.peerDelivery);

    // Register core message handlers
    this.registerCoreHandlers();
  }

  /**
   * Start the node and all its subsystems
   */
  async start(): Promise<void> {
    if (this._isStarted) {
      throw new AlreadyStartedError(`Node ${this.id}`);
    }

    try {
      // Start subsystems in order
      await this.transport.start();
      await this.cluster.start();

      // Wire peer-addressed delivery now that transport + cluster are up.
      this.peer.start();

      // Note: MetricsTracker doesn't have start/stop methods yet - skip for now
      // if (this.metrics) {
      //   await this.metrics.start();
      // }

      // Set up transport message routing - this will depend on actual Transport API
      // this.transport.onMessage((message) => {
      //   this.routeMessage(message);
      // });

      this._isStarted = true;
      if (this.enableLogging) {
        this.cluster.emit('log', { component: 'Node', nodeId: this.id, message: 'started successfully' });
      }
    } catch (error: unknown) {
      if (this.enableLogging) {
        this.cluster.emit('log:error', { component: 'Node', nodeId: this.id, message: 'failed to start', error });
      }
      await this.stop(); // Cleanup on failure
      throw error;
    }
  }

  /**
   * Stop the node and all its subsystems
   */
  async stop(): Promise<void> {
    if (!this._isStarted) {
      return;
    }

    try {
      // First, gracefully leave the cluster to notify other nodes
      try {
        if (this.cluster && typeof this.cluster.leave === 'function') {
          if (this.enableLogging) {
            this.cluster.emit('log', { component: 'Node', nodeId: this.id, message: 'gracefully leaving cluster' });
          }
          await this.cluster.leave(5000); // 5 second timeout for departure
        }
      } catch (leaveError: unknown) {
        if (this.enableLogging) {
          this.cluster.emit('log:warn', { component: 'Node', nodeId: this.id, message: 'graceful cluster leave failed', error: leaveError });
        }
        // Continue with shutdown even if graceful leave fails
      }

      // Stop subsystems in reverse order
      // Note: MetricsTracker doesn't have start/stop methods yet - skip for now
      // if (this.metrics) {
      //   await this.metrics.stop();
      // }

      // Detach peer-addressed delivery before tearing down transport so
      // pending requests are rejected with PeerDisconnectedError rather
      // than hanging until their timeout.
      this.peer.stop();

      await this.cluster.stop();
      await this.transport.stop();

      // Cleanup gateway subsystems
      this.pubsub.destroy();
      this.presence.destroy();
      this.channels.destroy();
      await this.durableQueue.close();

      // Close all connections to clean up timers
      this.connections.closeAll();

      this._isStarted = false;
      if (this.enableLogging) {
        this.cluster.emit('log', { component: 'Node', nodeId: this.id, message: 'stopped successfully' });
      }
    } catch (error: unknown) {
      if (this.enableLogging) {
        this.cluster.emit('log:error', { component: 'Node', nodeId: this.id, message: 'error during stop', error });
      }
      throw error;
    }
  }

  /**
   * Route an incoming message through the node's router
   */
  routeMessage(message: RoutedMessage, session?: Session): void {
    try {
      // Router expects a Session, so create a default one if not provided
      const defaultSession = session || new Session('default', {});
      this.router.route(message, defaultSession);
      
      // Track metrics if enabled - MetricsTracker doesn't have track method yet
      // if (this.metrics) {
      //   this.metrics.track('messages.routed', 1);
      // }
    } catch (error: unknown) {
      if (this.enableLogging) {
        this.cluster.emit('log:error', { component: 'Node', nodeId: this.id, message: 'failed to route message', error });
      }
      // if (this.metrics) {
      //   this.metrics.track('messages.routing_errors', 1);
      // }
    }
  }

  /**
   * Get node information
   */
  getNodeInfo(): NodeInfo {
    return this.cluster.getNodeInfo();
  }

  /**
   * Get cluster health information
   */
  getClusterHealth(): ClusterHealth {
    return this.cluster.getClusterHealth();
  }

  /**
   * Get cluster topology information
   */
  getClusterTopology(): ClusterTopology {
    return this.cluster.getTopology();
  }

  /**
   * Get cluster metadata
   */
  getClusterMetadata(): ClusterMetadata {
    return this.cluster.getMetadata();
  }

  /**
   * Get the nodes responsible for a given key
   */
  getReplicaNodes(key: string, replicationFactor = 3): string[] {
    return this.cluster.getReplicaNodes(key, replicationFactor);
  }

  /**
   * Get current cluster membership
   */
  getMembership() {
    return this.cluster.getMembership();
  }

  /**
   * Get member count
   */
  getMemberCount(): number {
    return this.cluster.getMemberCount();
  }

  /**
   * Inject chaos for testing
   */
  injectChaos(scenario: string, config: Record<string, unknown> = {}): void {
    if (this.chaos) {
      this.chaos.inject(scenario, config).catch(err => {
        if (this.enableLogging) {
          this.cluster.emit('log:error', { component: 'Node', nodeId: this.id, message: `chaos injection failed: ${scenario}`, error: err });
        }
      });
    }
    if (this.enableLogging) {
      this.cluster.emit('log', { component: 'Node', nodeId: this.id, message: `chaos injection requested: ${scenario}`, config });
    }
  }

  /**
   * Get current metrics snapshot from MetricsTracker
   */
  getMetrics() {
    return this.metrics ? this.metrics.getMetrics() : null;
  }

  /**
   * Check if node is started.
   *
   * @deprecated Since v0.3.6. Will be removed in v0.16.0. Use {@link isStarted} instead
   * (matches `LifecycleAware` contract).
   */
  isRunning(): boolean {
    return this._isStarted;
  }

  /**
   * `LifecycleAware` contract — true once {@link start} has succeeded and
   * before {@link stop} has run.
   */
  isStarted(): boolean {
    return this._isStarted;
  }

  // ---------------------------------------------------------------------------
  // Peer-addressed delivery (v0.4.3) — convenience wrappers around `this.peer`.
  // See `docs/specs/v0.4-peer-addressed-delivery.md`.
  // ---------------------------------------------------------------------------

  /** Fire-and-forget peer-addressed send. */
  sendToPeer<T = unknown>(
    peerId: string,
    topic: string,
    payload: T,
    opts?: SendOptions,
  ): Promise<void> {
    return this.peer.sendToPeer(peerId, topic, payload, opts);
  }

  /** Request/response peer-addressed call. */
  requestPeer<TReq = unknown, TRes = unknown>(
    peerId: string,
    topic: string,
    payload: TReq,
    opts?: RequestOptions,
  ): Promise<TRes> {
    return this.peer.requestPeer<TReq, TRes>(peerId, topic, payload, opts);
  }

  /** Subscribe to inbound peer-addressed `msg` envelopes for a topic. */
  onPeerMessage<T = unknown>(topic: string, handler: PeerMessageHandler<T>): Unsubscribe {
    return this.peer.onPeerMessage(topic, handler);
  }

  /** Subscribe to inbound peer-addressed `req` envelopes for a topic. */
  onPeerRequest<TReq = unknown, TRes = unknown>(
    topic: string,
    handler: PeerRequestHandler<TReq, TRes>,
  ): Unsubscribe {
    return this.peer.onPeerRequest(topic, handler);
  }

  /**
   * Register a custom message handler with proper MessageHandler interface
   */
  registerHandler(messageType: string, handlerFn: (message: RoutedMessage, session: Session) => void): void {
    const handler: MessageHandler = {
      handle: handlerFn
    };
    this.router.register(messageType, handler);
  }

  /**
   * Create a new connection (since ConnectionManager doesn't have createSession)
   */
  createConnection(connectionId: string, sendFn: Parameters<ConnectionManager['createConnection']>[1], metadata: Parameters<ConnectionManager['createConnection']>[2] = {}): ReturnType<ConnectionManager['createConnection']> {
    return this.connections.createConnection(connectionId, sendFn, metadata);
  }

  /**
   * Get an existing session
   */
  getSession(sessionId: string): Session | undefined {
    return this.connections.getSession(sessionId);
  }

  /**
   * Register core system handlers with proper MessageHandler interface
   */
  private registerCoreHandlers(): void {
    // Health check handler
    this.registerHandler('health', (_message: RoutedMessage, _session: Session) => {
      if (this.enableLogging) {
        this.cluster.emit('log', { component: 'Node', nodeId: this.id, message: 'health check requested', status: 'healthy', memberCount: this.getMemberCount() });
      }
    });

    // Cluster info handler
    this.registerHandler('cluster-info', (_message: RoutedMessage, _session: Session) => {
      if (this.enableLogging) {
        this.cluster.emit('log', { component: 'Node', nodeId: this.id, message: 'cluster info requested' });
      }
    });

    // Metrics handler
    this.registerHandler('metrics', (_message: RoutedMessage, _session: Session) => {
      if (this.enableLogging) {
        this.cluster.emit('log', { component: 'Node', nodeId: this.id, message: 'metrics requested' });
      }
    });

    // Echo handler for testing
    this.registerHandler('echo', (message: RoutedMessage, _session: Session) => {
      if (this.enableLogging) {
        this.cluster.emit('log', { component: 'Node', nodeId: this.id, message: 'echo response', payload: message.payload });
      }
    });
  }
}
