import { EventEmitter } from 'events';
import { EntityRegistry, EntityRecord } from '../entity/types';
import { EntityRegistryFactory, EntityRegistryType } from '../entity/EntityRegistryFactory';
import { MetricsRegistry } from '../../monitoring/metrics/MetricsRegistry';
import { NotStartedError } from '../../common/errors';
import {
  ResourceMetadata,
  ResourceTypeDefinition,
  ResourceEvent,
  ResourceEventType,
} from './types';

/**
 * Configuration for the ResourceRegistry
 */
export interface ResourceRegistryConfig {
  nodeId: string;
  entityRegistryType?: EntityRegistryType;
  entityRegistryConfig?: Record<string, unknown>;
  /**
   * Optional metrics registry. Forwarded to the underlying entity registry
   * via {@link EntityRegistryFactory.create} so update/lookup/compaction
   * counters are recorded with the configured namespace and labels.
   * See FR-1 in the integration roadmap.
   */
  metrics?: MetricsRegistry;
  /**
   * Optional pre-built {@link EntityRegistry}. When provided, ResourceRegistry
   * adopts this instance instead of constructing a fresh one via the factory.
   * Lets consumers thread `cluster.registry` (e.g. a `RaftEntityRegistry`)
   * through ResourceRegistry so resource-typed records share the same
   * durability guarantees as the rest of the cluster's entity state.
   *
   * Mutually exclusive with `entityRegistryType` / `entityRegistryConfig`.
   * When set, those fields are ignored.
   *
   * Added in v0.10.0 — closes the gap where `entityRegistryType: 'raft'`
   * was unreachable through ResourceRegistry's constructor and consumers
   * had to downgrade resource-side state to `wal` or `memory` (techdebt
   * 5.2 from the gateway integration review).
   */
  entityRegistry?: EntityRegistry;
}

/**
 * ResourceRegistry: A facade over EntityRegistry for resource management
 * 
 * This bridges the gap between the existing EntityRegistry infrastructure
 * and the new ResourceMetadata system, allowing us to leverage the
 * distributed entity management capabilities for generic resources.
 */
export class ResourceRegistry extends EventEmitter {
  private entityRegistry: EntityRegistry;
  private resourceTypes = new Map<string, ResourceTypeDefinition>();
  private nodeId: string;
  private isRunning = false;

  constructor(config: ResourceRegistryConfig) {
    super();
    this.nodeId = config.nodeId;

    if (config.entityRegistry) {
      // v0.10.0 — consumer-supplied registry. Used to thread the cluster's
      // RaftEntityRegistry through ResourceRegistry so resources get the
      // same durability + consensus guarantees (techdebt 5.2).
      this.entityRegistry = config.entityRegistry;
    } else if (config.entityRegistryType) {
      // Construct a fresh registry via the factory.
      this.entityRegistry = EntityRegistryFactory.create({
        type: config.entityRegistryType,
        nodeId: config.nodeId,
        ...config.entityRegistryConfig,
        metrics: config.metrics,
      });
    } else {
      throw new Error(
        'ResourceRegistry: must provide either `entityRegistry` (pre-built) or `entityRegistryType` (factory shorthand).',
      );
    }

    // Bridge entity events to resource events
    this.setupEntityEventBridge();
  }

  /**
   * Register a resource type definition
   */
  registerResourceType(definition: ResourceTypeDefinition): void {
    this.resourceTypes.set(definition.typeName, definition);
  }

  /**
   * Create a new resource using the entity system
   */
  async createResource(resourceMetadata: ResourceMetadata): Promise<ResourceMetadata> {
    if (!this.isRunning) {
      throw new NotStartedError('ResourceRegistry');
    }

    // Validate resource type is registered
    const typeDefinition = this.resourceTypes.get(resourceMetadata.resourceType);
    if (!typeDefinition) {
      throw new Error(`Resource type '${resourceMetadata.resourceType}' is not registered`);
    }

    // Create entity record with resource metadata
    const entityRecord = await this.entityRegistry.proposeEntity(
      resourceMetadata.resourceId,
      {
        resourceType: resourceMetadata.resourceType,
        resourceMetadata: resourceMetadata,
        registryType: 'resource' // Mark this as a resource entity
      }
    );

    // Extract resource metadata from entity record
    const resource = this.entityToResource(entityRecord);

    // Call lifecycle hook
    if (typeDefinition.onResourceCreated) {
      await typeDefinition.onResourceCreated(resource);
    }

    return resource;
  }

