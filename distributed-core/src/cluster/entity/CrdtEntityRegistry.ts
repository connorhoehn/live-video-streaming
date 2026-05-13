import { EventEmitter } from 'eventemitter3';
import {
  EntityRegistry,
  EntityRecord,
  EntitySnapshot,
  EntityUpdate,
  EntityWriteOptions,
} from './types';
import { EntityNotFoundError, EntityAlreadyExistsError, NotStartedError, NotOwnedByNodeError } from '../../common/errors';
import { MetricsRegistry } from '../../monitoring/metrics/MetricsRegistry';
import type { ZoneTopology } from '../topology/ZoneTopology';

/**
 * Zone-aware tombstone TTL. Receives the originating (remote) zone of a
 * tombstone and the local zone, returns the TTL in millis to apply to
 * that tombstone. Used to extend cross-zone tombstone life beyond
 * intra-zone — cross-AZ partitions can outlast intra-AZ blips.
 */
export type ZoneAwareTombstoneTTL = (ctx: {
  remoteZone: string;
  localZone: string;
}) => number;

const REGISTRY_TYPE = 'crdt';

/**
 * Internal record enriched with a logical clock timestamp used for CRDT
 * last-write-wins merge decisions.
 */
interface CrdtEntry {
  record: EntityRecord;
  /** Logical clock value at the time this entry was last written. */
  logicalTs: number;
  /** Node ID that produced this entry — used to break logical-clock ties. */
  authorNodeId: string;
}

/**
 * Tombstone metadata. `deletedAt` is wall-clock millis used for TTL eviction,
 * separate from `logicalTs` which is the Lamport timestamp used for LWW merge.
 */
interface CrdtTombstone {
  logicalTs: number;
  authorNodeId: string;
  /** Wall-clock millis when the tombstone was recorded locally. */
  deletedAt: number;
}

/**
 * Configuration for CrdtEntityRegistry tombstone TTL and compaction.
 *
 * RESURRECTION-WINDOW CONTRACT (AP/CP tradeoff — explicit by design):
 *   With `tombstoneTTLMs = Infinity` (default) the registry is strongly
 *   convergent: tombstones are retained forever and a stale CREATE for a
 *   deleted entityId can NEVER resurrect it.
 *
 *   With a finite `tombstoneTTLMs`, tombstones are evicted after that many
 *   wall-clock millis. A node that has been partitioned for longer than the
 *   TTL and then rejoins MAY observe a re-creation of the same entityId —
 *   this is the explicit resurrection window. Operators trade unbounded
 *   memory growth for a bounded re-creation risk and MUST size the TTL
 *   larger than the worst-case partition / sync lag.
 */
/**
 * @deprecated Since v0.3.6. Will be removed in v0.16.0. Use {@link CrdtRegistryConfig} instead.
 * Both names are functionally identical; `CrdtRegistryConfig` is the preferred form (M3
 * audit, naming consistency with other `*Config` types on the public surface).
 */
export interface CrdtRegistryOptions {
  /**
   * Time-to-live for tombstones in millis. Defaults to `Number.POSITIVE_INFINITY`
   * (preserve "tombstones forever" semantics). Set to a finite value to cap
   * memory; this opens a resurrection window of size `tombstoneTTLMs`.
   *
   * Multi-AZ form: pass a function `(remoteZone, localZone) => ms` to use
   * different TTLs per peer zone. Cross-zone tombstones can be retained
   * longer than intra-zone — cross-AZ partitions outlast intra-AZ blips.
   * Requires {@link CrdtRegistryOptions.zoneTopology} to be wired; without
   * it, the function form falls back to a constant 60_000ms.
   */
  tombstoneTTLMs?: number | ZoneAwareTombstoneTTL;

  /**
   * Optional zone-topology reference. Required to use the function form
   * of `tombstoneTTLMs`. When provided alongside a function TTL, each
   * tombstone's effective TTL is computed via
   * `tombstoneTTLMs({ remoteZone: zoneOf(authorNodeId), localZone })`.
   */
  zoneTopology?: ZoneTopology;

