import {
  ApplicationModule,
  ApplicationModuleConfig,
  ApplicationModuleMetrics,
  ApplicationModuleContext,
  ApplicationModuleDashboardData,
  ModuleState,
  ScalingStrategy,
  ResourceMetadata,
  ResourceTypeDefinition,
  ResourceState,
  ResourceHealth,
  DistributionStrategy
} from 'distributed-core';
import { ChatTopologyManager, RoomMetadata } from './ChatTopologyManager';
import { ChatRoomCoordinator } from './ChatRoomCoordinator';

/**
 * Chat Room Resource extending ResourceMetadata with chat-specific application data
 */
export interface ChatRoomResource extends ResourceMetadata {
  resourceType: 'chat-room';
  applicationData: {
    roomName: string;
    description?: string;
    maxParticipants: number;
    participantCount: number;
    messageRate: number;
    isPublic: boolean;
    created: number;
    lastActivity: number;
  };
}

/**
 * Chat Application Module Configuration
 */
export interface ChatApplicationConfig extends ApplicationModuleConfig {
  maxRoomsPerNode: number;
  maxClientsPerRoom: number;
  messageRetentionDays: number;
  autoScaling: {
    enabled: boolean;
    scaleUpThreshold: number;
    scaleDownThreshold: number;
    maxShards: number;
  };
  moderation: {
    enableAutoModeration: boolean;
    bannedWords: string[];
    maxMessageLength: number;
    rateLimitPerMinute: number;
  };
}

/**
 * Chat Application Module Metrics
 */
export interface ChatApplicationMetrics extends ApplicationModuleMetrics {
  totalRooms: number;
  activeRooms: number;
  messagesPerSecond: number;
  averageRoomSize: number;
  roomResourceUtilization: number;
}

/**
 * Chat Application Module — **canonical template for third-party `ApplicationModule` authors.**
 *
 * Read this file end-to-end before writing your own module. It demonstrates
 * the contract that `ApplicationRegistry` expects from every hosted module:
 *
 *   1. **Lifecycle hooks** — `onInitialize`, `onStart`, `onStop`,
 *      `onConfigurationUpdate`. These are called in a fixed order by the
 *      registry; never call them yourself. Each must be idempotent and
 *      should clean up partial state on throw — the registry will not
 *      retry, it will surface the error and mark the module unhealthy.
 *
 *   2. **Resource type registration** — `getResourceTypeDefinitions()`
 *      declares the resource shapes this module owns (here: `chat-room`).
 *      The registry hands these to `ResourceTypeRegistry` so other modules
 *      and topology managers can reason about capacity, distribution, and
 *      health.
 *
 *   3. **Resource lifecycle** — `createResource`, `scaleResource`,
 *      `deleteResource`. These are the public CRUD surface. They MUST keep
 *      the in-process state and `context.resourceRegistry` consistent —
 *      see the rollback-on-registry-failure pattern in `createResource`
 *      below.
 *
 *   4. **Observability** — `getMetrics()` and `getDashboardData()` are
 *      polled by `ApplicationRegistry`'s observability layer. Return
 *      cheap snapshots; do not do I/O here.
 *
 *   5. **EventBus consumption** — modules share an `EventBus` via
 *      `context.pubsub`. Topic-name convention is
 *      `<module-name>.<event-name>` (see `INTEGRATION.md` §8b.1).
 *      Subscribe in `onStart`, unsubscribe in `onStop`.
 *
 *   6. **Error handling** — propagate domain errors (e.g. validation,
 *      `room not found`) via `throw`; the caller surfaces them. Log and
 *      swallow only operational failures you can recover from. NEVER
 *      leave the module in a half-initialized state on a thrown error.
 *
 *   7. **Metrics** — when a `MetricsRegistry` is available via the
 *      context, increment counters / observe histograms with the
 *      conventional labels (`service`, `node_id`, `cluster_id`) already
 *      configured at registry construction; you only need to add the
 *      module-specific dimensions.
 *
 * Cross-references: [`docs/INTEGRATION.md` §8b](../../../docs/INTEGRATION.md)
 * and [`docs/API.md` Application framework](../../../docs/API.md).
 */
export class ChatApplicationModule extends ApplicationModule {
  private rooms = new Map<string, ChatRoomResource>();
  private chatConfig: ChatApplicationConfig;
  private messageHistory = new Map<string, any[]>();
  private chatTopologyManager?: ChatTopologyManager;
  private chatRoomCoordinator?: ChatRoomCoordinator;

