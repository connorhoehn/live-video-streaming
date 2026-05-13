import { EventEmitter } from 'eventemitter3';
import {
  EntityRegistry,
  EntityRecord,
  EntityUpdate,
  EntitySnapshot,
  EntityWriteOptions
} from './types';
import { FrameworkLogger } from '../../common/logger';
import { MetricsRegistry } from '../../monitoring/metrics/MetricsRegistry';
import { NotStartedError } from '../../common/errors';

const REGISTRY_TYPE = 'memory';

export class InMemoryEntityRegistry extends EventEmitter implements EntityRegistry {
  private entities: Map<string, EntityRecord> = new Map();
  private nodeId: string;
  private isRunning = false;
  private globalVersion = 0;
  private logger: FrameworkLogger;
  private _receivedRemoteUpdate = false;
  private metrics?: MetricsRegistry;

  constructor(nodeId: string, logConfig?: { enableTestMode?: boolean }, metrics?: MetricsRegistry) {
    super();
    this.nodeId = nodeId;
    this.logger = new FrameworkLogger({
      enableFrameworkLogs: true,
      enableTestMode: logConfig?.enableTestMode // Let it auto-detect if not specified
    });
    this.metrics = metrics;
  }

  async start(): Promise<void> {
    this.isRunning = true;
    this.logger.framework(`[InMemoryEntityRegistry] Started for node ${this.nodeId}`);
  }

  async stop(): Promise<void> {
    this.isRunning = false;
    this.logger.framework(`[InMemoryEntityRegistry] Stopped for node ${this.nodeId}`);
  }

  async proposeEntity(entityId: string, metadata?: Record<string, any>, options?: EntityWriteOptions): Promise<EntityRecord> {
    this.ensureRunning();

    if (this.entities.has(entityId)) {
      throw new Error(`Entity ${entityId} already exists`);
    }

    const now = Date.now();
    const record: EntityRecord = {
      entityId,
      ownerNodeId: this.nodeId,
      version: 1,
      createdAt: now,
      lastUpdated: now,
      metadata: metadata || {},
      ...(options?.ttlMs != null ? { expiresAt: now + options.ttlMs } : {}),
    };

    this.entities.set(entityId, record);
    this.globalVersion++;

    this.metrics?.counter('entity_registry.update.count', { nodeId: this.nodeId, type: REGISTRY_TYPE }).inc();

    this.emit('entity:created', record);
    return record;
  }

  getEntityHost(entityId: string): string | null {
    const entity = this.getEntity(entityId);
    return entity ? entity.ownerNodeId : null;
  }

  getEntity(entityId: string): EntityRecord | null {
    const record = this.entities.get(entityId);
    if (!record) {
      this.metrics?.counter('entity_registry.lookup.count', { nodeId: this.nodeId, type: REGISTRY_TYPE, result: 'miss' }).inc();
      return null;
    }
    if (record.expiresAt != null && Date.now() >= record.expiresAt) {
      this.metrics?.counter('entity_registry.lookup.count', { nodeId: this.nodeId, type: REGISTRY_TYPE, result: 'miss' }).inc();
      return null;
    }
    this.metrics?.counter('entity_registry.lookup.count', { nodeId: this.nodeId, type: REGISTRY_TYPE, result: 'hit' }).inc();
    return record;
  }

  async releaseEntity(entityId: string): Promise<void> {
    this.ensureRunning();

    const entity = this.entities.get(entityId);
    if (!entity) {
      throw new Error(`Entity ${entityId} not found`);
    }

    if (entity.ownerNodeId !== this.nodeId) {
      throw new Error(`Cannot release entity ${entityId} - not owned by this node`);
    }

    this.entities.delete(entityId);
    this.globalVersion++;

    this.emit('entity:deleted', entity);
  }

  async updateEntity(entityId: string, metadata: Record<string, any>, options?: EntityWriteOptions): Promise<EntityRecord> {
    this.ensureRunning();

    const entity = this.entities.get(entityId);
    if (!entity) {
      throw new Error(`Entity ${entityId} not found`);
    }

    if (entity.ownerNodeId !== this.nodeId) {
      throw new Error(`Cannot update entity ${entityId} - not owned by this node`);
    }

    const now = Date.now();
    const updatedEntity: EntityRecord = {
      ...entity,
      version: entity.version + 1,
      lastUpdated: now,
      metadata: { ...entity.metadata, ...metadata },
      // If new ttlMs provided, reset expiresAt; otherwise preserve existing
      ...(options?.ttlMs != null ? { expiresAt: now + options.ttlMs } : {}),
    };

    this.entities.set(entityId, updatedEntity);
    this.globalVersion++;

    this.metrics?.counter('entity_registry.update.count', { nodeId: this.nodeId, type: REGISTRY_TYPE }).inc();

    this.emit('entity:updated', updatedEntity);
    return updatedEntity;
  }