  /**
   * Get a resource by ID
   */
  getResource(resourceId: string): ResourceMetadata | null {
    const entity = this.entityRegistry.getEntity(resourceId);
    if (!entity || !this.isResourceEntity(entity)) {
      return null;
    }
    return this.entityToResource(entity);
  }

  /**
   * Update a resource
   */
  async updateResource(resourceId: string, updates: Partial<ResourceMetadata>): Promise<ResourceMetadata> {
    if (!this.isRunning) {
      throw new NotStartedError('ResourceRegistry');
    }

    const existingEntity = this.entityRegistry.getEntity(resourceId);
    if (!existingEntity || !this.isResourceEntity(existingEntity)) {
      throw new Error(`Resource '${resourceId}' not found`);
    }

    const existingResource = this.entityToResource(existingEntity);
    const updatedResource = { ...existingResource, ...updates };

    // Update the entity with new resource metadata
    const updatedEntity = await this.entityRegistry.updateEntity(resourceId, {
      resourceType: updatedResource.resourceType,
      resourceMetadata: updatedResource,
      registryType: 'resource'
    });

    return this.entityToResource(updatedEntity);
  }

  /**
   * Remove a resource
   */
  async removeResource(resourceId: string): Promise<void> {
    if (!this.isRunning) {
      throw new NotStartedError('ResourceRegistry');
    }

    const entity = this.entityRegistry.getEntity(resourceId);
    if (!entity || !this.isResourceEntity(entity)) {
      throw new Error(`Resource '${resourceId}' not found`);
    }

    const resource = this.entityToResource(entity);
    const typeDefinition = this.resourceTypes.get(resource.resourceType);

    // Call lifecycle hook before removal
    if (typeDefinition?.onResourceDestroyed) {
      await typeDefinition.onResourceDestroyed(resource);
    }

    await this.entityRegistry.releaseEntity(resourceId);
  }

  /**
   * Get all resources of a specific type
   */
  getResourcesByType(resourceType: string): ResourceMetadata[] {
    const entities = this.entityRegistry.getAllKnownEntities();
    return entities
      .filter(entity => this.isResourceEntity(entity) && entity.metadata?.resourceType === resourceType)
      .map(entity => this.entityToResource(entity));
  }

  /**
   * Get all resources owned by a specific node
   */
  getResourcesByNode(nodeId: string): ResourceMetadata[] {
    const entities = this.entityRegistry.getEntitiesByNode(nodeId);
    return entities
      .filter(entity => this.isResourceEntity(entity))
      .map(entity => this.entityToResource(entity));
  }

  /**
   * Get all local resources (owned by this node)
   */
  getLocalResources(): ResourceMetadata[] {
    const entities = this.entityRegistry.getLocalEntities();
    return entities
      .filter(entity => this.isResourceEntity(entity))
      .map(entity => this.entityToResource(entity));
  }

  /**
   * Get every resource currently known to this registry (local + observed
   * remote). Mirrors `EntityRegistry.getAllKnownEntities` filtered to the
   * resource-typed subset. Used by consumers like `RebalanceManager` to
   * seed an ownership cache at start-time.
   */
  getAllResources(): ResourceMetadata[] {
    const entities = this.entityRegistry.getAllKnownEntities();
    return entities
      .filter(entity => this.isResourceEntity(entity))
      .map(entity => this.entityToResource(entity));
  }