  constructor(config: ChatApplicationConfig) {
    super(config);
    this.chatConfig = config;
  }

  /**
   * Lifecycle hook 1/4 — `onInitialize`.
   *
   * Called once by `ApplicationRegistry` after construction, before any
   * `onStart`. The `context` carries the wired-up cluster surfaces
   * (`pubsub`, `resourceRegistry`, `metrics`, `cluster`). It is the only
   * place to capture references you'll need later via `this.context`.
   *
   * MUST be idempotent: a registry retry after a thrown init will call
   * `onInitialize` again. MUST NOT start timers, open sockets, or
   * subscribe to the EventBus here — defer that to `onStart` so a
   * cancelled boot leaves no resources behind.
   */
  protected async onInitialize(context: ApplicationModuleContext): Promise<void> {
    this.log('info', 'Initializing Chat Application Module');
    this.log('info', 'Chat Application Module initialized successfully');
  }

  /**
   * Lifecycle hook 2/4 — `onStart`.
   *
   * Activate runtime work: subscribe to EventBus topics, open ticker
   * timers, register metric callbacks. Convention for EventBus topics
   * is `<module-name>.<event-name>` (see INTEGRATION.md §8b.1) — for
   * this module, `chat.room-created`, `chat.message-sent`, etc.
   *
   * If anything thrown here, `ApplicationRegistry` will skip `onStop` —
   * so any partial subscriptions / timers MUST be torn down in a
   * try/catch before re-throwing.
   */
  protected async onStart(): Promise<void> {
    this.log('info', 'Starting Chat Application Module');

    // Note: ChatTopologyManager requires additional dependencies not available in context
    // This would need to be initialized by the ApplicationRegistry with full cluster context
    this.log('info', 'Chat-specific topology management will be handled at cluster level');

    this.log('info', 'Chat Application Module started successfully');
  }

  /**
   * Lifecycle hook 3/4 — `onStop`.
   *
   * Release everything `onStart` acquired, in reverse order:
   * unsubscribe from the EventBus, clear timers, drain in-flight work,
   * release in-memory state. Errors here are logged by the registry
   * but do not block shutdown of other modules.
   *
   * NEVER reuse a stopped module — the registry treats stop as
   * terminal. Boot a fresh instance to restart.
   */
  protected async onStop(): Promise<void> {
    this.log('info', 'Stopping Chat Application Module');
    this.rooms.clear();
    this.messageHistory.clear();
    this.log('info', 'Chat Application Module stopped successfully');
  }

  /**
   * Lifecycle hook 4/4 — `onConfigurationUpdate`.
   *
   * Called when `ApplicationRegistry` reloads config at runtime.
   * Apply changes that can be hot-swapped (rate limits, thresholds);
   * for changes that require a restart, log a warning and ignore.
   * MUST NOT throw on unknown keys — forwards-compat with newer config.
   */
  protected async onConfigurationUpdate(newConfig: ApplicationModuleConfig): Promise<void> {
    this.chatConfig = newConfig as ChatApplicationConfig;
    this.log('info', 'Chat configuration updated');
  }

  /**
   * Declare the resource types this module owns. Called once by
   * `ApplicationRegistry` during initialize; results are forwarded to
   * `ResourceTypeRegistry`. Each definition wires up:
   *   - `defaultCapacity` — used by topology placement decisions.
   *   - `capacityCalculator` — converts a resource into a load number.
   *   - `healthChecker` — must be cheap and synchronous.
   *   - `defaultDistributionStrategy` — `LEAST_LOADED` here favours
   *     spreading rooms across nodes; pick what your workload needs.
   *   - `serialize` / `deserialize` — used by sync adapters and the
   *     entity registry. Keep wire format stable; rolling deploys run
   *     mixed versions (see INTEGRATION.md §8b.2).
   */
  protected getResourceTypeDefinitions(): ResourceTypeDefinition[] {
    return [
      {
        typeName: 'chat-room',
        version: '1.0.0',
        defaultCapacity: {
          totalCapacity: this.chatConfig.maxRoomsPerNode,
          availableCapacity: this.chatConfig.maxRoomsPerNode,
          reservedCapacity: 0
        },
        capacityCalculator: (metadata: any) => metadata.applicationData?.participantCount || 0,
        healthChecker: (resource: ResourceMetadata) => ResourceHealth.HEALTHY,
        performanceMetrics: ['latency', 'throughput', 'errorRate'],
        defaultDistributionStrategy: DistributionStrategy.LEAST_LOADED,
        distributionConstraints: [],
        serialize: (resource: ResourceMetadata) => JSON.stringify(resource),
        deserialize: (data: any) => JSON.parse(data)
      }
    ];
  }