  async transferEntity(entityId: string, targetNodeId: string): Promise<EntityRecord> {
    this.ensureRunning();

    const entity = this.entities.get(entityId);
    if (!entity) {
      throw new Error(`Entity ${entityId} not found`);
    }

    if (entity.ownerNodeId !== this.nodeId) {
      throw new Error(`Cannot transfer entity ${entityId} - not owned by this node`);
    }

    const transferredEntity: EntityRecord = {
      ...entity,
      ownerNodeId: targetNodeId,
      version: entity.version + 1,
      lastUpdated: Date.now()
    };

    this.entities.set(entityId, transferredEntity);
    this.globalVersion++;

    this.emit('entity:transferred', transferredEntity);
    return transferredEntity;
  }

  getLocalEntities(): EntityRecord[] {
    const now = Date.now();
    return Array.from(this.entities.values())
      .filter(entity => entity.ownerNodeId === this.nodeId
        && !(entity.expiresAt != null && now >= entity.expiresAt));
  }

  getAllKnownEntities(): EntityRecord[] {
    const now = Date.now();
    return Array.from(this.entities.values())
      .filter(entity => !(entity.expiresAt != null && now >= entity.expiresAt));
  }

  getEntitiesByNode(nodeId: string): EntityRecord[] {
    const now = Date.now();
    return Array.from(this.entities.values())
      .filter(entity => entity.ownerNodeId === nodeId
        && !(entity.expiresAt != null && now >= entity.expiresAt));
  }

  getEntitiesByPrefix(prefix: string): EntityRecord[] {
    const now = Date.now();
    const results: EntityRecord[] = [];
    for (const [id, record] of this.entities) {
      if (id.startsWith(prefix)) {
        // Skip expired entries
        if (record.expiresAt !== undefined && record.expiresAt <= now) {
          continue;
        }
        results.push(record);
      }
    }
    return results;
  }

  hasSyncAdapter(): boolean {
    return this._receivedRemoteUpdate;
  }

  async applyRemoteUpdate(update: EntityUpdate): Promise<boolean> {
    try {
      this._receivedRemoteUpdate = true;
      this.metrics?.counter('entity_registry.update.count', { nodeId: this.nodeId, type: REGISTRY_TYPE }).inc();
      const { entityId, operation } = update;

      switch (operation) {
        case 'CREATE':
          if (!this.entities.has(entityId)) {
            const record: EntityRecord = {
              entityId: update.entityId,
              ownerNodeId: update.ownerNodeId!,
              version: update.version,
              createdAt: update.timestamp,
              lastUpdated: update.timestamp,
              metadata: update.metadata || {},
              ...(update.expiresAt != null ? { expiresAt: update.expiresAt } : {}),
            };
            this.entities.set(entityId, record);
            this.emit('entity:created', record);
          }
          break;

        case 'UPDATE': {
          const existing = this.entities.get(entityId);
          if (existing && update.version > existing.version) {
            const updated: EntityRecord = {
              ...existing,
              version: update.version,
              lastUpdated: update.timestamp,
              metadata: { ...existing.metadata, ...update.metadata },
              ...(update.expiresAt != null ? { expiresAt: update.expiresAt } : {}),
            };
            this.entities.set(entityId, updated);
            this.emit('entity:updated', updated);
          }
          break;
        }

        case 'DELETE': {
          const deleted = this.entities.get(entityId);
          this.entities.delete(entityId);
          if (deleted) {
            this.emit('entity:deleted', deleted);
          }
          break;
        }

        case 'TRANSFER': {
          const entity = this.entities.get(entityId);
          if (entity && update.version > entity.version) {
            const transferred: EntityRecord = {
              ...entity,
              ownerNodeId: update.ownerNodeId!,
              version: update.version,
              lastUpdated: update.timestamp
            };
            this.entities.set(entityId, transferred);
            this.emit('entity:transferred', transferred);
          }
          break;
        }
        default: {
          const _exhaustive: never = operation;
          throw new Error(`unreachable entity operation: ${_exhaustive}`);
        }
      }

      this.globalVersion = Math.max(this.globalVersion, update.version);
      return true;
    } catch (error: unknown) {
      this.emit('error', { message: `Failed to apply remote update for ${update.entityId}`, error });
      return false;
    }
  }

  getUpdatesAfter(_version: number): EntityUpdate[] {
    // In-memory implementation doesn't persist update history
    return [];
  }

  exportSnapshot(): EntitySnapshot {
    return {
      timestamp: Date.now(),
      version: this.globalVersion,
      entities: Object.fromEntries(this.entities),
      nodeId: this.nodeId
    };
  }

  async importSnapshot(snapshot: EntitySnapshot): Promise<void> {
    this.ensureRunning();

    // Clear current state
    this.entities.clear();
    
    // Import entities from snapshot
    for (const [entityId, record] of Object.entries(snapshot.entities)) {
      this.entities.set(entityId, record);
    }
    
    this.globalVersion = snapshot.version;
  }

  private ensureRunning(): void {
    if (!this.isRunning) {
      throw new NotStartedError('EntityRegistry');
    }
  }
}