  /**
   * Transfer resource ownership to another node
   */
  async transferResource(resourceId: string, targetNodeId: string): Promise<ResourceMetadata> {
    if (!this.isRunning) {
      throw new NotStartedError('ResourceRegistry');
    }

    const entity = this.entityRegistry.getEntity(resourceId);
    if (!entity || !this.isResourceEntity(entity)) {
      throw new Error(`Resource '${resourceId}' not found`);
    }

    const resource = this.entityToResource(entity);
    const typeDefinition = this.resourceTypes.get(resource.resourceType);

    // Transfer the entity
    const transferredEntity = await this.entityRegistry.transferEntity(resourceId, targetNodeId);
    const transferredResource = this.entityToResource(transferredEntity);

    // Call lifecycle hook
    if (typeDefinition?.onResourceMigrated) {
      await typeDefinition.onResourceMigrated(transferredResource, entity.ownerNodeId, targetNodeId);
    }

    return transferredResource;
  }

  /**
   * Get the host node for a resource
   */
  getResourceHost(resourceId: string): string | null {
    return this.entityRegistry.getEntityHost(resourceId);
  }

  /**
   * Start the resource registry
   */
  async start(): Promise<void> {
    await this.entityRegistry.start();
    this.isRunning = true;
  }

  /**
   * Stop the resource registry
   */
  async stop(): Promise<void> {
    this.isRunning = false;
    await this.entityRegistry.stop();
  }

  /**
   * Convert EntityRecord to ResourceMetadata
   */
  private entityToResource(entity: EntityRecord): ResourceMetadata {
    if (!entity.metadata?.resourceMetadata) {
      throw new Error('Entity does not contain valid resource metadata');
    }

    const resourceMetadata = entity.metadata.resourceMetadata as ResourceMetadata;
    
    // Ensure the resource metadata has correct ownership info from entity
    return {
      ...resourceMetadata,
      nodeId: entity.ownerNodeId,
      timestamp: entity.lastUpdated
    };
  }

  /**
   * Check if an entity represents a resource
   */
  private isResourceEntity(entity: EntityRecord): boolean {
    return entity.metadata?.registryType === 'resource' && 
           entity.metadata?.resourceMetadata != null;
  }

  /**
   * Setup event bridge from EntityRegistry to ResourceRegistry
   */
  private setupEntityEventBridge(): void {
    this.entityRegistry.on('entity:created', (entity: EntityRecord) => {
      if (this.isResourceEntity(entity)) {
        const resource = this.entityToResource(entity);
        const event: ResourceEvent = {
          eventType: ResourceEventType.RESOURCE_CREATED,
          resourceId: resource.resourceId,
          resourceType: resource.resourceType,
          nodeId: resource.nodeId,
          timestamp: Date.now(),
          metadata: { entity: entity }
        };
        this.emit('resource:created', resource, event);
      }
    });

    this.entityRegistry.on('entity:updated', (entity: EntityRecord) => {
      if (this.isResourceEntity(entity)) {
        const resource = this.entityToResource(entity);
        const event: ResourceEvent = {
          eventType: ResourceEventType.RESOURCE_UPDATED,
          resourceId: resource.resourceId,
          resourceType: resource.resourceType,
          nodeId: resource.nodeId,
          timestamp: Date.now(),
          metadata: { entity: entity }
        };
        this.emit('resource:updated', resource, event);
      }
    });

    this.entityRegistry.on('entity:deleted', (entity: EntityRecord) => {
      if (this.isResourceEntity(entity)) {
        const resource = this.entityToResource(entity);
        const event: ResourceEvent = {
          eventType: ResourceEventType.RESOURCE_DESTROYED,
          resourceId: resource.resourceId,
          resourceType: resource.resourceType,
          nodeId: resource.nodeId,
          timestamp: Date.now(),
          metadata: { entity: entity }
        };
        this.emit('resource:destroyed', resource, event);
      }
    });

    this.entityRegistry.on('entity:transferred', (entity: EntityRecord) => {
      if (this.isResourceEntity(entity)) {
        const resource = this.entityToResource(entity);
        const event: ResourceEvent = {
          eventType: ResourceEventType.RESOURCE_MIGRATED,
          resourceId: resource.resourceId,
          resourceType: resource.resourceType,
          nodeId: resource.nodeId,
          timestamp: Date.now(),
          metadata: { entity: entity }
        };
        this.emit('resource:migrated', resource, event);
      }
    });
  }
}