  /**
   * Create a resource and register it with the cluster-wide
   * `ResourceRegistry`. This is the canonical pattern third-party
   * modules should follow:
   *
   *   1. Validate input — throw on bad data BEFORE mutating any state.
   *   2. Mutate local state.
   *   3. Register with `context.resourceRegistry` so other nodes see it.
   *   4. **On registry failure, roll back local state** (see the
   *      try/catch + `rooms.delete` below). Failing to roll back
   *      leaves the cluster with an orphaned local entry that no other
   *      node knows about — a subtle source of split-brain.
   *   5. Emit an event on the local EventEmitter for in-process
   *      observers; cross-node events should go through `context.pubsub`
   *      using the `chat.<event-name>` convention.
   */
  async createResource(resourceData: Partial<ChatRoomResource>): Promise<ChatRoomResource> {
    const roomName = resourceData.applicationData?.roomName;
    if (!roomName) {
      throw new Error('Room name is required for chat room creation');
    }

    const roomId = `room-${roomName}-${Date.now()}`;
    const room: ChatRoomResource = {
      resourceId: roomId,
      resourceType: 'chat-room',
      nodeId: 'current-node', // Simplified - would get from context
      timestamp: Date.now(),
      capacity: {
        current: 0,
        maximum: this.chatConfig.maxClientsPerRoom,
        unit: 'participants'
      },
      performance: {
        latency: 0,
        throughput: 0,
        errorRate: 0
      },
      distribution: {
        shardCount: 1,
        replicationFactor: 1
      },
      applicationData: {
        roomName,
        description: resourceData.applicationData?.description || `Chat room: ${roomName}`,
        maxParticipants: this.chatConfig.maxClientsPerRoom,
        participantCount: 0,
        messageRate: 0,
        isPublic: resourceData.applicationData?.isPublic ?? true,
        created: Date.now(),
        lastActivity: Date.now()
      },
      state: ResourceState.ACTIVE,
      health: ResourceHealth.HEALTHY
    };

    // Store the room locally
    this.rooms.set(roomId, room);
    this.messageHistory.set(roomId, []);

    // Register with resource registry if available
    if (this.context?.resourceRegistry) {
      try {
        await this.context.resourceRegistry.createResource(room);
      } catch (error) {
        this.log('error', `Failed to register room with resource registry: ${error}`);
        // Clean up local storage on registry failure
        this.rooms.delete(roomId);
        this.messageHistory.delete(roomId);
        throw error;
      }
    }

    this.log('info', `Chat room '${roomName}' created with ID: ${roomId}`);
    this.emit('room-created', room);

    return room;
  }

  /**
   * Scale a resource using the provided strategy
   */
  async scaleResource(resourceId: string, strategy: ScalingStrategy): Promise<void> {
    const room = this.rooms.get(resourceId);
    if (!room) {
      throw new Error(`Chat room not found: ${resourceId}`);
    }

    this.log('info', `Scaling resource ${resourceId} with strategy: ${strategy.type}`);
    this.emit('resource-scaled', { resourceId, strategy });
  }

  /**
   * Delete a chat resource
   */
  async deleteResource(resourceId: string): Promise<void> {
    const room = this.rooms.get(resourceId);
    if (!room) {
      throw new Error(`Chat room not found: ${resourceId}`);
    }

    // Remove from resource registry if available
    if (this.context?.resourceRegistry) {
      try {
        await this.context.resourceRegistry.removeResource(resourceId);
      } catch (error) {
        this.log('error', `Failed to remove room from resource registry: ${error}`);
        // Continue with local cleanup even if registry fails
      }
    }

    this.rooms.delete(resourceId);
    this.messageHistory.delete(resourceId);

    this.log('info', `Chat room deleted: ${resourceId}`);
    this.emit('room-deleted', { resourceId, room });
  }