  /**
   * Compaction sweep interval in millis. Defaults to 60_000.
   * The sweep evicts tombstones older than `tombstoneTTLMs` and updateLog
   * entries older than `updateLogRetentionMs`.
   */
  compactionIntervalMs?: number;

  /**
   * Retention window for entries in `updateLog` in millis.
   * Defaults to `Number.POSITIVE_INFINITY` (retain forever — preserves current
   * `getUpdatesAfter` semantics for catch-up sync).
   */
  updateLogRetentionMs?: number;
}

/**
 * Preferred alias for {@link CrdtRegistryOptions}. Identical shape; the
 * `*Config` naming is the canonical form across the public surface.
 */
export type CrdtRegistryConfig = CrdtRegistryOptions;

/**
 * CrdtEntityRegistry — last-write-wins entity registry using logical timestamps.
 *
 * Concurrency semantics:
 *  - Every mutation increments a per-node logical clock that is piggybacked on
 *    the EntityUpdate version field.
 *  - On `applyRemoteUpdate`, the incoming logical timestamp is compared with the
 *    local one. Higher logical timestamp wins; on a tie, lexicographically higher
 *    nodeId wins (deterministic across all nodes).
 *  - DELETE is treated as a tombstone entry: the entity is removed from the live
 *    map and the tombstone logical timestamp is retained so stale CREATE/UPDATE
 *    updates arriving out of order do not resurrect it.
 */
export class CrdtEntityRegistry extends EventEmitter implements EntityRegistry {
  private readonly entries: Map<string, CrdtEntry> = new Map();
  /**
   * Tombstones: entityId -> { logicalTs, authorNodeId, deletedAt } for deleted entities.
   * Prevents out-of-order CREATE/UPDATE updates from resurrecting deleted entities,
   * subject to the configured `tombstoneTTLMs`.
   */
  private readonly tombstones: Map<string, CrdtTombstone> = new Map();
  private readonly updateLog: EntityUpdate[] = [];

  private readonly nodeId: string;
  private isRunning = false;
  private _receivedRemoteUpdate = false;

  /** Logical clock — monotonically increasing per-node counter. */
  private logicalClock = 0;

  // Compaction config + timer state
  private readonly tombstoneTTLMs: number | ZoneAwareTombstoneTTL;
  private readonly zoneTopology: ZoneTopology | null;
  private readonly compactionIntervalMs: number;
  private readonly updateLogRetentionMs: number;
  private compactionTimer: ReturnType<typeof setInterval> | null = null;
  private metrics?: MetricsRegistry;

  constructor(nodeId: string, options: CrdtRegistryOptions = {}, metrics?: MetricsRegistry) {
    super();
    this.nodeId = nodeId;
    this.tombstoneTTLMs = options.tombstoneTTLMs ?? Number.POSITIVE_INFINITY;
    this.zoneTopology = options.zoneTopology ?? null;
    this.compactionIntervalMs = options.compactionIntervalMs ?? 60_000;
    this.updateLogRetentionMs = options.updateLogRetentionMs ?? Number.POSITIVE_INFINITY;
    this.metrics = metrics;
  }

  /**
   * Resolve the effective TTL (millis) for a tombstone authored by `authorNodeId`.
   *
   * - Constant numeric TTL: returned as-is.
   * - Function TTL with ZoneTopology wired: invokes the function with
   *   `{ remoteZone, localZone }` derived from topology.
   * - Function TTL without ZoneTopology: falls back to 60_000ms.
   */
  private effectiveTombstoneTTL(authorNodeId: string): number {
    if (typeof this.tombstoneTTLMs === 'number') return this.tombstoneTTLMs;
    if (!this.zoneTopology) return 60_000;
    const remoteZone =
      this.zoneTopology.getZoneFor(authorNodeId) ?? this.zoneTopology.getLocalZone();
    const localZone = this.zoneTopology.getLocalZone();
    return this.tombstoneTTLMs({ remoteZone, localZone });
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    this.isRunning = true;
    this.startCompactionTimer();
  }

