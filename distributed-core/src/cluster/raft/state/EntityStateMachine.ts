import { RaftStateMachineBase } from './RaftStateMachineBase';
import type { EntityRecord, EntityUpdate, EntitySnapshot } from '../../entity/types';
import type {
  RaftLogEntry,
  RaftClusterConfig,
  RaftSnapshot,
  EntityCommand,
} from '../types';

/**
 * Default Raft state machine — holds the authoritative entity map and
 * applies committed `'entity-update'` commands. Pre-F1 this class was
 * named `RaftStateMachine`; the alias in `state/index.ts` keeps that
 * import path working.
 *
 * Read accessors (`getEntity`, `getLocalEntities`, etc.) are exposed
 * directly so {@link RaftEntityRegistry} can delegate query operations
 * to the state machine.
 */
export class EntityStateMachine extends RaftStateMachineBase<
  EntityCommand,
  EntityRecord | null
> {
  private entities: Map<string, EntityRecord> = new Map();
  private nodeId: string;

  constructor(nodeId: string, initialConfig: RaftClusterConfig) {
    super(initialConfig);
    this.nodeId = nodeId;
  }

  // -----------------------------------------------------------------------
  // RaftStateMachineBase hooks
  // -----------------------------------------------------------------------

  protected applyCommand(
    command: EntityCommand,
    entry: RaftLogEntry<EntityCommand>,
  ): EntityRecord | null {
    if (command.type === 'entity-update') {
      return this.applyEntityUpdate(command.update, entry.index);
    }
    return null;
  }

  protected exportUserState(): EntitySnapshot {
    return {
      timestamp: Date.now(),
      version: this._lastAppliedIndex,
      entities: Object.fromEntries(this.entities),
      nodeId: this.nodeId,
    };
  }

  protected importUserState(state: unknown): void {
    const snap = state as EntitySnapshot;
    this.entities.clear();
    for (const [entityId, record] of Object.entries(snap.entities)) {
      this.entities.set(entityId, record);
    }
  }

  // -----------------------------------------------------------------------
  // Backwards-compat snapshot API (asymmetric: returns EntitySnapshot)
  // -----------------------------------------------------------------------

  /**
   * Returns the user-state portion of the snapshot. This signature
   * narrows the {@link RaftStateMachineBase.exportSnapshot} return type
   * (which is `unknown`) to {@link EntitySnapshot} — preserving the
   * pre-F1 public contract that callers like {@link RaftEntityRegistry}
   * rely on.
   */
  override exportSnapshot(): EntitySnapshot {
    return this.exportUserState();
  }

  override importSnapshot(snap: RaftSnapshot): void {
    this.importUserState(snap.state);
    this._lastAppliedIndex = snap.lastIncludedIndex;
    this._lastAppliedTerm = snap.lastIncludedTerm;
    this._clusterConfig = { ...snap.clusterConfig };
  }

  // -----------------------------------------------------------------------
  // Entity-update application (modelled on InMemoryEntityRegistry)
  // -----------------------------------------------------------------------

  private applyEntityUpdate(
    update: EntityUpdate,
    logIndex: number,
  ): EntityRecord | null {
    switch (update.operation) {
      case 'CREATE':
        return this.applyCreate(update, logIndex);
      case 'UPDATE':
        return this.applyUpdate(update, logIndex);
      case 'DELETE':
        return this.applyDelete(update);
      case 'TRANSFER':
        return this.applyTransfer(update, logIndex);
      default:
        return null;
    }
  }

  private applyCreate(update: EntityUpdate, logIndex: number): EntityRecord | null {
    // Idempotent: if entity already exists, this is a no-op.
    if (this.entities.has(update.entityId)) {
      return null;
    }

    const record: EntityRecord = {
      entityId: update.entityId,
      ownerNodeId: update.ownerNodeId!,
      version: logIndex,
      createdAt: update.timestamp,
      lastUpdated: update.timestamp,
      metadata: update.metadata || {},
      ...(update.expiresAt != null ? { expiresAt: update.expiresAt } : {}),
    };

    this.entities.set(update.entityId, record);
    this.emit('entity:created', record);
    return record;
  }

  private applyUpdate(update: EntityUpdate, logIndex: number): EntityRecord | null {
    const existing = this.entities.get(update.entityId);
    if (!existing) {
      return null;
    }

    const updated: EntityRecord = {
      ...existing,
      version: logIndex,
      lastUpdated: update.timestamp,
      metadata: { ...existing.metadata, ...update.metadata },
      ...(update.expiresAt != null ? { expiresAt: update.expiresAt } : {}),
    };

    this.entities.set(update.entityId, updated);
    this.emit('entity:updated', updated);
    return updated;
  }

  private applyDelete(update: EntityUpdate): EntityRecord | null {
    const existing = this.entities.get(update.entityId);
    if (!existing) {
      return null;
    }

    this.entities.delete(update.entityId);
    this.emit('entity:deleted', existing);
    return existing;
  }

  private applyTransfer(update: EntityUpdate, logIndex: number): EntityRecord | null {
    const existing = this.entities.get(update.entityId);
    if (!existing) {
      return null;
    }

    const transferred: EntityRecord = {
      ...existing,
      ownerNodeId: update.ownerNodeId!,
      version: logIndex,
      lastUpdated: update.timestamp,
    };

    this.entities.set(update.entityId, transferred);
    this.emit('entity:transferred', transferred);
    return transferred;
  }

  // -----------------------------------------------------------------------
  // Read operations (delegated from RaftEntityRegistry)
  // -----------------------------------------------------------------------

  getEntity(entityId: string): EntityRecord | null {
    const record = this.entities.get(entityId);
    if (!record) return null;
    if (this.isExpired(record)) return null;
    return record;
  }

  getEntityHost(entityId: string): string | null {
    const entity = this.getEntity(entityId);
    return entity ? entity.ownerNodeId : null;
  }

  getAllKnownEntities(): EntityRecord[] {
    const results: EntityRecord[] = [];
    for (const record of this.entities.values()) {
      if (!this.isExpired(record)) {
        results.push(record);
      }
    }
    return results;
  }

  /** Entities where ownerNodeId === this.nodeId. */
  getLocalEntities(): EntityRecord[] {
    const results: EntityRecord[] = [];
    for (const record of this.entities.values()) {
      if (record.ownerNodeId === this.nodeId && !this.isExpired(record)) {
        results.push(record);
      }
    }
    return results;
  }

  getEntitiesByNode(nodeId: string): EntityRecord[] {
    const results: EntityRecord[] = [];
    for (const record of this.entities.values()) {
      if (record.ownerNodeId === nodeId && !this.isExpired(record)) {
        results.push(record);
      }
    }
    return results;
  }

  getEntitiesByPrefix(prefix: string): EntityRecord[] {
    const results: EntityRecord[] = [];
    for (const [id, record] of this.entities) {
      if (id.startsWith(prefix) && !this.isExpired(record)) {
        results.push(record);
      }
    }
    return results;
  }

  // -----------------------------------------------------------------------
  // Private helpers
  // -----------------------------------------------------------------------

  private isExpired(record: EntityRecord): boolean {
    return record.expiresAt != null && record.expiresAt < Date.now();
  }
}