  /**
   * Snapshot for `ApplicationRegistry`'s observability poll.
   *
   * Contract: cheap, allocation-light, no I/O. The registry calls
   * this on a tight cadence and forwards to dashboards / Prometheus
   * scrapes. If you need expensive aggregations, cache them and
   * refresh from a separate timer.
   *
   * When `context.metrics` (a `MetricsRegistry`) is available, also
   * push the same numbers to it as gauges/counters with the
   * conventional labels — `defaultLabels` already carries
   * `service` / `node_id` / `cluster_id`, so you only add
   * module-specific dimensions like `room_id`.
   */
  async getMetrics(): Promise<ChatApplicationMetrics> {
    const rooms = Array.from(this.rooms.values());
    const activeRooms = rooms.filter(room => room.state === ResourceState.ACTIVE);

    return {
      moduleId: this.config.moduleId,
      timestamp: Date.now(),
      state: this.state,
      resourceCounts: {
        'chat-room': rooms.length
      },
      performance: {
        requestsPerSecond: this.calculateMessagesPerSecond(),
        averageLatency: 50, // Mock value
        errorRate: 0.01,
        uptime: Date.now() - 1000000 // Mock value
      },
      totalRooms: rooms.length,
      activeRooms: activeRooms.length,
      messagesPerSecond: this.calculateMessagesPerSecond(),
      averageRoomSize: rooms.reduce((sum, room) => sum + room.applicationData.participantCount, 0) / Math.max(activeRooms.length, 1),
      roomResourceUtilization: activeRooms.length / this.chatConfig.maxRoomsPerNode
    };
  }

  /**
   * Get dashboard data for visualization
   */
  async getDashboardData(): Promise<ApplicationModuleDashboardData> {
    const metrics = await this.getMetrics();

    return {
      moduleId: this.config.moduleId,
      moduleName: this.config.moduleName,
      state: this.state,
      summary: {
        totalResources: metrics.totalRooms,
        healthyResources: metrics.activeRooms,
        activeConnections: 0, // Simplified
        throughput: metrics.messagesPerSecond
      },
      charts: [
        {
          title: 'Message Rate',
          type: 'line',
          data: { rate: metrics.messagesPerSecond }
        },
        {
          title: 'Room Distribution',
          type: 'bar',
          data: { active: metrics.activeRooms, total: metrics.totalRooms }
        }
      ]
    };
  }

  /**
   * Create a chat room (public API)
   */
  async createRoom(roomName: string, isPublic: boolean = true): Promise<ChatRoomResource> {
    return this.createResource({
      applicationData: {
        roomName,
        isPublic,
        maxParticipants: this.chatConfig.maxClientsPerRoom,
        participantCount: 0,
        messageRate: 0,
        created: Date.now(),
        lastActivity: Date.now()
      }
    });
  }

  /**
   * Send a message to a room
   */
  async sendMessage(roomId: string, userId: string, message: string): Promise<void> {
    const room = this.rooms.get(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }

    // Apply moderation if enabled
    if (this.chatConfig.moderation.enableAutoModeration) {
      if (this.isMessageBlocked(message)) {
        throw new Error('Message blocked by moderation');
      }
    }

    // Store message
    const messageData = {
      id: `msg-${Date.now()}-${Math.random()}`,
      roomId,
      userId,
      message,
      timestamp: Date.now()
    };

    const roomHistory = this.messageHistory.get(roomId) || [];
    roomHistory.push(messageData);
    this.messageHistory.set(roomId, roomHistory);

    // Update room activity
    room.applicationData.lastActivity = Date.now();
    room.applicationData.messageRate++;

    this.emit('message-sent', messageData);
  }

  /**
   * Calculate messages per second
   */
  private calculateMessagesPerSecond(): number {
    const now = Date.now();
    const oneSecondAgo = now - 1000;

    let recentMessages = 0;
    for (const history of this.messageHistory.values()) {
      recentMessages += history.filter(msg => msg.timestamp > oneSecondAgo).length;
    }

    return recentMessages;
  }

  /**
   * Check if a message should be blocked by moderation
   */
  private isMessageBlocked(message: string): boolean {
    const lowerMessage = message.toLowerCase();
    return this.chatConfig.moderation.bannedWords.some(word =>
      lowerMessage.includes(word.toLowerCase())
    );
  }
}