  async stop(): Promise<void> {
    this.isRunning = false;
    this.stopCompactionTimer();
  }

  private startCompactionTimer(): void {
    if (this.compactionTimer !== null) return;
    // Skip the timer entirely if both retention windows are infinite — there
    // would be nothing to evict. Avoids unnecessary timer pressure.
    // Function-form TTLs always run the timer (we can't evaluate without a
    // tombstone in hand).
    if (
      this.tombstoneTTLMs === Number.POSITIVE_INFINITY &&
      this.updateLogRetentionMs === Number.POSITIVE_INFINITY
    ) {
      return;
    }
    this.compactionTimer = setInterval(() => {
      try {
        this.compact();
      } catch (err: unknown) {
        // Compaction errors are non-fatal — emit and continue.
        this.emit('error', { message: 'compaction error', error: err });
      }
    }, this.compactionIntervalMs);
    // Don't keep the event loop alive solely for compaction.
    if (typeof this.compactionTimer.unref === 'function') {
      this.compactionTimer.unref();
    }
  }

  private stopCompactionTimer(): void {
    if (this.compactionTimer !== null) {
      clearInterval(this.compactionTimer);
      this.compactionTimer = null;
    }
  }

  /**
   * Library invariant — entityIds with this prefix are exempt from BOTH
   * tombstone TTL eviction and updateLog retention sweeps.
   *
   * Currently reserved:
   *   - `__fence__:<lockId>` — fencing-token sidecar entities (see §1
   *     fencing-token contract). These persist monotonic counters that
   *     guard distributed locks; if compaction were allowed to evict them,
   *     a stale claim returning from a long partition could re-INCR a
   *     fence collected back to zero, presenting an artificially-low epoch
   *     and silently corrupting locking. Both downstream consumers
   *     (live-video-streaming, websocket-gateway) require this be a library
   *     invariant rather than a per-consumer config knob.
   */
  private static readonly COMPACTION_EXEMPT_PREFIXES: readonly string[] = ['__fence__:'];

  /**
   * Returns true if the given entityId is exempt from compaction
   * (tombstone-TTL eviction AND updateLog retention). See
   * {@link CrdtEntityRegistry.COMPACTION_EXEMPT_PREFIXES}.
   */
  private isCompactionExempt(entityId: string): boolean {
    for (const prefix of CrdtEntityRegistry.COMPACTION_EXEMPT_PREFIXES) {
      if (entityId.startsWith(prefix)) return true;
    }
    return false;
  }

  /**
   * Evict tombstones older than `tombstoneTTLMs` and updateLog entries older
   * than `updateLogRetentionMs`. Exposed (package-private via test access) for
   * deterministic testing; otherwise driven by the compaction interval timer.
   *
   * NOTE: entityIds matching {@link CrdtEntityRegistry.COMPACTION_EXEMPT_PREFIXES}
   * (currently `__fence__:*`) are intentionally exempt from both tombstone-TTL
   * eviction and updateLog retention sweeps, per the §1 fencing-token contract.
   * Evicting those sidecars would break the monotonic-counter invariant that
   * underpins distributed locking — see the prefix-table JSDoc above.
   */
  compact(now: number = Date.now()): { tombstonesEvicted: number; updatesEvicted: number; expiredEntitiesEvicted: number } {
    let tombstonesEvicted = 0;
    let updatesEvicted = 0;
    let expiredEntitiesEvicted = 0;

    // Evict live entries whose TTL has elapsed.
    for (const [entityId, entry] of this.entries) {
      if (entry.record.expiresAt != null && now >= entry.record.expiresAt) {
        this.entries.delete(entityId);
        expiredEntitiesEvicted += 1;
      }
    }

    // Tombstone GC: per-tombstone TTL evaluation. Constant TTL is fast-pathed;
    // zone-aware function TTL evaluates per tombstone (rare cost — sweep cadence
    // is 60s by default).
    const constantTTL =
      typeof this.tombstoneTTLMs === 'number' ? this.tombstoneTTLMs : null;
    const ttlIsInfinite = constantTTL === Number.POSITIVE_INFINITY;
    if (!ttlIsInfinite) {
      for (const [entityId, tomb] of this.tombstones) {
        if (this.isCompactionExempt(entityId)) continue; // fence sidecars never expire
        const ttl =
          constantTTL ?? this.effectiveTombstoneTTL(tomb.authorNodeId);
        if (ttl === Number.POSITIVE_INFINITY) continue;
        if (tomb.deletedAt <= now - ttl) {
          this.tombstones.delete(entityId);
          tombstonesEvicted += 1;
        }
      }
    }

    if (this.updateLogRetentionMs !== Number.POSITIVE_INFINITY) {
      const cutoff = now - this.updateLogRetentionMs;
      // updateLog is roughly time-ordered; do an in-place filter.
      let writeIdx = 0;
      for (let readIdx = 0; readIdx < this.updateLog.length; readIdx += 1) {
        const u = this.updateLog[readIdx]!;
        // Fence-sidecar updates are retained regardless of age — a fresh node
        // joining must see the latest fence values to preserve monotonicity.
        if (u.timestamp > cutoff || this.isCompactionExempt(u.entityId)) {
          this.updateLog[writeIdx] = u;
          writeIdx += 1;
        } else {
          updatesEvicted += 1;
        }
      }
      this.updateLog.length = writeIdx;
    }

    // entity_registry.compaction.count{nodeId,type} — incremented once per
    // sweep that evicted at least one entry. The number of evicted items is
    // recorded separately via entity_registry.compaction.evicted (a counter
    // incremented by the eviction count) so callers can compute average
    // sweep size without exploding label cardinality.
    const totalEvicted = tombstonesEvicted + updatesEvicted + expiredEntitiesEvicted;
    if (totalEvicted > 0) {
      this.metrics?.counter('entity_registry.compaction.count', {
        nodeId: this.nodeId,
        type: REGISTRY_TYPE,
      }).inc();
      this.metrics?.counter('entity_registry.compaction.evicted', {
        nodeId: this.nodeId,
        type: REGISTRY_TYPE,
      }).inc(totalEvicted);
    }

    return { tombstonesEvicted, updatesEvicted, expiredEntitiesEvicted };
  }

  // ---------------------------------------------------------------------------
  // Core operations
  // ---------------------------------------------------------------------------

  async proposeEntity(entityId: string, metadata?: Record<string, any>, options?: EntityWriteOptions): Promise<EntityRecord> {
    this.ensureRunning();

    const existing = this.entries.get(entityId);
    if (existing) {
      throw new EntityAlreadyExistsError(entityId);
    }

    const ts = this.tick();
    const now = Date.now();
    const expiresAt = options?.ttlMs != null ? now + options.ttlMs : undefined;

    const record: EntityRecord = {
      entityId,
      ownerNodeId: this.nodeId,
      version: ts,
      createdAt: now,
      lastUpdated: now,
      metadata: metadata ?? {},
      ...(expiresAt != null ? { expiresAt } : {}),
    };

    this.entries.set(entityId, { record, logicalTs: ts, authorNodeId: this.nodeId });
    this.tombstones.delete(entityId);

    const update: EntityUpdate = {
      entityId,
      ownerNodeId: this.nodeId,
      version: ts,
      timestamp: now,
      operation: 'CREATE',
      metadata,
      ...(expiresAt != null ? { expiresAt } : {}),
    };
    this.updateLog.push(update);

    this.metrics?.counter('entity_registry.update.count', { nodeId: this.nodeId, type: REGISTRY_TYPE }).inc();

    this.emit('entity:created', record);
    return record;
  }

  getEntityHost(entityId: string): string | null {
    return this.getEntity(entityId)?.ownerNodeId ?? null;
  }

  getEntity(entityId: string): EntityRecord | null {
    const entry = this.entries.get(entityId);
    if (!entry) {
      this.metrics?.counter('entity_registry.lookup.count', { nodeId: this.nodeId, type: REGISTRY_TYPE, result: 'miss' }).inc();
      return null;
    }
    if (entry.record.expiresAt != null && Date.now() >= entry.record.expiresAt) {
      this.metrics?.counter('entity_registry.lookup.count', { nodeId: this.nodeId, type: REGISTRY_TYPE, result: 'miss' }).inc();
      return null;
    }
    this.metrics?.counter('entity_registry.lookup.count', { nodeId: this.nodeId, type: REGISTRY_TYPE, result: 'hit' }).inc();
    return entry.record;
  }

  async releaseEntity(entityId: string): Promise<void> {
    this.ensureRunning();

    const entry = this.entries.get(entityId);
    if (!entry) {
      throw new EntityNotFoundError(entityId);
    }
    if (entry.record.ownerNodeId !== this.nodeId) {
      throw new NotOwnedByNodeError(entityId, this.nodeId);
    }

    const ts = this.tick();
    const now = Date.now();

    this.entries.delete(entityId);
    this.tombstones.set(entityId, {
      logicalTs: ts,
      authorNodeId: this.nodeId,
      deletedAt: now,
    });

    const update: EntityUpdate = {
      entityId,
      version: ts,
      timestamp: now,
      operation: 'DELETE',
      previousVersion: entry.record.version,
    };
    this.updateLog.push(update);

    this.emit('entity:deleted', entry.record);
  }

  async updateEntity(entityId: string, metadata: Record<string, any>, options?: EntityWriteOptions): Promise<EntityRecord> {
    this.ensureRunning();

    const entry = this.entries.get(entityId);
    if (!entry) {
      throw new EntityNotFoundError(entityId);
    }
    if (entry.record.ownerNodeId !== this.nodeId) {
      throw new NotOwnedByNodeError(entityId, this.nodeId);
    }

    const ts = this.tick();
    const now = Date.now();

    const updated: EntityRecord = {
      ...entry.record,
      version: ts,
      lastUpdated: now,
      metadata: { ...entry.record.metadata, ...metadata },
      // If new ttlMs provided, reset expiresAt; otherwise preserve existing
      ...(options?.ttlMs != null ? { expiresAt: now + options.ttlMs } : {}),
    };

    this.entries.set(entityId, { record: updated, logicalTs: ts, authorNodeId: this.nodeId });

    const update: EntityUpdate = {
      entityId,
      ownerNodeId: this.nodeId,
      version: ts,
      timestamp: now,
      operation: 'UPDATE',
      metadata,
      previousVersion: entry.record.version,
      ...(updated.expiresAt != null ? { expiresAt: updated.expiresAt } : {}),
    };
    this.updateLog.push(update);

    this.metrics?.counter('entity_registry.update.count', { nodeId: this.nodeId, type: REGISTRY_TYPE }).inc();

    this.emit('entity:updated', updated);
    return updated;
  }

  async transferEntity(entityId: string, targetNodeId: string): Promise<EntityRecord> {
    this.ensureRunning();

    const entry = this.entries.get(entityId);
    if (!entry) {
      throw new EntityNotFoundError(entityId);
    }
    if (entry.record.ownerNodeId !== this.nodeId) {
      throw new NotOwnedByNodeError(entityId, this.nodeId);
    }

    const ts = this.tick();
    const now = Date.now();

    const transferred: EntityRecord = {
      ...entry.record,
      ownerNodeId: targetNodeId,
      version: ts,
      lastUpdated: now,
    };

    this.entries.set(entityId, { record: transferred, logicalTs: ts, authorNodeId: this.nodeId });

    const update: EntityUpdate = {
      entityId,
      ownerNodeId: targetNodeId,
      version: ts,
      timestamp: now,
      operation: 'TRANSFER',
      metadata: entry.record.metadata,
      previousVersion: entry.record.version,
    };
    this.updateLog.push(update);

    this.metrics?.counter('entity_registry.update.count', { nodeId: this.nodeId, type: REGISTRY_TYPE }).inc();

    this.emit('entity:transferred', transferred);
    return transferred;
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  getLocalEntities(): EntityRecord[] {
    const now = Date.now();
    return Array.from(this.entries.values())
      .filter((e) => e.record.ownerNodeId === this.nodeId
        && !(e.record.expiresAt != null && now >= e.record.expiresAt))
      .map((e) => e.record);
  }

  getAllKnownEntities(): EntityRecord[] {
    const now = Date.now();
    return Array.from(this.entries.values())
      .filter((e) => !(e.record.expiresAt != null && now >= e.record.expiresAt))
      .map((e) => e.record);
  }

  getEntitiesByNode(nodeId: string): EntityRecord[] {
    const now = Date.now();
    return Array.from(this.entries.values())
      .filter((e) => e.record.ownerNodeId === nodeId
        && !(e.record.expiresAt != null && now >= e.record.expiresAt))
      .map((e) => e.record);
  }

  getEntitiesByPrefix(prefix: string): EntityRecord[] {
    const now = Date.now();
    const results: EntityRecord[] = [];
    for (const [id, entry] of this.entries) {
      if (id.startsWith(prefix)) {
        // Skip expired entries
        if (entry.record.expiresAt !== undefined && entry.record.expiresAt <= now) {
          continue;
        }
        results.push(entry.record);
      }
    }
    return results;
  }

  hasSyncAdapter(): boolean {
    return this._receivedRemoteUpdate;
  }

  // ---------------------------------------------------------------------------
  // CRDT merge — last-write-wins with logical timestamps
  // ---------------------------------------------------------------------------

  async applyRemoteUpdate(update: EntityUpdate): Promise<boolean> {
    try {
      this._receivedRemoteUpdate = true;
      this.metrics?.counter('entity_registry.update.count', { nodeId: this.nodeId, type: REGISTRY_TYPE }).inc();
      // Advance our local clock so we always see causally-later events as newer.
      this.logicalClock = Math.max(this.logicalClock, update.version);

      const incomingTs = update.version;
      const authorNodeId = update.ownerNodeId ?? '';

      switch (update.operation) {
        case 'CREATE':
        case 'UPDATE':
        case 'TRANSFER': {
          // Do not apply if a tombstone with an equal-or-higher timestamp exists.
          const tomb = this.tombstones.get(update.entityId);
          if (tomb && this.winsOver(tomb.logicalTs, tomb.authorNodeId, incomingTs, authorNodeId)) {
            return true; // tombstone beats the incoming update — ignore
          }

          const existing = this.entries.get(update.entityId);
          if (existing && this.winsOver(existing.logicalTs, existing.authorNodeId, incomingTs, authorNodeId)) {
            return true; // existing entry beats the incoming update — ignore
          }
          // Self-replay short-circuit: same logical timestamp + same author
          // means we already have this exact state. Without this check, the
          // apply path below would re-set the entry to the same value and
          // emit entity:updated, which the EntityRegistrySyncAdapter would
          // re-publish to PubSub — creating an emit storm across the
          // cluster. (winsOver uses strict >, so ties pass through here.)
          if (
            existing &&
            existing.logicalTs === incomingTs &&
            existing.authorNodeId === authorNodeId
          ) {
            return true;
          }

          // Apply: incoming wins (or there is no existing entry)
          const now = Date.now();
          const newRecord: EntityRecord = {
            entityId: update.entityId,
            ownerNodeId: update.ownerNodeId ?? (existing?.record.ownerNodeId ?? ''),
            version: incomingTs,
            createdAt: existing?.record.createdAt ?? update.timestamp,
            lastUpdated: now,
            metadata: update.operation === 'UPDATE'
              ? { ...(existing?.record.metadata ?? {}), ...(update.metadata ?? {}) }
              : (update.metadata ?? {}),
            ...(update.expiresAt != null ? { expiresAt: update.expiresAt } : {}),
          };

          this.entries.set(update.entityId, {
            record: newRecord,
            logicalTs: incomingTs,
            authorNodeId,
          });
          this.tombstones.delete(update.entityId);

          // Emit an entity:* event so listeners (notably ResourceRegistry →
          // RebalanceManager.ownership:gained/lost) react to remote merges, not
          // just local mutations. Match InMemoryEntityRegistry's behaviour:
          //   - no existing record → entity:created
          //   - existing record, owner unchanged → entity:updated
          //   - existing record, owner changed → entity:transferred
          // (TRANSFER ops emit entity:transferred regardless of owner equality;
          //  same as InMemoryEntityRegistry.applyRemoteUpdate.)
          if (!existing) {
            this.emit('entity:created', newRecord);
          } else if (
            update.operation === 'TRANSFER' ||
            existing.record.ownerNodeId !== newRecord.ownerNodeId
          ) {
            this.emit('entity:transferred', newRecord);
          } else {
            this.emit('entity:updated', newRecord);
          }
          break;
        }

        case 'DELETE': {
          const existing = this.entries.get(update.entityId);
          const existingTomb = this.tombstones.get(update.entityId);
          const nowMs = Date.now();

          // Check whether the incoming DELETE beats what we have
          if (existing && !this.winsOver(existing.logicalTs, existing.authorNodeId, incomingTs, authorNodeId)) {
            this.entries.delete(update.entityId);
            this.tombstones.set(update.entityId, {
              logicalTs: incomingTs,
              authorNodeId,
              deletedAt: nowMs,
            });
            this.emit('entity:deleted', existing.record);
          } else if (!existing) {
            // No live entry; update tombstone if incoming is newer
            if (!existingTomb || !this.winsOver(existingTomb.logicalTs, existingTomb.authorNodeId, incomingTs, authorNodeId)) {
              this.tombstones.set(update.entityId, {
                logicalTs: incomingTs,
                authorNodeId,
                deletedAt: nowMs,
              });
            }
          }
          break;
        }
        default: {
          const _exhaustive: never = update.operation;
          throw new Error(`unreachable entity operation: ${_exhaustive}`);
        }
      }

      this.updateLog.push(update);
      return true;
    } catch (error: unknown) {
      this.emit('error', { message: `Failed to apply remote update for ${update.entityId}`, error });
      return false;
    }
  }

  getUpdatesAfter(version: number): EntityUpdate[] {
    return this.updateLog.filter((u) => u.version > version);
  }

  // ---------------------------------------------------------------------------
  // Snapshotting
  // ---------------------------------------------------------------------------

  exportSnapshot(): EntitySnapshot {
    return {
      timestamp: Date.now(),
      version: this.logicalClock,
      entities: Object.fromEntries(
        Array.from(this.entries.entries()).map(([id, e]) => [id, e.record])
      ),
      nodeId: this.nodeId,
    };
  }

  async importSnapshot(snapshot: EntitySnapshot): Promise<void> {
    this.ensureRunning();

    this.entries.clear();
    this.tombstones.clear();

    for (const [entityId, record] of Object.entries(snapshot.entities)) {
      this.entries.set(entityId, {
        record,
        logicalTs: record.version,
        authorNodeId: record.ownerNodeId,
      });
    }

    this.logicalClock = Math.max(this.logicalClock, snapshot.version);
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /**
   * Increment and return the logical clock.
   * Uses Lamport semantics: each local event advances the counter.
   */
  private tick(): number {
    this.logicalClock += 1;
    return this.logicalClock;
  }

  /**
   * Returns true if (aTs, aNode) beats (bTs, bNode) in the LWW ordering:
   *   higher logical timestamp wins; on tie, lexicographically higher nodeId wins.
   */
  private winsOver(aTs: number, aNode: string, bTs: number, bNode: string): boolean {
    if (aTs !== bTs) return aTs > bTs;
    return aNode > bNode;
  }

  private ensureRunning(): void {
    if (!this.isRunning) {
      throw new NotStartedError('CrdtEntityRegistry');
    }
  }
}
